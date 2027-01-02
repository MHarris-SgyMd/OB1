#!/usr/bin/env bun
/**
 * assemble-release.ts — cut a release from the changes/ fragments (SMD-1804).
 *
 * Daemonic Brain's change counter used to be assigned by hand at PR time, so a
 * merge of `main` while a PR was in review renumbered a FORK.md section and its
 * cross-references. This is the other half of the fix: a PR ships a fragment
 * (changes/smd-NNNN.md, or changes/smd-NNNN-<piece>.md for one pull request of a
 * ticket that lands as several) citing ticket and migration numbers, and the release step
 * assembles the accumulated fragments in merge order — assigning the change
 * numbers and the release version once, at assembly, with nothing able to land
 * between assembly and tag. Since SMD-1917 a numbered change is a file,
 * changes/NNN-<slug>.md, not a FORK.md section: the step writes each fragment as
 * the next numbered file, removes the fragment, and re-renders the index in
 * changes/README.md (FORK.md's until SMD-3765) with scripts/changes-index.ts.
 * Everything a cut can refuse by reading — a directory that is not contiguous
 * or holds a stray, a fragment check 16 would
 * refuse (one function, fragments.ts) or one naming a migration outside the
 * range, an index file with no marker pair or a CHANGELOG.md with no
 * Unreleased section or a hand-written note under it, a half-applied earlier
 * cut (its numbered files, changelog section or release entry already
 * present), a shallow clone, a branch that merged main in since the last
 * release, whose merge every record it brought would arrive at (SMD-4644), a
 * change file or CHANGELOG.md that would not say
 * what the fragments do (SMD-5296) — is refused in the plan, before
 * --write touches a file, and --write itself refuses a working tree that is
 * not clean, an uncommitted fragment, or a repository with no main to read a
 * merge of by (SMD-4644). The dry run names the fragments that share an
 * arrival, whose order is by ticket. An I/O failure during --write is not planned for: revert the
 * working tree and run again.
 *
 *   bun scripts/assemble-release.ts              # DRY RUN: print the plan, and the settings and flags its CHANGELOG section names (releaseNames, SMD-4132); touch nothing
 *   bun scripts/assemble-release.ts --write      # write changes/NNN-*.md, changes/README.md's index, CHANGELOG.md, releases.json, server-portable/version.ts
 *   bun scripts/assemble-release.ts --self-check  # exercise the pure functions
 *
 * The pieces this computes — the next version, the change numbering, the section
 * and changelog rendering, the frozen shas over the new migration range — are pure
 * functions, self-checked below (repo-consistency runs --self-check, SMD-5296).
 * --write is the glue that applies them; a maintainer runs it on a branch, and
 * it is never run in CI's checks.
 *
 * A cut is two commits on one branch, in this order (SMD-1860): first the version
 * — the dry run names it — bumped in db/version.mjs's BRAIN_VERSION and written by
 * a new `NNN_schema_version.sql` upserting it, the highest migration on disk, so
 * the range this cut freezes ends on the migration that names the release and a
 * brain that applies the range reports the version (check 17d holds the two
 * equal; db/README.md's migration count, map and stamp sentence move with it, as
 * do version.mjs's doc comment and self-check, and `bun scripts/gen-version.ts`
 * regenerates server-portable/version.ts — 17e); then
 * --write, which refuses a tree whose BRAIN_VERSION or highest migration does not
 * say the version it is about to record. The PR lands the two; the maintainer
 * tags the merge commit `v<core>` and pushes the tag, and
 * .github/workflows/release.yml publishes the images and the release from it.
 *
 * Not this script's job: creating the git tag or the GitHub release, or publishing
 * images. Those are the release job's (scripts/release-artifacts.ts, SMD-1860).
 */

import { readFileSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAIN_VERSION, REPO_URL, UPSTREAM_PIN, migrationSha, readReleases, highestReleasedMigration, schemaVersionValue, type Release } from "../db/version.mjs";
import { parseFragment, fragmentSection, fragmentRecord, fragmentProblems, recordTitle, type FragmentFrontMatter } from "./fragments.ts";
import { renderVersionTs } from "./gen-version.ts";
import { CHANGES_DIR as CHANGES_REL, FIRST_FILED, INDEX_FILE, changeFileName, classifyChanges, fragmentOrder, pad3, readChangeEntries, renderIndex, spliceIndex, type ChangeEntry, type FragmentChange } from "./changes-index.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CHANGES_ABS = join(ROOT, "changes");
const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
const BUMP_RANK: Record<string, number> = { patch: 0, minor: 1, major: 2 };
const TYPE_HEADING: Record<string, string> = { added: "Added", changed: "Changed", deprecated: "Deprecated", removed: "Removed", fixed: "Fixed", security: "Security" };

/** A fragment's front matter once fragmentProblems has passed it: type and bump strings from their sets, tickets a list, migrations a list or absent (a scalar is refused). */
type CheckedFrontMatter = FragmentFrontMatter & { type: string; bump: string; tickets: string[]; migrations?: string[] };

// ── Pure functions (self-checked) ────────────────────────────────────────────

/**
 * Bump a version by kind. The result is plain MAJOR.MINOR.PATCH (SMD-3317): the
 * `+upstream.<sha>` build metadata the releases before 2.0.0 carried is dropped,
 * and the pin goes on being recorded as data, in the release's `upstream` key.
 */
export function bumpVersion(version: string, kind: string): string {
  const [core] = String(version).split("+");
  const [maj, min, pat] = core.split("-")[0].split(".").map(Number);
  const next = kind === "major" ? [maj + 1, 0, 0] : kind === "minor" ? [maj, min + 1, 0] : [maj, min, pat + 1];
  return next.join(".");
}

/**
 * The version the cut deserves. The first release (nothing released yet) is
 * 1.0.0 — SemVer's "the public API is now defined" — whatever the fragments'
 * bumps; after that, the previous version bumped by the strongest bump present.
 */
export function nextVersion(releases: { version: string }[], bumps: string[]): string {
  const strongest = bumps.reduce((a, b) => (BUMP_RANK[b] > BUMP_RANK[a] ? b : a), "patch");
  if (releases.length === 0) return "1.0.0";
  return bumpVersion(releases[releases.length - 1].version, strongest);
}

/** The highest numbered change file today (buildPlan refuses an empty directory before asking). */
export function highestChangeNumber(numbered: { n: number }[]): number {
  return numbered[numbered.length - 1].n; // buildPlan refuses an empty directory before asking
}

/**
 * Render a fragment's record (its `## Record` body) as a numbered change file: the file's name from
 * the number and the title (its first line), `# N. <title>`, then the body.
 */
export function renderChangeFile(number: number, forkBody: string): { name: string; title: string; text: string } {
  const lines = forkBody.trim().split("\n");
  const title = recordTitle(forkBody);
  const rest = lines.slice(1).join("\n").trim();
  return { name: changeFileName(number, title), title, text: `# ${number}. ${title}` + (rest ? `\n\n${rest}` : "") + "\n" };
}

/** Render the CHANGELOG version section: entries grouped under the six headings. */
export function renderChangelogSection(version: string, date: string, fragments: { fm: { type: string }; body: string }[]): string {
  const core = version.split("+")[0];
  const byHeading = new Map<string, string[]>();
  for (const f of fragments) {
    const heading = TYPE_HEADING[f.fm.type];
    if (!byHeading.has(heading)) byHeading.set(heading, []);
    byHeading.get(heading)!.push(fragmentSection(f.body, "Changelog")!.trim()); // has(heading) was ensured the line above; fragmentProblems (and the self-check fixture) guarantee the section
  }
  let out = `## [${core}] - ${date}\n`;
  for (const heading of Object.values(TYPE_HEADING)) {
    if (!byHeading.has(heading)) continue;
    out += `\n### ${heading}\n`;
    for (const entry of byHeading.get(heading)!) out += `- ${entry.replace(/\n+/g, " ")}\n`; // has(heading) was checked the line above
  }
  return out;
}

/**
 * Insert a rendered version section under `## [Unreleased]` (newest first) and add
 * its compare link beside the Unreleased one. Throws if there is no Unreleased
 * section to insert under.
 */
export function insertChangelogSection(clText: string, sectionText: string, core: string, compareUrl: string): string {
  // Each replacement is a function, so the text goes in as it is: in a replacement string JavaScript reads `$``,
  // `$'`, `$&` and `$1` as patterns, and v2.3.0's first cut pasted CHANGELOG.md's preamble into an entry that held
  // `$tag$` (SMD-5294).
  const withSection = clText.replace(/(## \[Unreleased\]\n)([\s\S]*?)(?=\n## \[|\n\[Unreleased\]:)/, (_m, head: string) => `${head}\n${sectionText}`);
  if (withSection === clText) throw new Error("CHANGELOG.md has no ## [Unreleased] section to insert under");
  // The Unreleased compare link now runs from this version's tag; the version's own link follows it.
  return withSection.replace(/\[Unreleased\]:\s*(\S+?)\/compare\/\S+\n/, (_m, base: string) => `[Unreleased]: ${base}/compare/v${core}...HEAD\n[${core}]: ${compareUrl}\n`);
}

/**
 * What a cut is about to write, read against what its fragments say (SMD-5296). v2.3.0's first cut wrote SMD-3330's
 * changelog line cut short, CHANGELOG.md's preamble pasted into it, and every check passed it (SMD-5294). This reads
 * the output as text, not through renderChangeFile, renderChangelogSection or insertChangelogSection, so a slip in
 * those is seen; the fragments themselves are read through fragments.ts's parsers, check 16's, as the cut reads
 * them. White space is folded in the records, the headings and the bullets. A problem is a sentence naming the
 * fragment, the change file or the text that does not match; an empty list is a match:
 *   - each fragment's record is exactly one of the change files written, the title's `# N. ` heading aside (a `#`
 *     mark on the fragment's title line is dropped, as the cut drops it), and each file is one fragment's;
 *   - the new version's CHANGELOG section is headed `## [<core>] - <date>`, the plan's date, and holds one bullet
 *     per fragment, its `## Changelog` text under its type's heading, and nothing else but type headings, one blank
 *     line before each heading and no other (SMD-5341);
 *   - the text before `## [Unreleased]` is as it was, and appears exactly as often as the file before the cut
 *     held it plus the copies the new entries carry;
 *   - the rest of CHANGELOG.md, read by changelogRestProblems: everything but the new section and the links is as it
 *     was, the Unreleased body aside, and the links are the old ones, the `[Unreleased]` line rewritten and the new
 *     version's added after it (SMD-5341).
 */
export function outputProblems(
  fragments: { name: string; fm: { type: string }; body: string }[],
  written: { name: string; text: string }[],
  core: string,
  changelogBefore: string,
  changelogAfter: string,
  compareUrl: string,
  date: string,
): string[] {
  const fold = (s: string) => s.replace(/\s+/g, " ").trim();
  const clip = (s: string) => JSON.stringify(s.length > 80 ? `${s.slice(0, 80)}…` : s);
  const problems: string[] = [];

  const files = written.map((w) => ({ name: w.name, body: fold(w.text.replace(/^# \d+\. /, "")) }));
  const matched = new Set<string>();
  for (const f of fragments) {
    const record = fold((fragmentRecord(f.body) ?? "").replace(/^#+[ \t]*/, ""));
    const holders = files.filter((w) => w.body === record).map((w) => w.name);
    holders.forEach((n) => matched.add(n));
    if (holders.length === 0) problems.push(`${f.name}: its record is in none of the change files this cut writes`);
    else if (holders.length > 1) problems.push(`${f.name}: its record is in ${holders.length} change files (${holders.join(", ")}), where it is one`);
  }
  for (const w of files) if (!matched.has(w.name)) problems.push(`${w.name}: holds no fragment's record — it begins ${clip(w.body)}`);

  const escaped = core.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const section = new RegExp(`(?:^|\\n)## \\[${escaped}\\] - [^\\n]*\\n([\\s\\S]*?)(?=\\n## \\[|\\n\\[Unreleased\\]:|$)`).exec(changelogAfter);
  if (!section) problems.push(`CHANGELOG.md: no ## [${core}] section`);
  else {
    // The heading line, which no other check reads: the version and the day the plan dated the cut.
    const head = new RegExp(`(?:^|\\n)(## \\[${escaped}\\] - [^\\n]*)`).exec(changelogAfter)![1]; // the section regex just matched it
    if (head !== `## [${core}] - ${date}`) problems.push(`CHANGELOG.md: the [${core}] section's heading is ${clip(head)}, where the cut should write ${clip(`## [${core}] - ${date}`)}`);
    // A bullet is counted under the heading it sits under, keyed `<heading>\t<entry>`, white space folded.
    const types = new Set(Object.values(TYPE_HEADING));
    const bullets = new Map<string, number>();
    let heading = "";
    // The cut writes the heading line, then for each type one empty line, `### <type>` and its bullets; the last ""
    // is the end of the last bullet's line. Any other blank line, or none before a `###`, is no part of it.
    const lines = section[1].split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        if (line) problems.push(`CHANGELOG.md: the [${core}] section holds a line of white space alone`);
        else if (i < lines.length - 1 && lines[i + 1] === "") problems.push(`CHANGELOG.md: the [${core}] section holds two blank lines together`);
        else if (i < lines.length - 1 && !lines[i + 1].startsWith("### ")) problems.push(`CHANGELOG.md: the [${core}] section holds a blank line before ${clip(lines[i + 1])}, where it writes one only before a ### heading`);
        continue;
      }
      const h = /^### (.*)$/.exec(line);
      if (h) {
        if (lines[i - 1] !== "") problems.push(`CHANGELOG.md: the [${core}] section's ### ${clip(fold(h[1]))} has no blank line before it`);
        heading = fold(h[1]);
        if (!types.has(heading)) problems.push(`CHANGELOG.md: the [${core}] section holds a heading that is no change type: ${clip(heading)}`);
      } else if (line.startsWith("- ")) {
        const key = `${heading}\t${fold(line.slice(2))}`;
        bullets.set(key, (bullets.get(key) ?? 0) + 1);
      } else problems.push(`CHANGELOG.md: the [${core}] section holds a line that is no heading and no bullet: ${clip(fold(line))}`);
    }
    for (const f of fragments) {
      const entry = fold(fragmentSection(f.body, "Changelog") ?? "");
      const key = `${TYPE_HEADING[f.fm.type]}\t${entry}`;
      const left = bullets.get(key) ?? 0;
      if (left > 0) bullets.set(key, left - 1);
      else problems.push(`${f.name}: its changelog entry is no bullet under ### ${TYPE_HEADING[f.fm.type]} in the [${core}] section — the entry begins ${clip(entry)}`);
    }
    for (const [key, left] of bullets) {
      const [under, bullet] = key.split("\t");
      for (let i = 0; i < left; i++) problems.push(`CHANGELOG.md: the [${core}] section holds a bullet no fragment wrote${under ? ` under ### ${under}` : ", under no heading"}: ${clip(bullet)}`);
    }
  }

  const at = changelogBefore.indexOf("## [Unreleased]");
  if (at < 0) problems.push("CHANGELOG.md: no ## [Unreleased] heading before the cut");
  else {
    const preamble = changelogBefore.slice(0, at);
    if (!changelogAfter.startsWith(preamble + "## [Unreleased]")) problems.push("CHANGELOG.md: the text before ## [Unreleased] is not as it was");
    // As often as the file before the cut held it, plus the copies the new entries carry: a short preamble such as
    // `# Changelog` sits inside an entry naming `## Changelog`, and a copy pasted mid-line, as SMD-5294's was, counts.
    const text = preamble.trim();
    const count = (s: string) => (text ? s.split(text).length - 1 : 0);
    const times = count(changelogAfter);
    const want = count(changelogBefore) + fragments.reduce((n, f) => n + count((fragmentSection(f.body, "Changelog") ?? "").replace(/\n+/g, " ")), 0);
    if (times !== want) problems.push(`CHANGELOG.md: the text before ## [Unreleased] appears ${times} times, where the file before the cut and the new entries hold it ${want}`);
  }
  problems.push(...changelogRestProblems(core, compareUrl, changelogBefore, changelogAfter));
  return problems;
}

/**
 * The parts of CHANGELOG.md that outputProblems' other checks do not read, held against the file before the cut
 * (SMD-5341): the older sections, what is left under `## [Unreleased]`, and the links. Read as lines, blank lines
 * included, with no call to insertChangelogSection. The links are the run of `[label]: url` lines, blank lines among
 * them, that ends the file, with any space after the colon or none, as check 17a and insertChangelogSection take; a
 * line of that shape anywhere else is body, and a file whose `[Unreleased]` link is not in that run is refused, not
 * compared. A problem names the first line that differs, or where the lines end too soon, or the first not blank of
 * the lines past the last, with its line number in the file the cut writes; an empty list is a match:
 *   - the body after the cut, its first `## [<core>] - ` section taken out, is the body before it with every line
 *     under `## [Unreleased]` replaced by one blank line — as each of the 14 cuts from 1.0.0 to 2.3.0 left it. The
 *     section runs to the next `## [` heading, a line beginning `[Unreleased]:` (where outputProblems' own read of it
 *     stops, so a line past that is read here as body), or the links;
 *   - a blank line parts that section from an older one, or the links, after it;
 *   - that section sits under `## [Unreleased]` and one blank line;
 *   - the links are the old ones, the `[Unreleased]` line comparing from `v<core>` to HEAD on the base it had, and
 *     the `[<core>]` line, the URL the plan computed, right after it;
 *   - that URL compares from where the `[Unreleased]` link before the cut did, to `v<core>`, so a plan that read the
 *     wrong last release is seen too;
 *   - the newlines that end the file are as they were.
 */
export function changelogRestProblems(core: string, compareUrl: string, before: string, after: string): string[] {
  const clip = (s: string) => JSON.stringify(s.length > 80 ? `${s.slice(0, 80)}…` : s);
  const problems: string[] = [];
  // A file's lines, each with its number, cut into the body, the links and the newlines after them. The blank lines
  // before the first link are the body's: under a first cut's Unreleased heading they are its body, which the cut
  // replaces, writing one.
  const split = (text: string) => {
    const lines = text.split("\n").map((t, i) => ({ n: i + 1, t }));
    let end = lines.length;
    while (end > 0 && lines[end - 1].t === "") end--;
    let start = end;
    while (start > 0 && (lines[start - 1].t === "" || /^\[[^\]\n]+\]:\s*\S/.test(lines[start - 1].t))) start--;
    while (start < end && lines[start].t === "") start++;
    return { body: lines.slice(0, start), links: lines.slice(start, end), tail: lines.length - end };
  };
  const was = split(before);
  const is = split(after);
  // Two lists of lines compared: the first line that differs named, or where `got` ends too soon, or its extra lines.
  const differ = (what: string, want: string[], got: { n: number; t: string }[]) => {
    const i = want.findIndex((t, k) => got[k]?.t !== t);
    if (i >= 0 && got[i]) problems.push(`CHANGELOG.md: ${what} differs at line ${got[i].n}: ${clip(got[i].t)}, where the cut should write ${clip(want[i])}`);
    else if (i >= 0) problems.push(`CHANGELOG.md: ${what} ends ${got.length ? `after line ${got[got.length - 1].n}` : "before its first line"}, where the cut should next write ${clip(want[i])}`);
    else if (got.length > want.length) {
      // The lines past the last the cut should write: named by the first that is not blank, which says what they are.
      const extra = got.slice(want.length);
      const shown = extra.find((l) => l.t.trim()) ?? extra[0];
      problems.push(`CHANGELOG.md: ${what} holds ${extra.length} line(s) the cut should not write, from line ${extra[0].n}; the first not blank, at line ${shown.n}: ${clip(shown.t)}`);
    }
  };

  const heading = (t: string) => t.startsWith("## [");
  const u = was.body.findIndex((l) => l.t === "## [Unreleased]");
  if (u < 0) return ["CHANGELOG.md: no ## [Unreleased] line before the cut, so its body and links are not compared"];
  // The cut rewrites an [Unreleased] link wherever it sits; this reads one only in the links that end the file.
  const stray = was.body.find((l) => l.t.startsWith("[Unreleased]:"));
  if (stray && !was.links.some((l) => l.t.startsWith("[Unreleased]:"))) return [`CHANGELOG.md: the [Unreleased] link before the cut, at line ${stray.n}, is not in the run of links that ends the file, so the rest of the file is not compared`];
  let next = was.body.findIndex((l, k) => k > u && heading(l.t));
  if (next < 0) next = was.body.length;
  const wantBody = [...was.body.slice(0, u + 1), { n: 0, t: "" }, ...was.body.slice(next)].map((l) => l.t);

  const s = is.body.findIndex((l) => l.t.startsWith(`## [${core}] - `));
  if (s < 0) problems.push(`CHANGELOG.md: no ## [${core}] section, so the rest of the file is compared with nothing taken out`);
  let e = is.body.findIndex((l, k) => k > s && (heading(l.t) || l.t.startsWith("[Unreleased]:")));
  if (e < 0) e = is.body.length;
  const gotBody = s < 0 ? is.body : [...is.body.slice(0, s), ...is.body.slice(e)];
  // The line the section stops at: an older section's heading, a stray `[Unreleased]:` line, or the first link.
  const follows = e < is.body.length ? is.body[e] : is.links[0];
  if (s >= 0 && follows && (e === is.body.length || heading(follows.t)) && is.body[e - 1].t !== "") problems.push(`CHANGELOG.md: the [${core}] section runs into line ${follows.n}, ${clip(follows.t)}, with no blank line before it`);
  if (s >= 0 && !(s >= 2 && is.body[s - 1].t === "" && is.body[s - 2].t === "## [Unreleased]")) problems.push(`CHANGELOG.md: the [${core}] section, at line ${is.body[s].n}, is not under ## [Unreleased] and one blank line`);
  differ(`outside the [${core}] section and the link block, the file`, wantBody, gotBody);

  const r = was.links.findIndex((l) => l.t.startsWith("[Unreleased]:"));
  const base = r < 0 ? null : /^\[Unreleased\]:[ \t]*(\S+?)\/compare\/(\S+?)\.\.\.\S+$/.exec(was.links[r].t);
  if (r < 0) problems.push("CHANGELOG.md: the links before the cut hold no [Unreleased] line, so the links are not compared");
  else if (!base) problems.push(`CHANGELOG.md: the [Unreleased] link before the cut, ${clip(was.links[r].t)}, is not \`[Unreleased]: <url>/compare/<from>...<to>\`, so the links are not compared`);
  else {
    const wantLinks = was.links.map((l) => l.t);
    wantLinks.splice(r, 1, `[Unreleased]: ${base[1]}/compare/v${core}...HEAD`, `[${core}]: ${compareUrl}`);
    differ("the link block", wantLinks, is.links);
    const from = `${base[1]}/compare/${base[2]}...v${core}`;
    if (compareUrl !== from) problems.push(`CHANGELOG.md: the plan's [${core}] link, ${clip(compareUrl)}, does not compare from where the [Unreleased] link before the cut did: ${clip(from)}`);
  }
  if (is.tail !== was.tail) problems.push(`CHANGELOG.md: ends in ${is.tail} newline(s) after its links, where it ended in ${was.tail}`);
  return problems;
}

/**
 * The dry run's advice on the version stamp, or null when the highest
 * migration already writes `version` (SMD-5342). `hi` is the highest migration
 * on disk, `frozenThrough` the highest a release froze, `writes` the
 * schema_version `hi` upserts (null for none), `onMain` whether `hi`'s file is
 * on the project's main as last fetched (null when git cannot say). A
 * migration a brain has applied is never edited (migrate.ts refuses a changed
 * one as drift), and a brain that runs main may have applied any file on it,
 * so the stamp is a new file after `hi`. The one exception is an unfrozen
 * stamp main does not have: this cut's own, written with the wrong value on
 * its branch, is changed in place. When git cannot say, the stamp is added,
 * and the advice says when to change it instead.
 */
export function versionMigrationAdvice(hi: number, frozenThrough: number, writes: string | null, version: string, onMain: boolean | null): string | null {
  if (writes === version) return null;
  const gen = "then run `bun scripts/gen-version.ts` to regenerate server-portable/version.ts (check 17e)";
  const inPlace = `change its value to '${version}', its comment and db/README.md's sentence naming what each stamp writes`;
  if (writes !== null && hi > frozenThrough && onMain === false) {
    return `the highest migration, ${pad3(hi)}, writes schema_version '${writes}' and is not on main as last fetched, so it is this cut's own stamp, which no brain that runs main has applied — fetch main first, and if main has it, add the next migration instead; otherwise ${inPlace}; ${gen}`;
  }
  const has = writes === null
    ? "writes no schema_version"
    : hi <= frozenThrough
      ? `writes schema_version '${writes}', and a release froze it`
      : onMain
        ? `writes schema_version '${writes}' and is on main, where a brain may have applied it`
        : `writes schema_version '${writes}', and git cannot say whether it is on main (if it is this cut's own stamp, not yet on main: ${inPlace}, and run gen-version.ts, in place of what follows)`;
  return `the highest migration, ${pad3(hi)}, ${has} — add db/migrations/${pad3(hi + 1)}_schema_version.sql upserting '${version}' (the last stamp's shape, its comment naming db/version.mjs's BRAIN_VERSION and check-consistency); move db/README.md's migration count, its map and its sentence naming what each stamp writes (check-consistency holds the count and the map), and the stamp's number in db/version.mjs's "(NNN today)" to ${pad3(hi + 1)}; ${gen}; this cut's range then ends on it`;
}

/** Whether a git remote's URL names the repository at `repoUrl` (an https URL): https or ssh, with or without `.git` or a trailing slash, the host's case aside. */
export function isRepoUrl(url: string, repoUrl: string): boolean {
  const norm = (u: string) => u.trim().replace(/^git@([^:]+):/, "https://$1/").replace(/^ssh:\/\/git@/, "https://").replace(/\/+$/, "").replace(/\.git$/, "").replace(/^https:\/\/([^/]+)/, (_, host: string) => `https://${host.toLowerCase()}`);
  return norm(url) === norm(repoUrl);
}

/** The frozen shas for a migration range, computed from the templates on disk. */
export function frozenShasForRange(lo: number, hi: number, readMig: (n: number) => string | null): Record<string, string> {
  const shas: Record<string, string> = {};
  for (let n = lo; n <= hi; n++) {
    const tpl = readMig(n);
    if (tpl === null) throw new Error(`no migration file for ${pad3(n)} in the release range ${pad3(lo)}..${pad3(hi)}`);
    shas[pad3(n)] = migrationSha(tpl);
  }
  return shas;
}

/**
 * A cut that stopped part-way, read from changes/ and the release list (SMD-4655). write() writes the numbered files,
 * changes/README.md's index, CHANGELOG.md, releases.json and server-portable/version.ts, and removes the fragments
 * last, so a stop leaves its fragments beside the files it numbered, before releases.json is written or after, and
 * the remedy differs:
 *   - before: the files are numbered past the last change releases.json records. That NUMBER reads them whatever was
 *     done to their titles since (a reviewer of SMD-4630 retitled each file a real stop wrote, and the next --write
 *     numbered all 48 again); when a fragment's title is one of theirs too, the words drop "numbered by hand". The
 *     remedy undoes the cut: delete the files, put the index and CHANGELOG.md back.
 *   - after: the files are recorded, and the number sees nothing. A fragment whose TITLE a numbered file carries is
 *     done: a stop before the fragments' removal, or a released record's fragment come back by a merge or a copy
 *     (check 15 refuses such a title on every pull request). The remedy finishes the cut: delete the fragment, write
 *     server-portable/version.ts. An uncommitted stop is also read by the last entry recorded at HEAD, titles edited
 *     or not; with HEAD's own words. At HEAD every fragment still there was numbered by that cut (--write needs a
 *     clean tree and numbers them all), so when one's title matches no file, some were retitled, and the cut is
 *     undone rather than finished: finishing would leave the unmatched ones for the next cut to number again.
 * A last entry with no `changes` range is refused: the number reads it, and release-artifacts.ts refuses to tag such
 * an entry (every entry has one since SMD-1860). `tree.tracked` names the entries of changes/ git tracks, null when
 * git cannot say: a stop whose files are all tracked is committed and undone from the commit before the cut, one
 * whose files none are is undone with `git restore`, and otherwise the words give both. Read from the files, not the
 * tree's cleanliness: a committed stop in a tree dirty for another reason (the version bump the dry run asks for,
 * say) is still committed, and `git restore` would put back the stop's own index and CHANGELOG.md section.
 * Not read: a stop after releases.json, committed, its files retitled since — no sign here reaches it. Null when
 * changes/ shows no stopped cut. Pure over a listing, so the self-check runs each state write() can stop in.
 */
export function stoppedCut(entries: ChangeEntry[], releases: Pick<Release, "version" | "server" | "changes">[], tree: { tracked: ReadonlySet<string> | null; head: string | null }): string | null {
  const { numbered, fragments } = classifyChanges(entries);
  if (fragments.length === 0) return null; // nothing pending: no cut stopped before removing its fragments
  const last = releases[releases.length - 1];
  if (last && !last.changes) return `releases.json's last entry, ${last.version}, records no change-file range (\`changes\`) — the cut reads a stopped earlier cut by it, and release-artifacts.ts refuses to tag a release without it; add the numbered files ${last.version} wrote as \`"changes": [first, last]\` and run again`;
  const byTitle = new Map(numbered.flatMap((e) => (e.heading ? [[e.heading.title, e] as const] : [])));
  const matches = fragments.flatMap((f) => {
    const record = fragmentRecord(parseFragment(f.text)?.body ?? "");
    const file = record === null ? undefined : byTitle.get(recordTitle(record));
    return file ? [{ fragment: f.name, file }] : [];
  });
  const recorded = last?.changes?.[1];
  const past = recorded === undefined ? [] : numbered.filter((e) => e.n > recorded);
  if (past.length) {
    // Before releases.json: undo the cut.
    const span = past.length === 1 ? `${CHANGES_REL}/${past[0].name}` : `${CHANGES_REL}/${past[0].name} to ${past[past.length - 1].name} (${past.length} files)`;
    const tracked = tree.tracked === null ? null : past.filter((e) => tree.tracked!.has(e.name)).length; // tree.tracked checked non-null on the left
    const uncommittedUndo = `delete ${span}, put changes/README.md and CHANGELOG.md back with \`git restore changes/README.md CHANGELOG.md\`, and run again`;
    const committedUndo = `delete ${span}, restore changes/README.md and CHANGELOG.md from the commit before the cut (\`git restore --source=<that commit> -- changes/README.md CHANGELOG.md\`), commit, and run again`;
    const undo = tracked === 0
      ? `the stop is not committed (git tracks none of the files): ${uncommittedUndo}`
      : tracked === past.length
        ? `the stop is committed (git tracks the files): ${committedUndo}`
        : `if the stop is not committed, ${uncommittedUndo}; if it is committed, ${committedUndo}`;
    const head = `${span} ${past.length === 1 ? "is" : "are"} numbered past ${recorded}, the last change releases.json records (release ${last!.version})`; // recorded is defined, so last is
    const theirs = matches.find((m) => m.file.n > recorded!); // past is non-empty only when recorded is defined
    if (theirs) return `${head}, and ${CHANGES_REL}/${theirs.file.name} carries ${theirs.fragment}'s record (same title) — a previous --write stopped after writing the numbered files, before releases.json; ${undo}`;
    return `${head}, and no fragment in ${CHANGES_REL}/ has ${past.length === 1 ? "its" : "their"} title — a previous --write stopped before releases.json and the titles were edited since, or a file was numbered by hand. A stopped cut: ${undo}. A file numbered by hand: make it a fragment again (${CHANGES_REL}/smd-NNNN.md, its ## Changelog and ## Record) for the cut to number`;
  }
  const atHead = last !== undefined && tree.head !== null && last.server === tree.head;
  // At HEAD, a fragment whose title matches no file is one the stopped cut numbered and a file retitled since:
  // finishing would leave it for the next cut, so the cut is undone below.
  if (matches.length && !(atHead && matches.length < fragments.length)) {
    // After releases.json: the fragment is numbered and recorded; finish the cut.
    const inRelease = (n: number) => releases.find((r) => r.changes && n >= r.changes[0] && n <= r.changes[1])?.version ?? "none";
    const list = matches.map((m) => `${m.fragment} as ${m.file.name} (release ${inRelease(m.file.n)})`).join(", ");
    const finish = `delete ${matches.map((m) => m.fragment).join(", ")}, run \`bun scripts/gen-version.ts\` (the cut writes server-portable/version.ts after releases.json)`;
    if (atHead) return `fragments still in ${CHANGES_REL}/ are already numbered, each file carrying its fragment's title: ${list} — releases.json's last entry, ${last!.version}, was recorded at HEAD (${tree.head}), so a previous --write, not committed, stopped after writing releases.json and before removing its fragments; finish it: ${finish}, and commit the cut`; // atHead implies last
    return `fragments still in ${CHANGES_REL}/ are already numbered, each file carrying its fragment's title: ${list} — a previous --write stopped after writing releases.json and before removing its fragments, or a released record's fragment came back by a merge or a copy; either way the fragment is done: ${finish}, and commit`;
  }
  if (atHead) {
    // After releases.json, uncommitted, some or every title edited: which file is which fragment's is unknown, so undo it.
    const [lo, hi] = last!.changes!; // atHead implies last, and a last entry without changes was refused above
    const unmatched = fragments.filter((f) => !matches.some((m) => m.fragment === f.name)).map((f) => f.name);
    return `releases.json's last entry, ${last!.version}, was recorded at HEAD (${tree.head}) while fragments are still in ${CHANGES_REL}/ — a previous --write, not committed, stopped after writing releases.json and numbered every one of them, and the titles of files it wrote were edited since (${unmatched.join(", ")} ${unmatched.length === 1 ? "matches" : "match"} none); undo it: delete the numbered files ${pad3(lo)} to ${pad3(hi)} that entry records, \`git restore changes CHANGELOG.md releases.json server-portable/version.ts\`, and run again`;
  }
  return null;
}

// ── The settings and flags a cut's section names (SMD-4132) ─────────────────

/** Where the brain's settings are documented, a setting the release ships live and one it removed named as removed. */
export const ENV_EXAMPLE = "deploy/.env.example";
/** A setting, `OB1_` and upper-case words joined by `_`. A family written with a star (`OB1_SLEEP_*`) names no one setting and is skipped. */
const SETTING_NAME = /(?<![\w-])OB1_[A-Z0-9]+(?:_[A-Z0-9]+)*(?![\w*])/g;
/** A flag, `--` and lower-case words joined by `-`, as `--budget` or `--statement-timeout`; `--` alone, or before a space, is none. */
const FLAG_NAME = /(?<![\w-])--[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\w-])/g;
/** A clause that says something is removed: `removed` or `retired` as a word. Narrow on purpose: a wider word ("replaced", "gone") reads a fragment's account of what it replaced as a removal. */
const REMOVAL = /\b(?:removed|retired)\b/i;
/** An assignment line of a settings file, a comment's `#` taken off: `NAME=` and what follows. */
const ASSIGNMENT = /^[A-Z][A-Z0-9_]*=/;

/** The settings and flags a text names, each once, in the order first named. */
export function settingNamesIn(text: string): string[] {
  return [...new Set([...text.matchAll(SETTING_NAME), ...text.matchAll(FLAG_NAME)].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((m) => m[0]))];
}

/**
 * Prose cut into clauses, white space folded. A sentence ends at a blank line, or after a `.`, `!` or `?` (a bracket,
 * quote or mark closing after it) that white space follows; it is cut again after a `:` or `;` that white space
 * follows, and a piece that names no setting or flag joins the clause before it (the first piece, the one after), so
 * "`--baseline` and `--force` are retired: each is refused by name, and … by `--reapply`" retires two flags, not the
 * third, while "Removed: `--quiet`" and "`OB1_X`: removed in 2.0" each keep the name beside its verb.
 */
export function clausesOf(text: string): string[] {
  const sentences = text.split(/\n[ \t]*\n/).flatMap((p) => p.split(/(?<=[.!?][)\]"'`*_]*)\s+/));
  return sentences.flatMap((s) => {
    const clauses: string[] = [];
    let pending = "";
    for (const piece of s.split(/(?<=[:;])\s+/)) {
      if (settingNamesIn(piece).length) { clauses.push(pending ? `${pending} ${piece}` : piece); pending = ""; }
      else if (clauses.length) clauses[clauses.length - 1] += ` ${piece}`;
      else pending = pending ? `${pending} ${piece}` : piece;
    }
    if (pending) clauses.push(pending);
    return clauses;
  }).map((c) => c.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/**
 * Where each setting and flag stands in a settings file's text (deploy/.env.example's): `live` when an assignment
 * line sets it, commented or not, or a clause names it that says nothing is removed; `removed` when only clauses
 * that say something is removed name it ("OB1_SLEEP_QUIET and OB1_SLEEP_BUDGET were removed in v2.0.0"); a name the
 * file does not hold is absent from the map. Comment lines are read as prose, their `#` taken off; an assignment line
 * parts the paragraphs around it.
 */
export function settingsFileStatus(text: string): Map<string, "live" | "removed"> {
  const status = new Map<string, "live" | "removed">();
  const prose: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/^\s*#\s?/, "");
    if (ASSIGNMENT.test(line.trim())) {
      for (const n of settingNamesIn(line)) status.set(n, "live");
      prose.push("");
    } else prose.push(line);
  }
  for (const c of clausesOf(prose.join("\n"))) {
    const removal = REMOVAL.test(c);
    for (const n of settingNamesIn(c)) if (!removal) status.set(n, "live"); else if (!status.has(n)) status.set(n, "removed");
  }
  return status;
}

/** The released sections of CHANGELOG.md before a cut: from the first `## [<version>]` heading on (the preamble and `## [Unreleased]` left out); empty when no release has one. */
export function releasedSections(changelog: string): string {
  const at = changelog.search(/^## \[\d/m);
  return at < 0 ? "" : changelog.slice(at);
}

/** A setting or flag a release's CHANGELOG section names: where it stands in the settings file, whether an earlier release named it, and the fragments naming it. */
export type ReleaseName = { name: string; env: "live" | "removed" | "absent"; earlier: boolean; names: string[]; removes: string[]; flagged: boolean };

/**
 * Every setting (`OB1_*`) and flag (`--flag`) a cut's CHANGELOG section names, read from each fragment's
 * `## Changelog` clause by clause (SMD-4132). A fragment `removes` a name a clause of its entry names that says
 * something is removed, and `names` it when a clause that says nothing is removed does: it describes the name as the
 * release ships it. A fragment adds a name it names that no earlier release's section does (`earlier`, read in
 * `released`, the released sections of CHANGELOG.md); a name one fragment adds and another removes is `flagged`:
 * v2.0.0's section promised SMD-2679's sleep clock, `OB1_SLEEP_BUDGET`, new in that release, which SMD-3379 removed
 * in it, and the cut was fixed by hand. A name an earlier release shipped is not flagged (SMD-3196's `--quiet`,
 * SMD-3338's `consolidate.ts --force`, beside SMD-3379 and SMD-3325 removing a `--quiet` and a `--force`), nor one a
 * fragment both names and removes itself, saying what it replaced. `envText` is the settings file at the cut, null
 * when there is none (every name then reads absent). Settings sort before flags, each by name. What names no setting
 * is not seen (SMD-3050's folder, renamed in the same release), nor a removal worded without `removed` or `retired`:
 * the list is for a reader.
 */
export function releaseNames(fragments: { name: string; body: string }[], envText: string | null, released: string): ReleaseName[] {
  const env = settingsFileStatus(envText ?? "");
  const before = new Set(settingNamesIn(released));
  const seen = new Map<string, { names: Set<string>; removes: Set<string> }>();
  for (const f of fragments) {
    for (const c of clausesOf(fragmentSection(f.body, "Changelog") ?? "")) {
      const removal = REMOVAL.test(c);
      for (const n of settingNamesIn(c)) {
        if (!seen.has(n)) seen.set(n, { names: new Set(), removes: new Set() });
        seen.get(n)![removal ? "removes" : "names"].add(f.name); // set the line above
      }
    }
  }
  const flagLast = (n: string) => (n.startsWith("--") ? 1 : 0);
  return [...seen].map(([name, { names, removes }]) => ({
    name,
    env: env.get(name) ?? ("absent" as const),
    earlier: before.has(name),
    names: [...names],
    removes: [...removes],
    flagged: !before.has(name) && names.size > 0 && removes.size > 0 && new Set([...names, ...removes]).size > 1,
  })).sort((a, b) => flagLast(a.name) - flagLast(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The dry run's lines for releaseNames' list: one per name, `!` before a flagged one, then the flagged ones said in words. */
export function renderReleaseNames(core: string, names: ReleaseName[]): string[] {
  if (names.length === 0) return [`The [${core}] section names no setting (OB1_*) and no flag (--flag).`];
  const out = [
    `Settings and flags the [${core}] section names (SMD-4132): each beside where it stands in ${ENV_EXAMPLE} (live; removed, named there only as removed; or absent), whether an earlier release's section names it (earlier) or none does (new), and the fragments that name it and that remove it.`,
    `Read it before --write, and reword a fragment that describes what this release no longer ships:`,
  ];
  const width = Math.max(...names.map((n) => n.name.length));
  for (const n of names) {
    const by = [n.names.length ? `named by ${n.names.join(", ")}` : "", n.removes.length ? `removed by ${n.removes.join(", ")}` : ""].filter(Boolean).join("; ");
    out.push(`  ${n.flagged ? "!" : " "} ${n.name.padEnd(width)}  ${n.env.padEnd(7)}  ${(n.earlier ? "earlier" : "new").padEnd(7)}  ${by}`);
  }
  const flagged = names.filter((n) => n.flagged);
  if (flagged.length === 0) out.push("Flagged: none — no name is added by one fragment and removed by another.");
  else {
    out.push(`Flagged — a name new in this release that one fragment adds and another removes; one of them describes what the release does not ship:`);
    for (const n of flagged) out.push(`  ${n.name}: added by ${n.names.join(", ")}; removed by ${n.removes.join(", ")}`);
  }
  return out;
}

// ── I/O and the plan ─────────────────────────────────────────────────────────

/** Where a fragment arrived on this branch's first-parent line: the commit that brought it (its full sha) and that commit's committer time. */
type Arrival = { commit: string; at: number };

/**
 * The fragments in merge order — when each ARRIVED on this branch's first-parent
 * line (the merge commit that brought it, or the commit that added it here),
 * not when its author committed it on a branch; a fragment created in a merge
 * shows no diff without --first-parent, a renamed one is an R without
 * --no-renames; the newest add is the one that counts (a name a cut deleted and
 * a later PR re-created has two). A tie goes by name (fragmentOrder): by ticket
 * number, a ticket's `smd-NNNN.md` before its pieces (SMD-4630); the dry run
 * names each tie (sharedArrivals, SMD-4644). A fragment git
 * does not track has no arrival and sorts last; the plan says so and --write
 * refuses it. Read
 * through changes-index's one reader, so a symlink or a pipe named like a fragment
 * is a stray the plan refuses, not a file this numbers (the check's rule).
 */
function landedAt(name: string): Arrival | null {
  try {
    // Tracked at all? An uncommitted re-creation of a name a cut once deleted
    // still has the old path's history; git ls-files answers for the file.
    execFileSync("git", ["ls-files", "--error-unmatch", "--", `changes/${name}`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    // The NEWEST add on the first-parent line is this file's arrival (a name
    // deleted by a cut and re-created later has two).
    const out = execFileSync("git", ["log", "-1", "--first-parent", "--diff-filter=A", "--no-renames", "--format=%H %ct", "--", `changes/${name}`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!out) return null;
    const [commit, at] = out.split(" ");
    return { commit, at: Number(at) };
  } catch {
    return null; // untracked, or no repository (a copied tree)
  }
}

/**
 * The merges of main on this branch's first-parent line (SMD-4644): each merge commit on it that main does not hold
 * — one made on this branch, so since it left main after the last release — with a parent past its first that main
 * holds. Every record main gained between the branch point and such a merge arrives at the merge, one committer time
 * for all, and landedAt's reading would number them by ticket, not in the order they merged to main. Main is the
 * project remote's main as last fetched (projectMain), and the local main only when git has no remote one: a local
 * main that a pull merged the remote's into, or that holds the cut's branch, holds HEAD's own merges, and read as
 * main it would hide them (SMD-4644's review). Null when git has neither, or cannot say.
 */
function mainMergesOnLine(): string[] | null {
  const main = projectMain() ?? (hasCommit("refs/heads/main") ? "refs/heads/main" : null);
  if (main === null) return null;
  const held = (commit: string) => {
    try { git(["merge-base", "--is-ancestor", commit, main]); return true; } catch { return false; } // exit 1: not an ancestor
  };
  try {
    const offMain = git(["rev-list", "--first-parent", "--merges", "HEAD", "--not", main]).split("\n").filter(Boolean);
    return offMain.filter((merge) => git(["rev-list", "--parents", "-n", "1", merge]).split(" ").slice(2).some(held)); // the merge, its first parent, then the parents it merged in
  } catch {
    return null;
  }
}

/** The words refusing a cut whose branch merged main in (SMD-4644): each merge, the records it brought, and what to do. Pure, so the self-check reads it. */
function mainMergeRefusal(merges: string[], arrivals: ReadonlyMap<string, Arrival | null>): string {
  const brought = (merge: string) => [...arrivals].filter(([, a]) => a?.commit === merge).map(([name]) => name);
  const list = merges.map((m) => { const names = brought(m); return `${m.slice(0, 7)}, which brought ${names.length ? names.join(", ") : "no record"}`; }).join("; ");
  return `this branch merged main in since the last release (${list}) — every record a merge of main brings arrives at that one merge, at one time, so the cut would number them by ticket, not in the order they merged to main. Rebuild the cut on the new main instead of merging it: a new branch from main's tip, the version commit again, then --write (MAINTAINING.md, "Cutting a release")`;
}

/**
 * Records that share an arrival time, each group in the order the cut gives it (by ticket, fragmentOrder), so a tie
 * is seen before --write (SMD-4644): records one commit brought, or two merges in one committer second, whose order
 * between them is not read.
 */
function sharedArrivals(ordered: { name: string; landed?: number; commit?: string }[]): string[] {
  const byTime = new Map<number, typeof ordered>();
  for (const f of ordered) if (f.landed !== undefined) byTime.set(f.landed, [...(byTime.get(f.landed) ?? []), f]);
  return [...byTime.values()].filter((g) => g.length > 1).map((g) => {
    const commits = [...new Set(g.map((f) => (f.commit ?? "").slice(0, 7)))];
    const how = commits.length === 1 ? `in one commit (${commits[0]})` : `in ${commits.length} commits in one second (${commits.join(", ")}) — which of them landed first is not read; check their order`;
    return `${g.map((f) => f.name).join(", ")}: landed ${new Date(g[0].landed! * 1000).toISOString().slice(0, 19)}Z, ${how}`; // landed is set for each in byTime
  });
}

function orderedFragments(fragments: FragmentChange[], arrival: (name: string) => Arrival | null = landedAt, mainMerges: () => string[] | null = mainMergesOnLine) {
  const at = new Map(fragments.map((f) => [f.name, arrival(f.name)])); // one child process per fragment, not per comparison
  const merges = mainMerges();
  if (merges?.length) throw new Error(mainMergeRefusal(merges, at));
  const key = (f: FragmentChange) => at.get(f.name)?.at ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...fragments].sort((a, b) => (key(a) - key(b)) || fragmentOrder(a, b)).map((f) => ({ ...f, landed: at.get(f.name)?.at, commit: at.get(f.name)?.commit }));
  return { ordered, ties: sharedArrivals(ordered), mainUnread: merges === null };
}

/** number → file name under db/migrations, listed once when first asked (an import runs no I/O). */
let migrationFilesCache: Map<number, string> | null = null;
function migrationFiles() {
  return (migrationFilesCache ??= new Map(readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{3}_.*\.sql$/.test(f)).map((f) => [Number(f.slice(0, 3)), f])));
}
function readMig(n: number): string | null {
  const f = migrationFiles().get(n);
  return f ? readFileSync(join(MIGRATIONS_DIR, f), "utf8") : null;
}

function buildPlan() {
  const releases = readReleases();
  const entries = readChangeEntries(ROOT);
  const { numbered: existing, fragments: pending, other } = classifyChanges(entries);
  // The directory this cut builds on must be sound — check 15's rules, applied
  // here too because a local run before CI on a tree two branches both numbered,
  // or with a stray beside the files, would otherwise stack a release on the flaw.
  if (other.length) throw new Error(`${CHANGES_REL}/ holds ${other.map((o) => o.name).join(", ")} — not a change file or a fragment; run check-consistency and clear the directory before cutting a release`);
  if (existing.length === 0) throw new Error(`${CHANGES_REL}/ holds no numbered change file to number after — the first filed change is ${FIRST_FILED}`);
  for (let i = 0; i < existing.length; i++) {
    const want = FIRST_FILED + i;
    if (existing[i].n !== want) throw new Error(`${CHANGES_REL}/ is not contiguous at ${existing[i].name} (expected change ${want}) — run check-consistency and fix the directory before cutting a release`);
  }
  if (pending.length === 0) throw new Error(`nothing to release — no ${CHANGES_REL}/smd-NNNN.md fragment has landed since the last cut`);
  // A branch that merged main in is refused here, before the order is used (SMD-4644).
  const order = orderedFragments(pending);
  const fragments = order.ordered.map(({ name, text, landed }) => {
    // Check 16's rules, the same function: a cut refuses what CI would.
    const problems = fragmentProblems(text, name);
    if (problems.length) throw new Error(`${name}: ${problems.join("; ")} (check-consistency, check 16)`);
    const parsed = parseFragment(text) as { fm: CheckedFrontMatter; body: string }; // fragmentProblems passed it: front matter present, type and bump strings from their sets, tickets a list
    return { name, landed, ...parsed, fork: fragmentRecord(parsed.body)! }; // fragmentProblems refused a fragment without a record section
  });
  // A previous --write that stopped part-way leaves records beside the fragments
  // they came from; a second run would number them again. stoppedCut reads it by
  // the files' number and their titles, and an uncommitted one by HEAD (SMD-4655).
  const head = gitHead();
  const stopped = stoppedCut(entries, releases, { tracked: trackedChanges(), head: head === "unknown" ? null : head });
  if (stopped) throw new Error(stopped);
  // Merge order comes from each fragment's add commit; a shallow clone has one
  // commit and would order by ticket number, silently. Refuse it.
  if (isShallow()) throw new Error("this checkout is shallow, so the fragments' merge order cannot be read — fetch the full history (actions/checkout: fetch-depth: 0) and run again");
  const version = nextVersion(releases, fragments.map((f) => f.fm.bump));
  let n = highestChangeNumber(existing);
  const numbered = fragments.map((f) => ({ number: ++n, ...f, file: renderChangeFile(n, f.fork) }));
  const changeRange: [number, number] = [numbered[0].number, numbered[numbered.length - 1].number]; // pending is non-empty (refused above)
  // The index as it will read after the cut, from the plan — rendered (and the
  // marker pair checked) before a single file is written, so an index file this step
  // cannot write into is refused with nothing half-applied. The numbered files
  // alone reach it (SMD-2084): those there are, then those the plan writes.
  const after = [...existing, ...classifyChanges(numbered.map((f) => ({ name: f.file.name, text: f.file.text }))).numbered];
  const indexAfter = spliceIndex(readFileSync(join(ROOT, INDEX_FILE), "utf8"), renderIndex(after));
  const migNums = [...migrationFiles().keys()];
  const lo = highestReleasedMigration(releases) + 1;
  const hi = Math.max(...migNums);
  const range: [number, number] | null = hi >= lo ? [lo, hi] : null; // never null since SMD-1860 — every cut adds the migration that writes its version (the precondition below) — and kept as the type says for the manifest entries the reader still accepts
  // Before --write: the tree says the version it is about to record. The brain
  // reports BRAIN_VERSION through the highest schema_version migration (044 at
  // the baseline), so a cut bumps the constant and adds that migration FIRST,
  // as the highest on disk — inside the range this cut freezes, so a brain that
  // applies the range reports the version, and no later cut has to close a
  // one-migration gap. The dry run prints these as the next step; --write
  // refuses on them (SMD-1860). The new migration follows the highest, except
  // that a stamp this cut wrote with the wrong value, which main does not
  // have, is changed in place (versionMigrationAdvice, SMD-5342).
  const before: string[] = [];
  if (BRAIN_VERSION !== version) before.push(`db/version.mjs's BRAIN_VERSION is '${BRAIN_VERSION}'; this cut is ${version} — bump it, with its doc comment's release list and the two lines of its self-check that name it`);
  const writes = readMig(hi) === null ? null : schemaVersionValue(readMig(hi)!); // hi is a key of migrationFiles()
  const stamp = versionMigrationAdvice(hi, highestReleasedMigration(releases), writes, version, onMain(migrationFiles().get(hi)!));
  if (stamp) before.push(stamp);
  // Every migration a fragment says it ships lies in the range this cut freezes:
  // one already frozen by an earlier release, or one with no file, is a fragment
  // that lies about its migration and a changelog that would say so.
  for (const f of fragments) {
    for (const mig of f.fm.migrations ?? []) {
      const num = Number(mig);
      if (!range || num < lo || num > hi) throw new Error(`${f.name} lists migration ${pad3(num)}, which is not in this cut's range (${range ? `${pad3(lo)}..${pad3(hi)}` : "none"}) — ${num < lo ? "an earlier release froze it" : "no such file under db/migrations/"}`);
    }
  }
  const tickets = [...new Set(fragments.flatMap((f) => f.fm.tickets))];

  // The changelog and the release entry, rendered here too: every throw the cut
  // can raise — a CHANGELOG.md with no Unreleased section, a migration missing from
  // the range — happens before write() has touched a file.
  // The release's day in the house zone (the one every review pass in the log
  // was committed in and mechanism-yield.ts defaults to, SMD-1728), not the
  // machine's: a cut at 20:00 in Chicago is not dated tomorrow. Built from the
  // date's parts, so the YYYY-MM-DD shape check 17a wants is asserted, not a
  // locale's habit.
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const core = version.split("+")[0];
  const changelogBefore = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  // CHANGELOG.md already holding this version's section would be doubled. A cut
  // that stopped after writing it, before releases.json, is stoppedCut's (its
  // files are numbered past the last recorded change); this is the backstop for
  // a section put there another way. A ticket shared with the last release is
  // no sign of a stopped cut: a ticket may ship a second fragment.
  if (changelogBefore.includes(`## [${core}]`)) {
    throw new Error(`CHANGELOG.md already has a ## [${core}] section while fragments are still in ${CHANGES_REL}/ — put CHANGELOG.md back as it was before this cut and run again`);
  }
  // Whatever sits under ## [Unreleased] is replaced by the version section; a
  // hand-written note there would vanish. Only the placeholder paragraph may sit there.
  const unreleased = /## \[Unreleased\]\n([\s\S]*?)(?=\n## \[|\n\[Unreleased\]:)/.exec(changelogBefore);
  const placeholder = (unreleased?.[1] ?? "").trim(); // empty, or one italic paragraph (_…_ with a closing mark), possibly wrapped
  if (placeholder && !(/^_[\s\S]*_[.!]?$/.test(placeholder) && !/\n\s*\n/.test(placeholder))) {
    throw new Error("CHANGELOG.md carries hand-written lines under ## [Unreleased]; the release step replaces that body — move them into a fragment's ## Changelog first");
  }
  // The new version's compare link, from the last release's tag (or the upstream pin, for the first): the output
  // check holds the link the cut writes to it (SMD-5341).
  const compareUrl = releases.length ? `${REPO_URL}/compare/v${releases[releases.length - 1].version.split("+")[0]}...v${core}` : `${REPO_URL}/compare/upstream-pin-${UPSTREAM_PIN}...v${core}`;
  const changelogAfter = insertChangelogSection(changelogBefore, renderChangelogSection(version, date, numbered), core, compareUrl);
  // The output read back against the fragments and the file before the cut, before a file is written, so a cut that
  // would say something other than they do, or change what it should keep, is refused, by the dry run too (SMD-5296,
  // SMD-5341).
  const wrong = outputProblems(numbered, numbered.map((f) => f.file), core, changelogBefore, changelogAfter, compareUrl, date);
  if (wrong.length) throw new Error(`the cut would not write what its fragments say, so it writes nothing:\n  - ${wrong.join("\n  - ")}`);
  const entry: Release = { version, range, server: gitHead(), upstream: UPSTREAM_PIN, date, tickets, changes: changeRange };
  if (range) entry.frozenShas = frozenShasForRange(range[0], range[1], readMig);
  // The settings and flags the section names, for the dry run to list beside the settings file (SMD-4132).
  let envText: string | null = null;
  try { envText = readFileSync(join(ROOT, ENV_EXAMPLE), "utf8"); } catch { envText = null; } // no settings file: every name reads absent, and the dry run says so
  const names = releaseNames(numbered, envText, releasedSections(changelogBefore));
  return { releases, fragments: numbered, version, range, tickets, date, indexAfter, changelogAfter, entry, before, ties: order.ties, mainUnread: order.mainUnread, names, envFound: envText !== null };
}

/** What buildPlan renders: everything --write applies, and everything the dry run prints. */
type Plan = ReturnType<typeof buildPlan>;

function printPlan(plan: Plan) {
  const core = plan.version.split("+")[0];
  console.log(`Release: ${plan.version}`);
  console.log(`Migration range: ${plan.range ? `${pad3(plan.range[0])}..${pad3(plan.range[1])}` : "none (no schema change)"}`);
  console.log(`Tickets: ${plan.tickets.join(", ")}`);
  console.log(`\nChange files to write (and the fragment each replaces), in the order the fragments landed on this branch:`);
  for (const f of plan.fragments) console.log(`  ${CHANGES_REL}/${f.file.name}  <-  ${CHANGES_REL}/${f.name}  (${f.landed ? `landed ${new Date(f.landed * 1000).toISOString().slice(0, 16)}Z` : "not committed — ordered last"})`);
  if (plan.ties.length) {
    console.log(`\nRecords that share an arrival, numbered by ticket among themselves, not by which landed first (SMD-4644):`);
    for (const t of plan.ties) console.log(`  - ${t}`);
  }
  if (plan.mainUnread) console.log(`\n${MAIN_UNREAD}; --write refuses until it does`);
  console.log(`\nCHANGELOG.md [${core}] section:\n`);
  console.log(renderChangelogSection(plan.version, plan.date, plan.fragments).split("\n").map((l) => "  " + l).join("\n"));
  if (!plan.envFound) console.log(`(${ENV_EXAMPLE} not found: every name below reads absent)`);
  console.log(renderReleaseNames(core, plan.names).join("\n") + "\n");
  if (plan.range) {
    const shas = plan.entry.frozenShas!; // buildPlan sets it whenever range is
    console.log(`releases.json entry would freeze ${Object.keys(shas).length} migration(s): ${Object.entries(shas).map(([k, v]) => `${k}:${v}`).join(", ")}`);
  }
  if (plan.before.length) {
    console.log(`\nBefore --write, in one commit (the tree must say the version it records):`);
    for (const b of plan.before) console.log(`  - ${b}`);
    console.log(`(dry run — nothing written; --write refuses until the above is done)`);
  } else console.log(`\n(dry run — nothing written; pass --write to apply, commit, and open the PR; the tag comes after the merge)`);
}

function write(plan: Plan) {
  // Everything was rendered in buildPlan; this only writes (the release author
  // reviews the diff; this is not run in CI). The new numbered files first —
  // pure additions — then the three overwrites (changes/README.md's index, CHANGELOG.md's
  // section under Unreleased with its compare link, releases.json's entry), and
  // the fragments are removed last. A failure part-way is recovered by reverting
  // the working tree to the commit before the cut and running again; buildPlan
  // refuses to run on top of a half-applied cut rather than double it, read by
  // stoppedCut, whose self-check replays these steps in this order and stops
  // after each (SMD-4655): a change to the order changes that list too.
  for (const f of plan.fragments) writeFileSync(join(CHANGES_ABS, f.file.name), f.file.text);
  writeFileSync(join(ROOT, INDEX_FILE), plan.indexAfter);
  writeFileSync(join(ROOT, "CHANGELOG.md"), plan.changelogAfter);
  writeFileSync(join(ROOT, "releases.json"), JSON.stringify([...plan.releases, plan.entry], null, 2) + "\n");
  // The server's generated version module names the range the entry just
  // written records (SMD-2041); rendered after it, since it reads releases.json.
  writeFileSync(join(ROOT, "server-portable", "version.ts"), renderVersionTs());
  for (const f of plan.fragments) unlinkSync(join(CHANGES_ABS, f.name));

  console.log(`Wrote ${plan.fragments.length} change file(s), changes/README.md's index, CHANGELOG.md, releases.json and server-portable/version.ts for ${plan.version}${plan.range ? ` (migrations ${pad3(plan.range[0])}..${pad3(plan.range[1])} frozen)` : ""}.`);
  console.log(`Next: commit this as the cut's second commit, run check-consistency, and open the PR. Once it has merged, tag the merge commit — git tag -a v${plan.version.split("+")[0]} <merge sha> -m '${plan.version}' && git push origin v${plan.version.split("+")[0]} — and .github/workflows/release.yml publishes the images and the release from it (scripts/release-artifacts.ts refuses a tag that does not name this cut).`);
}

function gitStatus() {
  try { return execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; } // no repository (a copied tree)
}

/** The names under changes/ git tracks (SMD-4655: whether a stopped cut is committed); null when git cannot say. */
function trackedChanges(): Set<string> | null {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--", CHANGES_REL], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return new Set(out.split("\0").filter(Boolean).map((p) => p.slice(CHANGES_REL.length + 1)));
  } catch {
    return null; // no repository (a copied tree)
  }
}

function isShallow() {
  try { return execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true"; }
  catch { return false; } // no repository at all (a copied tree): a dry run orders by ticket number, as landedAt says; --write refuses
}

/** A git command's output, trimmed; throws when git exits non-zero or there is no repository. */
const git = (args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
function hasCommit(ref: string) {
  try { git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]); return true; } catch { return false; }
}

/** What the plan says when git has no main to read a merge of it by (mainMergesOnLine, SMD-4644). */
const MAIN_UNREAD = "git has no main here (neither the project remote's, as last fetched, nor a local one), so whether this branch merged main in is unread — fetch main";
/**
 * The project's main as last fetched: the main of the remote whose URL is
 * REPO_URL, since `origin` may be another copy or upstream, whose main says
 * nothing of this one's. Null when git cannot say: no repository, no such
 * remote, or no main fetched from it.
 */
function projectMain(): string | null {
  let remote: string | undefined;
  try { remote = git(["remote"]).split("\n").filter(Boolean).find((r) => isRepoUrl(git(["remote", "get-url", r]), REPO_URL)); } catch { return null; }
  if (!remote) return null;
  const ref = `refs/remotes/${remote}/main`;
  return hasCommit(ref) ? ref : null;
}

/** Whether db/migrations/<file> is on the project's main as last fetched (projectMain); null when git cannot say. */
function onMain(file: string): boolean | null {
  const ref = projectMain();
  if (!ref) return null;
  try { git(["cat-file", "-e", `${ref}:db/migrations/${file}`]); return true; } catch { return false; }
}

function gitHead() {
  try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return "unknown"; }
}

function selfCheck() {
  let bad = 0;
  const ok = (cond: boolean, label: string) => { if (!cond) { console.error(`FAIL ${label}`); bad++; } };
  ok(nextVersion([], ["minor"]) === "1.0.0", "first cut is 1.0.0 whatever the bump");
  ok(nextVersion([{ version: "1.0.0" }], ["patch", "minor"]) === "1.1.0", "strongest bump wins (minor over patch)");
  ok(nextVersion([{ version: "1.4.2" }], ["major", "minor"]) === "2.0.0", "a major resets minor and patch");
  ok(bumpVersion("1.2.3", "patch") === "1.2.4", "patch increments the patch");
  // SMD-3317: a version is plain from 2.0.0 — the pin's build metadata on the last 1.x release is dropped, not carried.
  ok(nextVersion([{ version: "1.9.0+upstream.9543c29" }], ["minor", "major"]) === "2.0.0", "the cut after 1.9.0+upstream.9543c29 is plain 2.0.0");
  ok(bumpVersion("1.9.0+upstream.9543c29", "minor") === "1.10.0", "a minor on a pinned 1.x version is plain too");
  ok(highestChangeNumber([{ n: 18 }, { n: 100 }]) === 100, "highest change number from the directory (an empty directory is refused before this is asked)");
  const cf = renderChangeFile(101, "A title — a consequence (SMD-1)\n\nBody line.");
  ok(cf.name === "101-a-title.md" && cf.text === "# 101. A title — a consequence (SMD-1)\n\nBody line.\n", "a change file from a fragment body: name from the title's first clause, `# N.` heading, the body");
  ok(renderChangeFile(102, "Only a title (SMD-2)").text === "# 102. Only a title (SMD-2)\n", "a body of one line is a heading alone");
  ok(renderChangeFile(103, "### A title (SMD-3)\n\nBody.").text.startsWith("# 103. A title (SMD-3)\n"), "a heading mark on the title line is stripped, not doubled");
  ok(fragmentSection("## Changelog\nx\n\n## FORK\nT (SMD-1)\n\nBody.\n\n## Measured after\n\nKept.\n", "FORK")!.endsWith("## Measured after\n\nKept."), "a FORK body keeps its own ## sub-headings to the end of the file");
  ok(fragmentRecord("## Changelog\nx\n\n## Record\nT (SMD-1)\n\nBody.\n\n## Measured after\n\nKept.\n")!.endsWith("## Measured after\n\nKept."), "a ## Record body keeps its own ## sub-headings to the end of the file, as ## FORK's did (SMD-3765)");
  ok(fragmentRecord("## Changelog\nx\n\n## FORK\nT (SMD-1)\n\nBody.\n")!.startsWith("T (SMD-1)"), "a fragment written before SMD-3765, under ## FORK, is read as its record");
  ok(changeFileName(104, "A".repeat(200) + " (SMD-4)").length <= 60, "one long word is cut to the slug budget");
  ok(changeFileName(105, ["B".repeat(60), "C".repeat(60), "D".repeat(60)].join(" ") + " (SMD-5)").length <= 60, "three long words: the budget applies from the first");
  ok(changeFileName(106, "Only the (SMD-6)") === "106-only.md" && changeFileName(107, "The (SMD-7)") === "107-the.md", "a trailing stop word goes while a word remains");
  const frags = [
    { fm: { type: "fixed" }, body: "## Changelog\nfixed a thing (SMD-2)\n" },
    { fm: { type: "added" }, body: "## Changelog\nadded a thing (SMD-1)\n" },
  ];
  const section = renderChangelogSection("1.0.0+upstream.x", "2026-09-30", frags);
  ok(section.includes("## [1.0.0] - 2026-09-30"), "changelog section header (no build metadata)");
  ok(section.indexOf("### Added") < section.indexOf("### Fixed"), "headings in Keep a Changelog order, not fragment order");
  ok(/- added a thing \(SMD-1\)/.test(section), "an entry is a bullet");
  const shas = frozenShasForRange(1, 2, (n) => (n === 1 ? "SELECT 1;\n" : "SELECT 2;\n"));
  ok(shas["001"] === migrationSha("SELECT 1;\n") && shas["002"] === migrationSha("SELECT 2;\n"), "frozen shas over a range");
  let threw = false;
  try { frozenShasForRange(1, 1, () => null); } catch { threw = true; }
  ok(threw, "a missing migration in the range throws");
  ok(schemaVersionValue("INSERT INTO ob1_config (key, value) VALUES\n  ('schema_version', '1.0.0+upstream.abc')\nON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;") === "1.0.0+upstream.abc" && schemaVersionValue("CREATE INDEX x ON y (z);") === null, "the version migration's value is read through db/version.mjs's one reader (a cut's precondition)");
  // The mutation helper: the changelog section lands under Unreleased with its link.
  const clOut = insertChangelogSection("# Changelog\n\n## [Unreleased]\n\n_placeholder_\n\n[Unreleased]: https://x/compare/upstream-pin-abc...HEAD\n", "## [1.0.0] - 2026-09-30\n### Added\n- x (SMD-1)\n", "1.0.0", "COMPARE");
  ok(clOut.indexOf("## [Unreleased]") < clOut.indexOf("## [1.0.0] - 2026-09-30") && /\[1\.0\.0\]: COMPARE/.test(clOut) && /\[Unreleased\]: https:\/\/x\/compare\/v1\.0\.0\.\.\.HEAD/.test(clOut) && !/_placeholder_/.test(clOut), "a changelog section lands under Unreleased, with its compare link, replacing the placeholder; Unreleased now compares from this version's tag");
  // SMD-5294: a section and a compare link holding every replacement pattern go in verbatim, the text before and after
  // them unchanged; with a replacement string, `$`` pasted the file's preamble into the section.
  const dollars = "## [1.0.0] - 2026-09-30\n### Fixed\n- a `$tag$` in a comment; $` and $' and $& and $1 and $$ and $<g> (SMD-1)\n";
  const clHead = "# Changelog\n\nA preamble that must not be copied.\n\n## [Unreleased]\n\n_placeholder_\n\n[Unreleased]: https://x/compare/upstream-pin-abc...HEAD\n";
  const clDollars = insertChangelogSection(clHead, dollars, "1.0.0", "https://x/compare/$&...$1");
  ok(clDollars.includes(dollars) && clDollars.split("A preamble that must not be copied.").length === 2 && clDollars.includes("[1.0.0]: https://x/compare/$&...$1\n")
     && clDollars.startsWith("# Changelog\n\nA preamble that must not be copied.\n\n## [Unreleased]\n\n## [1.0.0]"),
     "a section and a compare link holding $`, $', $&, $1, $$ and $<g> go in verbatim, the preamble once (SMD-5294)");
  let clThrew = false;
  try { insertChangelogSection("# Changelog\n\nno unreleased\n", "x", "1.0.0", "u"); } catch { clThrew = true; }
  ok(clThrew, "insertChangelogSection throws when there is no Unreleased section");
  // SMD-5296: the output read back against the fragments. A cut of two fragments, rendered by the functions above,
  // matches; then the output is changed one way at a time.
  const outFrags = [
    { name: "smd-1.md", fm: { type: "fixed" }, body: "## Changelog\nA `$tag$` in a comment\nno longer hides a function (SMD-1).\n\n## Record\n### A first title (SMD-1)\n\nIts body.\n" },
    { name: "smd-2.md", fm: { type: "added" }, body: "## Changelog\nA second thing (SMD-2).\n\n## Record\nA second title (SMD-2)\n" },
  ];
  const outFiles = outFrags.map((f, i) => renderChangeFile(200 + i, fragmentRecord(f.body)!)); // each has a record
  const outBefore = "# Changelog\n\nAll notable changes, newest first.\n\n## [Unreleased]\n\n_Nothing yet._\n\n## [1.0.0] - 2026-01-01\n\n### Added\n- the first (SMD-0)\n\n[Unreleased]: https://x/compare/v1.0.0...HEAD\n[1.0.0]: https://x/compare/p...v1.0.0\n";
  const outSection = renderChangelogSection("1.1.0", "2026-02-02", outFrags);
  const outAfter = insertChangelogSection(outBefore, outSection, "1.1.0", "https://x/compare/v1.0.0...v1.1.0");
  const outOf = (written: { name: string; text: string }[] = outFiles, after = outAfter) => outputProblems(outFrags, written, "1.1.0", outBefore, after, "https://x/compare/v1.0.0...v1.1.0", "2026-02-02");
  const says = (problems: string[], ...parts: string[]) => problems.some((p) => parts.every((part) => p.includes(part)));
  ok(outOf().length === 0, "a cut's change files and changelog section, as the cut renders them, say what its fragments do (SMD-5296)");
  ok(says(outOf([{ ...outFiles[0], text: outFiles[0].text.replace("Its body.", "Its bo") }, outFiles[1]]), "smd-1.md", "none of the change files"), "a record cut short in its change file is refused, naming the fragment (SMD-5296)");
  ok(says(outOf([...outFiles, { name: "202-copy.md", text: outFiles[0].text.replace("# 200.", "# 202.") }]), "smd-1.md", "2 change files"), "a record written to two change files is refused, naming the fragment (SMD-5296)");
  ok(says(outOf([outFiles[0], { ...outFiles[1], text: outFiles[1].text + "\nA line no fragment wrote.\n" }]), "201-a-second-title.md", "no fragment's record"), "a change file holding more than its record is refused, naming the file (SMD-5296)");
  ok(says(outOf(outFiles, outAfter.replace("no longer hides", "no longer hide")), "smd-1.md", "no bullet") && says(outOf(outFiles, outAfter.replace("no longer hides", "no longer hide")), "a bullet no fragment wrote"), "a changelog entry changed on the way out is refused, naming the fragment and the stray bullet (SMD-5296)");
  ok(says(outOf(outFiles, outAfter.replace("- A second thing (SMD-2).\n", "")), "smd-2.md", "no bullet"), "a changelog entry lost from the section is refused, naming the fragment (SMD-5296)");
  ok(says(outOf(outFiles, outAfter.replace("### Added\n", "### Added\nA line under a heading.\n")), "no heading and no bullet"), "a line in the section that is no heading and no bullet is refused (SMD-5296)");
  ok(says(outOf(outFiles, outAfter.replace("### Fixed", "### Added")), "smd-1.md", "under ### Fixed"), "a changelog entry under another type's heading is refused, naming the fragment (SMD-5296)");
  ok(says(outOf(outFiles, outAfter.replace("### Fixed", "### Mended")), "no change type"), "a heading in the section that is no change type is refused (SMD-5296)");
  ok(says(outOf(outFiles, outAfter.replace("newest first", "oldest first")), "is not as it was"), "the text before ## [Unreleased] changed is refused (SMD-5296)");
  const shortFrag = [{ name: "smd-3.md", fm: { type: "fixed" }, body: "## Changelog\nA fragment's `## Changelog` is read whole (SMD-3).\n\n## Record\nA third title (SMD-3)\n" }];
  const shortBefore = "# Changelog\n\n## [Unreleased]\n\n_Nothing yet._\n\n[Unreleased]: https://x/compare/v1.0.0...HEAD\n";
  const shortAfter = insertChangelogSection(shortBefore, renderChangelogSection("1.1.0", "2026-02-02", shortFrag), "1.1.0", "https://x/compare/v1.0.0...v1.1.0");
  ok(outputProblems(shortFrag, [renderChangeFile(300, fragmentRecord(shortFrag[0].body)!)], "1.1.0", shortBefore, shortAfter, "https://x/compare/v1.0.0...v1.1.0", "2026-02-02").length === 0, "an entry naming `## Changelog` holds a short preamble's `# Changelog` and is no second copy of it (SMD-5296)");
  // SMD-5294's cut, replayed: it inserted the section with a replacement string, which read the entry's `$`` as
  // "the text before the match" and pasted the preamble into the section.
  const oldInsert = outBefore.replace(/(## \[Unreleased\]\n)([\s\S]*?)(?=\n## \[|\n\[Unreleased\]:)/, `$1\n${outSection}`);
  const replayed = outOf(outFiles, oldInsert);
  ok(says(replayed, "smd-1.md", "no bullet") && says(replayed, "appears 2 times"), "SMD-5294's replacement string on a `$tag$` entry is refused, naming the fragment and the preamble found twice (SMD-5296)");
  // SMD-5341: the rest of CHANGELOG.md held against the file before the cut, and the new section's heading and blank
  // lines. Each wrong cut below passed outputProblems before SMD-5341.
  const rest = (after: string) => outOf(outFiles, after);
  const restWrong = (after: string, ...parts: string[]) => { const p = rest(after); return after !== outAfter && says(p, ...parts); };
  const oldSection = "## [1.0.0] - 2026-01-01\n\n### Added\n- the first (SMD-0)\n";
  ok(restWrong(outAfter.replace("- the first (SMD-0)\n", ""), "outside the [1.1.0] section", "the first (SMD-0)"), "a bullet dropped from an older section is refused, naming it (SMD-5341)");
  ok(restWrong(outAfter.replace(oldSection, `${oldSection}\n${oldSection}`), "outside the [1.1.0] section", "should not write", "## [1.0.0] - 2026-01-01"), "an older section doubled is refused, naming its heading (SMD-5341)");
  ok(restWrong(outAfter.replace("- the first (SMD-0)\n", "- the first (SMD-0)\n\n\nA stray paragraph.\n"), "holds 3 line(s) the cut should not write", "A stray paragraph."), "lines past the last the cut writes, a blank one first, are named by the first that is not blank (SMD-5341)");
  ok(restWrong(outAfter.replace("## [Unreleased]\n", "## [Unreleased]\n\n_Nothing yet._\n"), "outside the [1.1.0] section", "_Nothing yet._"), "a line left under ## [Unreleased] is refused, naming it (SMD-5341)");
  ok(restWrong(outAfter.replace("[1.1.0]: https://x/compare/v1.0.0...v1.1.0", "[1.1.0]: https://x/compare/v0.9.0...v1.1.0"), "the link block", "v0.9.0...v1.1.0"), "the new version's compare link on the wrong base is refused, naming it (SMD-5341)");
  ok(restWrong(outAfter.replace("[Unreleased]: https://x/compare/v1.1.0...HEAD", "[Unreleased]: https://x/compare/v1.0.0...HEAD"), "the link block", "v1.1.0...HEAD"), "the [Unreleased] link left at the old tag is refused, naming the line it should be (SMD-5341)");
  ok(says(outputProblems(outFrags, outFiles, "1.1.0", outBefore, outAfter, "https://x/compare/v0.9.0...v1.1.0", "2026-02-02"), "the link block", "v0.9.0...v1.1.0"), "the new compare link is held to the URL the plan computed, not to what the cut rendered (SMD-5341)");
  const links = "[Unreleased]: https://x/compare/v1.1.0...HEAD\n[1.1.0]: https://x/compare/v1.0.0...v1.1.0\n[1.0.0]: https://x/compare/p...v1.0.0\n";
  ok(outAfter.endsWith(links), "the fixture's links are the three the cut writes, in order (SMD-5341)");
  ok(restWrong(outAfter.replace(links, "[Unreleased]: https://x/compare/v1.1.0...HEAD\n[1.0.0]: https://x/compare/p...v1.0.0\n[1.1.0]: https://x/compare/v1.0.0...v1.1.0\n"), "the link block"), "the links out of order are refused (SMD-5341)");
  ok(restWrong(outAfter.replace("[1.1.0]: https://x/compare/v1.0.0...v1.1.0\n", ""), "the link block", "[1.1.0]: https://x/compare/v1.0.0...v1.1.0"), "the new version's link missing is refused, naming it (SMD-5341)");
  const movedUp = outAfter.replace("[1.0.0]: https://x/compare/p...v1.0.0\n", "").replace("### Added\n- the first", "### Added\n[1.0.0]: https://x/compare/p...v1.0.0\n- the first");
  ok(restWrong(movedUp, "outside the [1.1.0] section", "[1.0.0]: https://x/compare/p...v1.0.0") && restWrong(movedUp, "the link block ends after line", "[1.0.0]: https://x/compare/p...v1.0.0"), "a link line moved up into an older section is body, and its link missing from the end (SMD-5341)");
  // The section holds `$tag$`: it goes into a replacement as a function, or `$`` pastes the preamble in (SMD-5294).
  const newSection = /## \[1\.1\.0\][\s\S]*?\n(?=## \[)/.exec(outAfter)![0];
  ok(restWrong(outAfter.replace(newSection, "").replace("[Unreleased]: ", () => `${newSection}[Unreleased]: `), "is not under ## [Unreleased]"), "the new section below an older one is refused (SMD-5341)");
  ok(restWrong(outAfter.replace(newSection, () => newSection + newSection), "outside the [1.1.0] section"), "the new section written twice is refused: the second copy is no older section (SMD-5341)");
  ok(restWrong(outAfter + "\n", "ends in 2 newline(s)", "ended in 1"), "a blank line added after the links is refused, the newlines counted (SMD-5341)");
  // outputProblems' read of the new section stops at a line beginning `[Unreleased]:`; what follows it is body here.
  // After the section's last bullet, where outputProblems' read of the section ended and took the lines after it unread.
  ok(restWrong(outAfter.replace("no longer hides a function (SMD-1).\n", "no longer hides a function (SMD-1).\n[Unreleased]: stale\nA line no fragment wrote.\n- a bullet no fragment wrote\n"), "outside the [1.1.0] section", "[Unreleased]: stale"), "a stray [Unreleased] line in the new section, and the lines after it, are refused (SMD-5341)");
  ok(restWrong(outAfter.replace("### Fixed\n", "### Fixed\n \n"), "a line of white space alone") && restWrong(outAfter.replace("### Fixed\n", "\n### Fixed\n"), "two blank lines together"), "a line of white space, or a second blank line, in the new section is refused (SMD-5341)");
  ok(restWrong(outAfter.replace("\n### Fixed\n", "### Fixed\n"), "### \"Fixed\" has no blank line before it") && restWrong(outAfter.replace("2026-02-02\n\n", "2026-02-02\n"), "### \"Added\" has no blank line before it")
     && restWrong(outAfter.replace("### Fixed\n- A", "### Fixed\n\n- A"), "a blank line before \"- A"), "a blank line missing before a ### heading, or one before a bullet, in the new section is refused (SMD-5341)");
  ok(restWrong(outAfter.replace("(SMD-1).\n\n## [1.0.0]", "(SMD-1).\n## [1.0.0]"), "runs into line", "## [1.0.0] - 2026-01-01"), "the new section running into an older one with no blank line is refused (SMD-5341)");
  const behind = insertChangelogSection(outBefore, outSection, "1.1.0", "https://x/compare/v0.9.0...v1.1.0");
  ok(says(outputProblems(outFrags, outFiles, "1.1.0", outBefore, behind, "https://x/compare/v0.9.0...v1.1.0", "2026-02-02"), "the plan's [1.1.0] link", "https://x/compare/v1.0.0...v1.1.0"), "a plan's compare URL from the wrong release is refused, though the cut wrote what it computed (SMD-5341)");
  const spaced = outBefore.replace("v1.0.0...HEAD\n", "v1.0.0...HEAD \n");
  ok(says(outputProblems(outFrags, outFiles, "1.1.0", spaced, insertChangelogSection(spaced, outSection, "1.1.0", "https://x/compare/v1.0.0...v1.1.0"), "https://x/compare/v1.0.0...v1.1.0", "2026-02-02"), "the [Unreleased] link before the cut", "is not"), "an [Unreleased] link the cut cannot read is refused, the message naming it (SMD-5341)");
  // Link blocks the cut can read: a blank line among the links, and no space after a link's colon, as check 17a takes.
  const oddBefore = outBefore.replace("...HEAD\n[1.0.0]: https", "...HEAD\n\n[1.0.0]:https");
  ok(oddBefore !== outBefore && outputProblems(outFrags, outFiles, "1.1.0", oddBefore, insertChangelogSection(oddBefore, outSection, "1.1.0", "https://x/compare/v1.0.0...v1.1.0"), "https://x/compare/v1.0.0...v1.1.0", "2026-02-02").length === 0, "a link block with a blank line among its links, and a link with no space after its colon, is read as links (SMD-5341)");
  ok(says(outputProblems(outFrags, outFiles, "1.1.0", outBefore.replace(/\[Unreleased\]: .*\n/, ""), outAfter, "https://x/compare/v1.0.0...v1.1.0", "2026-02-02"), "hold no [Unreleased] line"), "a file before the cut with no [Unreleased] link is refused, not read as a match (SMD-5341)");
  ok(restWrong(outAfter.replace("## [1.1.0] - 2026-02-02", "## [1.1.0] - 2026-02-03"), "heading is", "## [1.1.0] - 2026-02-02") && restWrong(outAfter.replace("## [1.1.0] - 2026-02-02", "## [1.1.0] - 2026-02-02 and more"), "heading is"), "the new section's heading on another day, or with more on its line, is refused (SMD-5341)");
  // A first cut: its Unreleased body runs to the links, and the cut writes one blank line before them, however many
  // there were.
  const firstOf = (before: string) => outputProblems(shortFrag, [renderChangeFile(300, fragmentRecord(shortFrag[0].body)!)], "1.1.0", before, insertChangelogSection(before, renderChangelogSection("1.1.0", "2026-02-02", shortFrag), "1.1.0", "https://x/compare/v1.0.0...v1.1.0"), "https://x/compare/v1.0.0...v1.1.0", "2026-02-02");
  ok([shortBefore.replace("_\n\n[", "_\n["), shortBefore.replace("_\n\n[", "_\n\n\n[")].every((b) => b !== shortBefore && firstOf(b).length === 0), "a first cut with no blank line, or two, before the links is read as the cut writes it (SMD-5341)");
  ok(says(outputProblems(shortFrag, [renderChangeFile(300, fragmentRecord(shortFrag[0].body)!)], "1.1.0", shortBefore, shortAfter.replace(").\n\n[Unreleased]", ").\n[Unreleased]"), "https://x/compare/v1.0.0...v1.1.0", "2026-02-02"), "runs into line", "[Unreleased]: https://x/compare/v1.1.0...HEAD"), "a first cut's section running into the links with no blank line is refused (SMD-5341)");
  const trailed = outBefore + "\nSee the archive for older changes.\n";
  ok(says(outputProblems(outFrags, outFiles, "1.1.0", trailed, insertChangelogSection(trailed, outSection, "1.1.0", "https://x/compare/v1.0.0...v1.1.0"), "https://x/compare/v1.0.0...v1.1.0", "2026-02-02"), "is not in the run of links that ends the file"), "an [Unreleased] link before a line of text is refused as unread, not called missing (SMD-5341)");
  // SMD-5342: the advice on the version stamp. v2.3.0's stamp, 168, is frozen; the dry run after it said to add 168.
  const frozenStamp = versionMigrationAdvice(168, 168, "2.3.0", "2.4.0", true) ?? "";
  ok(frozenStamp.includes("168, writes schema_version '2.3.0', and a release froze it — add db/migrations/169_schema_version.sql upserting '2.4.0'") && frozenStamp.includes("move db/README.md's migration count, its map and its sentence naming what each stamp writes") && frozenStamp.includes("the stamp's number in db/version.mjs's \"(NNN today)\" to 169"), "a frozen highest stamp: the advice adds the next migration, never the frozen one, and moves README's count, map and stamp sentence (SMD-5342)");
  ok((versionMigrationAdvice(168, 168, "2.3.0", "2.4.0", false) ?? "").includes("and a release froze it — add db/migrations/169_schema_version.sql"), "a frozen highest stamp is followed whatever git says of main (SMD-5342)");
  const noVersion = versionMigrationAdvice(170, 168, null, "2.4.0", false) ?? "";
  ok(noVersion.includes("170, writes no schema_version — add db/migrations/171_schema_version.sql"), "an unreleased highest migration that writes no version: the advice adds the next one (SMD-5342)");
  // version.mjs's "(NNN today)" names the highest stamp (168 here), not the highest migration: the advice gives only the new number.
  ok(noVersion.includes("\"(NNN today)\" to 171") && !noVersion.includes("(170 today)"), "the advice does not name the highest migration as version.mjs's stamp when it writes no version (SMD-5342)");
  ok((versionMigrationAdvice(168, 168, null, "2.4.0", true) ?? "").includes("168, writes no schema_version — add db/migrations/169_schema_version.sql"), "a frozen highest migration that writes no version: the advice adds the next one (SMD-5342)");
  const ownStamp = versionMigrationAdvice(169, 168, "2.3.1", "2.4.0", false) ?? "";
  ok(ownStamp.includes("169, writes schema_version '2.3.1' and is not on main as last fetched") && ownStamp.includes("fetch main first, and if main has it, add the next migration instead") && ownStamp.includes("change its value to '2.4.0'") && ownStamp.includes("db/README.md's sentence") && !/\badd db\/migrations\/|count/.test(ownStamp), "a stamp main does not have, with the wrong value: the advice changes it in place, adds no file and moves no count (SMD-5342)");
  // A brain that runs main may have applied any file on it, and migrate.ts refuses an applied file that changed,
  // so a stamp on main is followed, never changed.
  const applied = versionMigrationAdvice(169, 168, "2.3.0", "2.4.0", true) ?? "";
  ok(applied.includes("169, writes schema_version '2.3.0' and is on main, where a brain may have applied it — add db/migrations/170_schema_version.sql"), "a stamp on main, unreleased: the advice adds the next one (SMD-5342)");
  const unknown = versionMigrationAdvice(169, 168, "2.3.1", "2.4.0", null) ?? "";
  ok(unknown.includes("add db/migrations/170_schema_version.sql") && unknown.includes("git cannot say whether it is on main (if it is this cut's own stamp, not yet on main: change its value to '2.4.0', its comment and db/README.md's sentence naming what each stamp writes, and run gen-version.ts, in place of what follows)"), "where git cannot say, an unreleased stamp is followed, and the advice says when to change it instead (SMD-5342)");
  ok(versionMigrationAdvice(169, 168, "2.4.0", "2.4.0", false) === null, "a highest stamp that already writes the version: no advice (SMD-5342)");
  ok([frozenStamp, ownStamp, applied, unknown].every((a) => a.includes("bun scripts/gen-version.ts") && !/FORK_VERSION|check-fork|suites/.test(a)), "the advice names gen-version.ts, and neither the names before SMD-3765 nor the suites' counts (SMD-5342)");
  // `isRepoUrl` is how `onMain` finds the project's remote.
  const repo = "https://github.com/MHarris-SgyMd/OB1";
  ok(["https://github.com/MHarris-SgyMd/OB1.git", "https://github.com/MHarris-SgyMd/OB1/", "git@github.com:MHarris-SgyMd/OB1.git", "ssh://git@github.com/MHarris-SgyMd/OB1.git", "https://GitHub.com/MHarris-SgyMd/OB1"].every((u) => isRepoUrl(u, repo)), "the project's remote is known by its URL, https or ssh, with or without .git (SMD-5342)");
  ok(!["https://github.com/NateBJones-Projects/OB1.git", "https://github.com/MHarris-SgyMd/OB1-copy", "/Users/x/OB1", "https://github.com/MHarris-SgyMd/ob1x"].some((u) => isRepoUrl(u, repo)), "another repository's remote, a local path or a longer name is not the project's (SMD-5342)");
  // SMD-4630: the cut's order, run without git. The comparator's own cases are check 15's.
  const named = (...names: string[]) => classifyChanges(names.map((name) => ({ name, text: "---\n" }))).fragments;
  const arrived: Record<string, number | null> = { "smd-9.md": 300, "smd-9-pr-3.md": 200, "smd-9-pr-2.md": 200, "smd-7.md": 200, "smd-8.md": null, "smd-9-pr-10.md": 200, "smd-5.md": 100, "smd-6-pr-1.md": 200, "smd-6.md": 200 };
  const sha = (c: string) => c.repeat(40); // a commit's full sha, from one hex digit
  const atCommit = (name: string) => { const t = arrived[name]; return t === null ? null : { commit: sha(String(t / 100)), at: t }; }; // one merge per time: 100 is commit 111…, 200 is 222…
  const noMerge = () => [];
  const order = orderedFragments(named(...Object.keys(arrived)).reverse(), atCommit, noMerge);
  ok(order.ordered.map((f) => f.name).join() === "smd-5.md,smd-6.md,smd-6-pr-1.md,smd-7.md,smd-9-pr-2.md,smd-9-pr-3.md,smd-9-pr-10.md,smd-9.md,smd-8.md", "the cut's order: by arrival first, a ticket's own file after its pieces when it arrived after them; one merge's by ticket, a ticket's own file, then its pieces as numbers; a fragment git does not track last");
  // SMD-4644: the records that share an arrival are named for the dry run, those git does not track left out.
  ok(order.ties.length === 1 && order.ties[0].startsWith("smd-6.md, smd-6-pr-1.md, smd-7.md, smd-9-pr-2.md, smd-9-pr-3.md, smd-9-pr-10.md: landed 1970-01-01T00:03:20Z, in one commit (2222222)") && !order.mainUnread, "records one merge brought are named as a tie, in the cut's order, with the commit (SMD-4644)");
  // The reviewer's J: two merges in one committer second fall to ticket order, and the dry run says their order is not read.
  const oneSecond = orderedFragments(named("smd-900.md", "smd-800.md"), (name) => ({ commit: sha(name === "smd-900.md" ? "a" : "b"), at: 500 }), noMerge);
  ok(oneSecond.ties.length === 1 && oneSecond.ties[0].includes("smd-800.md, smd-900.md: landed") && oneSecond.ties[0].includes("in 2 commits in one second (bbbbbbb, aaaaaaa)") && oneSecond.ties[0].includes("check their order"), "two merges in one committer second are named as a tie whose order is not read (SMD-4644)");
  ok(orderedFragments(named("smd-900.md", "smd-800.md"), (name) => ({ commit: sha(name === "smd-900.md" ? "a" : "b"), at: name === "smd-900.md" ? 400 : 500 }), noMerge).ties.length === 0, "records that arrived apart are no tie (SMD-4644)");
  // The reviewer's K: record 900 merged to main before record 800's, and the cut's branch merged main in at commit ccc…;
  // both arrive at that merge, at one time, and ticket order would number 800 first. The plan refuses it.
  const viaMain = () => ({ commit: sha("c"), at: 600 });
  let refusal = "";
  try { orderedFragments(named("smd-900.md", "smd-800.md"), viaMain, () => [sha("c")]); } catch (e) { refusal = (e as Error).message; }
  ok(refusal.includes("this branch merged main in since the last release (ccccccc, which brought smd-800.md, smd-900.md)") && refusal.includes("Rebuild the cut on the new main instead of merging it") && refusal.includes("then --write"), "a branch that merged main in is refused, naming the merge and the records it brought, and saying to rebuild the cut on the new main (SMD-4644)");
  let noRecord = "";
  try { orderedFragments(named("smd-800.md"), () => ({ commit: sha("d"), at: 700 }), () => [sha("e")]); } catch (e) { noRecord = (e as Error).message; }
  ok(noRecord.includes("(eeeeeee, which brought no record)") && noRecord.includes("Rebuild the cut on the new main"), "a merge of main on the branch's first-parent line that brought no record is refused too (SMD-4644)");
  ok(orderedFragments(named("smd-800.md"), () => ({ commit: sha("d"), at: 700 }), () => null).mainUnread, "git with no main to read a merge of it by: the plan says so, and --write refuses (SMD-4644)");
  // SMD-4655: a cut that stopped part-way, read from changes/ and the release list. A cut of two fragments on a release
  // that numbered 18 and 19, replayed one write() step at a time in write()'s order, and stopped after each.
  const cutFrag = (t: number, title: string) => ({ name: `smd-${t}.md`, text: `---\ntype: fixed\nbump: patch\ntickets: [SMD-${t}]\n---\n## Changelog\nA change (SMD-${t}).\n\n## Record\n${title} (SMD-${t})\n\nIts body.\n` });
  const cutFrags = [cutFrag(7, "A seventh title"), cutFrag(8, "An eighth title")];
  const released = [renderChangeFile(18, "A released title (SMD-1)\n\nBody."), renderChangeFile(19, "Another released title (SMD-2)\n\nBody.")].map((f) => ({ name: f.name, text: f.text }));
  const cutFiles = cutFrags.map((f, i) => renderChangeFile(20 + i, fragmentRecord(parseFragment(f.text)!.body)!)); // each has front matter and a record
  const r1 = { version: "1.0.0", server: "aaaa111", changes: [18, 19] as [number, number] };
  const r2 = { version: "1.0.1", server: "bbbb222", changes: [20, 21] as [number, number] }; // the stopped cut's entry, planned at HEAD bbbb222
  // write()'s steps: each numbered file, changes/README.md, CHANGELOG.md, releases.json, version.ts, each fragment removed.
  // The index, CHANGELOG.md and version.ts are not what the reading takes, so the state after each is the one before it.
  const steps = ["020's file", "021's file", "the index", "CHANGELOG.md", "releases.json", "version.ts", "smd-7.md removed", "smd-8.md removed"];
  const stopAfter = (k: number, retitle = false) => {
    const files = cutFiles.slice(0, Math.min(k, 2)).map((f) => ({ name: f.name, text: retitle ? f.text.replace(/^# (\d+)\. /, "# $1. Retitled: ") : f.text }));
    return { entries: [...released, ...files, ...cutFrags.slice(Math.max(0, k - 6))], releases: k >= 5 ? [r1, r2] : [r1] };
  };
  // What git tracks: before the stop, the released files and the fragments; once it is committed, every file it wrote too.
  const before = new Set([...released, ...cutFrags].map((f) => f.name));
  const uncommitted = { tracked: before, head: "bbbb222" }; // the stop in the working tree, HEAD the commit the cut was planned at
  const committed = { tracked: new Set([...before, ...cutFiles.map((f) => f.name)]), head: "cccc333" }; // the stop committed, HEAD past it
  ok(stoppedCut(stopAfter(0).entries, stopAfter(0).releases, committed) === null && stoppedCut(stopAfter(8).entries, stopAfter(8).releases, uncommitted) === null, "no stopped cut before write() starts, nor once it has removed the last fragment (SMD-4655)");
  for (let k = 1; k < steps.length; k++) {
    const { entries, releases } = stopAfter(k);
    const now = stoppedCut(entries, releases, uncommitted) ?? "";
    const then = stoppedCut(entries, releases, committed) ?? "";
    if (k <= 4) {
      ok(now.includes("numbered past 19") && now.includes("before releases.json") && now.includes("the stop is not committed") && now.includes("`git restore changes/README.md CHANGELOG.md`"), `a cut stopped after ${steps[k - 1]}, not committed: refused, undone with git restore (SMD-4655)`);
      ok(then.includes("numbered past 19") && then.includes("before releases.json") && then.includes("the stop is committed") && then.includes("--source=<that commit>"), `a cut stopped after ${steps[k - 1]}, committed: refused, undone from the commit before the cut (SMD-4655)`);
      ok(now.includes(k === 1 ? "/020-a-seventh-title.md is numbered" : "/020-a-seventh-title.md to 021-an-eighth-title.md (2 files)"), `a cut stopped after ${steps[k - 1]}: the files it wrote are named (SMD-4655)`);
      // Whether the stop is committed is read from its files, not the tree's cleanliness; git unable to say, or one
      // file tracked and another not, gives both remedies.
      const both = (m: string) => m.includes("if the stop is not committed, delete") && m.includes("if it is committed, delete") && m.includes("--source=<that commit>");
      ok(both(stoppedCut(entries, releases, { tracked: null, head: null }) ?? "") && (k === 1 || both(stoppedCut(entries, releases, { tracked: new Set([...before, cutFiles[0].name]), head: "cccc333" }) ?? "")), `a cut stopped after ${steps[k - 1]}, git unable to say whether its files are committed, or only some committed: both remedies (SMD-4655)`);
      // SMD-4630's reviewer: a real --write stopped after its numbered files, each file's title edited, committed.
      const r = stopAfter(k, true);
      ok([stoppedCut(r.entries, r.releases, uncommitted) ?? "", stoppedCut(r.entries, r.releases, committed) ?? ""].every((m) => m.includes("numbered past 19") && m.includes("no fragment in changes/ has") && m.includes("titles were edited since") && m.includes("numbered by hand")), `a cut stopped after ${steps[k - 1]}, its files retitled since: refused by their number, committed or not (SMD-4655)`);
    } else {
      const left = k === 7 ? "delete smd-8.md," : "delete smd-7.md, smd-8.md,";
      ok(now.includes("already numbered") && now.includes("recorded at HEAD (bbbb222)") && now.includes("finish it") && now.includes(left) && now.includes("gen-version.ts"), `a cut stopped after ${steps[k - 1]}, not committed: refused, finished by removing its fragments (SMD-4655)`);
      ok(then.includes("already numbered") && then.includes("(release 1.0.1)") && then.includes("stopped after writing releases.json") && then.includes(left) && then.includes("gen-version.ts") && !then.includes("HEAD"), `a cut stopped after ${steps[k - 1]}, committed: refused, finished by removing its fragments (SMD-4655)`);
      const r = stopAfter(k, true);
      ok((stoppedCut(r.entries, r.releases, uncommitted) ?? "").includes("undo it: delete the numbered files 020 to 021"), `a cut stopped after ${steps[k - 1]}, not committed, its files retitled since: refused by HEAD and undone (SMD-4655)`);
      // One file retitled, the other not: finishing would delete only the matched fragment and leave the other for the
      // next cut to number again, so at HEAD the cut is undone (a stop after smd-7.md's removal leaves smd-8.md alone).
      if (k < 7) {
        const part = { entries: [...released, cutFiles[0], { name: cutFiles[1].name, text: cutFiles[1].text.replace("# 21. ", "# 21. Retitled: ") }, ...cutFrags], releases: [r1, r2] };
        const partNow = stoppedCut(part.entries, part.releases, uncommitted) ?? "";
        ok(partNow.includes("undo it: delete the numbered files 020 to 021") && partNow.includes("(smd-8.md matches none)") && !partNow.includes("finish it"), `a cut stopped after ${steps[k - 1]}, not committed, one file retitled since: undone, not finished with a fragment left (SMD-4655)`);
      }
    }
  }
  const handNumbered = [...released, { name: "020-by-hand.md", text: "# 20. By hand (SMD-9)\n" }, cutFrags[0]];
  const byHand = stoppedCut(handNumbered, [r1], committed) ?? "";
  ok(byHand.includes("/020-by-hand.md is numbered past 19") && byHand.includes("numbered by hand: make it a fragment again"), "a file numbered by hand past the last recorded change is refused, with that remedy beside the stopped cut's (SMD-4655)");
  ok((stoppedCut(stopAfter(2).entries, [{ version: "1.0.0", server: "aaaa111" }], committed) ?? "").includes("records no change-file range"), "a last release entry with no `changes` is refused, not read as no stopped cut (SMD-4655)");
  const cameBack = stoppedCut([...released, { name: "smd-2.md", text: "---\ntype: fixed\nbump: patch\ntickets: [SMD-2]\n---\n## Changelog\nx (SMD-2).\n\n## Record\nAnother released title (SMD-2)\n" }], [r1], committed) ?? "";
  ok(cameBack.includes("smd-2.md as 019-another-released-title.md (release 1.0.0)") && cameBack.includes("came back by a merge"), "a released record's fragment come back by a merge is refused, the release that numbered it named (SMD-4655)");
  ok(stoppedCut([...released, ...cutFrags], [], committed) === null && stoppedCut([...released, ...cutFrags], [r1], { tracked: null, head: null }) === null, "no release yet, or git unable to say, and no sign: no stopped cut (SMD-4655)");
  // SMD-4132: the settings and flags a cut's section names. v2.0.0's entries, cut short, as they stood before OB1 PRs
  // 686 and 689 and as the cut merged them; the settings file's removal note; an earlier release naming `--quiet`.
  const entryOf = (name: string, entry: string) => ({ name, body: `## Changelog\n${entry}\n\n## Record\nA title (SMD-1)\n` });
  const clock = entryOf("smd-2679.md", "The sleep scheduler now runs each sleep under a budget (SMD-2679, its second PR). A sleep runs at most 60 minutes (`--budget`, `OB1_SLEEP_BUDGET`; 0 for no clock). Each pass's connections open with `statement_timeout` 300 s (`--statement-timeout`, and their `OB1_SLEEP_*` settings).");
  const clockMerged = entryOf("smd-2679.md", "The sleep scheduler's passes now run under session limits (SMD-2679, its second PR). The same PR gave each sleep a 60-minute clock (`--budget`, `OB1_SLEEP_BUDGET`); the work periods replaced it before any release shipped it, so no release ran a sleep to a clock.");
  const periods = entryOf("smd-3379.md", "A period begins once no live write has landed for `OB1_SLEEP_CAPTURE` seconds (`--capture`, 20). **Upgrading:** `OB1_SLEEP_QUIET` and `OB1_SLEEP_BUDGET` (`--quiet`, `--budget`) are removed: the CLI refuses either with 2, naming what replaced it, so delete them from `deploy/.env`.");
  const periodsMerged = entryOf("smd-3379.md", "A period begins once no live write has landed for `OB1_SLEEP_CAPTURE` seconds (`--capture`, 20). **Upgrading:** `OB1_SLEEP_QUIET` (`--quiet`) is removed: the CLI refuses it with 2, naming what replaced it, so delete it from `deploy/.env`. `--budget` and `OB1_SLEEP_BUDGET`, a per-sleep clock that main carried between releases and no release shipped, go the same way: the flag is refused, the setting read by nothing.");
  const testOptions = entryOf("smd-3196.md", "test-live's [38b] runs through two test-only options, `quietMs` and `pollMs`, in place of `--quiet` and `--poll`'s whole seconds (SMD-3196).");
  const envNote = "# It takes OB1_WORKER_KEY above, as the workers do.\n# OB1_SLEEP_QUIET and OB1_SLEEP_BUDGET were removed in v2.0.0: a value left\n# here is ignored.\n#\n# OB1_SLEEP_CAPTURE=20\n";
  const earlier = releasedSections("# Changelog\n\nRead `--fixture`.\n\n## [Unreleased]\n\n## [1.9.0] - 2026-10-01\n\n### Added\n- The sleep scheduler waits `OB1_SLEEP_QUIET` seconds (`--quiet`) (SMD-2678).\n");
  ok(earlier.startsWith("## [1.9.0]") && !earlier.includes("--fixture"), "the released sections leave out CHANGELOG.md's preamble and ## [Unreleased] (SMD-4132)");
  const nameOf = (list: ReleaseName[], name: string) => list.find((n) => n.name === name);
  const before686 = releaseNames([clock, periods, testOptions], envNote, earlier);
  ok(before686.filter((n) => n.flagged).map((n) => n.name).join() === "OB1_SLEEP_BUDGET,--budget", "before OB1 PRs 686 and 689, the clock's setting and flag are flagged, and nothing else (SMD-4132)");
  const budget = nameOf(before686, "OB1_SLEEP_BUDGET");
  ok(budget?.env === "removed" && !budget.earlier && budget.names.join() === "smd-2679.md" && budget.removes.join() === "smd-3379.md", "OB1_SLEEP_BUDGET: removed in the settings file, new in the release, added by SMD-2679, removed by SMD-3379 (SMD-4132)");
  const rendered = renderReleaseNames("2.0.0", before686);
  ok(rendered.some((l) => /^ {2}! OB1_SLEEP_BUDGET +removed +new +named by smd-2679\.md; removed by smd-3379\.md$/.test(l)) && rendered.includes("  OB1_SLEEP_BUDGET: added by smd-2679.md; removed by smd-3379.md"), "the dry run's list marks the flagged name and says who added and who removed it (SMD-4132)");
  const quiet = nameOf(before686, "OB1_SLEEP_QUIET");
  ok(quiet?.env === "removed" && quiet.earlier && quiet.removes.join() === "smd-3379.md" && !quiet.flagged, "a name an earlier release shipped and this one removes: listed, not flagged (SMD-4132)");
  const quietFlag = nameOf(before686, "--quiet");
  ok(quietFlag?.earlier === true && quietFlag.names.join() === "smd-3196.md" && quietFlag.removes.join() === "smd-3379.md" && !quietFlag.flagged, "a name an earlier release shipped, named by one fragment and removed by another, is not flagged: no fragment added it (SMD-4132)");
  ok(nameOf(before686, "OB1_SLEEP_CAPTURE")?.env === "live" && nameOf(before686, "--statement-timeout")?.env === "absent" && !nameOf(before686, "OB1_SLEEP") && !before686.some((n) => n.name.endsWith("_") || n.name.includes("*")) && !nameOf(before686, "OB1_WORKER_KEY"), "a commented assignment is live, a name the file lacks absent, a starred family no name, and a name only the file holds not listed (SMD-4132)");
  const merged = releaseNames([clockMerged, periodsMerged, testOptions], envNote, earlier);
  ok(merged.every((n) => !n.flagged) && renderReleaseNames("2.0.0", merged).at(-1)!.startsWith("Flagged: none") && nameOf(merged, "OB1_SLEEP_BUDGET")?.names.join() === "smd-2679.md,smd-3379.md", "the 2.0.0 cut as merged flags nothing (SMD-4132)"); // renderReleaseNames returns at least its heading
  // Clauses: a removal's verb reaches the names in its own clause, not those after a `:` that name their own.
  const retired = releaseNames([entryOf("smd-3325.md", "`migrate.ts --baseline` and `--force`, its override, are retired: each is refused by name, and a schema with no ledger is brought under the migrator by `--reapply`: every file idempotent (SMD-3325).")], null, "");
  ok(nameOf(retired, "--baseline")?.removes.length === 1 && nameOf(retired, "--force")?.removes.length === 1 && nameOf(retired, "--reapply")?.removes.length === 0 && nameOf(retired, "--reapply")?.names.length === 1, "a clause after a colon that names its own flag is not read as retired with the clause before it (SMD-4132)");
  const labelled = releaseNames([entryOf("smd-7.md", "Removed: `--foo`. `OB1_BAR`: removed in 2.0. `OB1_BAZ` stays.")], envNote, "");
  ok(nameOf(labelled, "--foo")?.removes.length === 1 && nameOf(labelled, "OB1_BAR")?.removes.length === 1 && nameOf(labelled, "OB1_BAZ")?.names.length === 1 && nameOf(labelled, "OB1_BAZ")?.removes.length === 0, "a nameless piece before or after a colon joins the clause beside it, so a label's verb reaches its names (SMD-4132)");
  const selfReplaced = releaseNames([entryOf("smd-8.md", "`OB1_NEW` replaces `OB1_OLD`. `OB1_OLD` is removed.")], null, "");
  ok(selfReplaced.every((n) => !n.flagged) && selfReplaced.every((n) => n.env === "absent"), "a fragment that names and removes a name itself is not flagged; with no settings file every name is absent (SMD-4132)");
  ok(settingsFileStatus("# OB1_X was removed in v9.\nOB1_X=\n").get("OB1_X") === "live" && settingsFileStatus("# OB1_X was removed in v9.\n").get("OB1_X") === "removed", "a name the settings file sets is live though a note names it removed; one only the note names is removed (SMD-4132)");
  ok(renderReleaseNames("1.0.0", []).join() === "The [1.0.0] section names no setting (OB1_*) and no flag (--flag).", "a section that names no setting or flag says so (SMD-4132)");
  if (bad === 0) console.log("assemble-release.ts self-check PASS");
  return bad === 0 ? 0 : 1;
}

// ── Entry ────────────────────────────────────────────────────────────────────
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--self-check")) process.exit(selfCheck());
  try {
    const plan = buildPlan();
    if (args.includes("--write")) {
      // A cut is committed whole. A tree with changes already in it — a
      // half-applied earlier cut, an uncommitted fragment, anything — is refused,
      // so the recovery from a failed --write is always "revert and run again".
      const dirty = gitStatus();
      if (dirty === null) throw new Error("--write needs the repository: the fragments' order and the tree's state are read from it, and a copied tree has neither");
      if (dirty) throw new Error(`the working tree is not clean:\n${dirty}\n--write cuts a release from a committed tree — commit or revert first`);
      const uncommitted = plan.fragments.filter((f) => !f.landed).map((f) => f.name);
      if (uncommitted.length) throw new Error(`${uncommitted.join(", ")}: not committed, so the order it landed in is unknown — commit it first`);
      if (plan.mainUnread) throw new Error(`${MAIN_UNREAD}, and run again`);
      if (plan.before.length) throw new Error(`the tree does not yet say the version this cut records:\n  - ${plan.before.join("\n  - ")}\n(one commit, before --write; the dry run prints the same)`);
      write(plan);
    } else printPlan(plan);
  } catch (e) {
    // Nothing to release, a fragment this step cannot number, an index file it
    // cannot write into: a sentence, not a stack trace, and a non-zero exit so a release
    // job stops here (SMD-1805).
    console.error(`assemble-release: ${(e as Error).message}`); // buildPlan and write throw Errors
    process.exit(1);
  }
}
