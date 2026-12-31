/**
 * version.mjs — Daemonic Brain's version, and the release ranges that freeze
 * migrations.
 *
 * SMD-1804. Daemonic Brain ships continuously from `main`, so until this file
 * nothing named what shipped: a brain's identity was "the highest migration its
 * ledger records" plus whichever server happened to be checked out. The
 * scheme is
 *
 *   MAJOR.MINOR.PATCH
 *
 * plain SemVer from 2.0.0 (SMD-3317). The releases before it (1.0.0 to 1.9.0)
 * carried the upstream pin as build metadata, `MAJOR.MINOR.PATCH+upstream.<sha>`;
 * the pin is frozen now (SMD-1256), and a release records it as data instead —
 * releases.json's `upstream` key, UPSTREAM_PIN below — so the version no longer
 * spells it. semverCompare ignores build metadata, so the two forms order as
 * their cores do: a brain stamped `1.9.0+upstream.9543c29` is behind a `2.0.0`
 * server. The rules that pick the bump live in MAINTAINING.md's "Versioning"
 * section and are checked, not remembered (check-consistency).
 *
 * This module is node-only on purpose. It reads the filesystem and hashes files,
 * and it is imported by migrate.ts, preflight's modules and check-consistency.ts.
 * The sha rule lives here rather than in config.mjs, which the server imports
 * through server-portable/embed.ts (a top-level `node:crypto` import there
 * broke the Cloudflare Workers build, retired in SMD-3152).
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** The upstream commit Daemonic Brain grew out of — FORK.md's pin, `upstream-pin-9543c29`, frozen (SMD-1256). Each release records it as data (releases.json's `upstream`); from 2.0.0 the version does not carry it (SMD-3317). */
export const UPSTREAM_PIN = "9543c29";

/** Daemonic Brain's repository, for compare links and release downloads — one definition for the assembler and the release job (SMD-1860). */
export const REPO_URL = "https://github.com/MHarris-SgyMd/OB1";

/**
 * The current version — the last release cut (releases.json's last entry),
 * bumped by a cut's first commit together with the migration that writes it
 * (MAINTAINING.md, "Cutting a release"). `1.0.0` was the first release (migrations
 * 001..048); `1.1.0` is the second (049..051, a minor: two additive migrations);
 * `1.2.0` the third (052..057, a minor: five additive migrations);
 * `1.3.0` the fourth (058..062, a minor: four additive migrations);
 * `1.4.0` the fifth (063..072, a minor: nine additive migrations);
 * `1.5.0` the sixth (073..076, a minor: three additive migrations);
 * `1.6.0` the seventh (077..081, a minor: four additive migrations);
 * `1.7.0` the eighth (082..083, a minor: one additive migration);
 * `1.8.0` the ninth (084..089, a minor: five additive migrations);
 * `1.9.0` the tenth (090..103, a minor: thirteen additive migrations);
 * `2.0.0` the eleventh (104..121, a major: seventeen additive migrations, and
 * the cutover with the root URL's window closed);
 * `2.1.0` the twelfth (122..146, a minor: twenty-four additive migrations);
 * `2.2.0` the thirteenth (147..147, a minor: no migration but its stamp);
 * `2.3.0` the fourteenth (148..168, a minor: twenty additive migrations);
 * `2.4.0` the fifteenth (169..178, a minor: nine additive migrations);
 * `2.5.0` the sixteenth (179..186, a minor: seven additive migrations);
 * before any, 044 wrote the pre-first-release baseline `0.0.0`.
 * The 1.x releases carry `+upstream.9543c29`; from 2.0.0 the cut writes the
 * plain version here (SMD-3317), so this is the last cut's string as it was
 * written, not one built from UPSTREAM_PIN.
 * The highest migration that upserts ob1_config.schema_version writes this
 * exact string (186 today); check-consistency's 17d holds the two equal, and
 * scripts/assemble-release.ts refuses --write until both say the version.
 */
export const BRAIN_VERSION = "2.5.0";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASES_PATH = join(ROOT, "releases.json");
const MIGRATIONS_DIR = join(ROOT, "db", "migrations");

/**
 * The highest `NNN_*.sql` number in a migrations directory — the tree's last
 * migration — or null when the directory is absent or holds none (the server
 * image carries no db/migrations/). One rule for scripts/gen-version.ts, which
 * writes it into server-portable/version.ts, and preflight's `version module`
 * row, which holds that file to it (SMD-2041).
 */
export function latestMigration(dir = MIGRATIONS_DIR) {
  if (!existsSync(dir)) return null;
  const nums = readdirSync(dir).filter((n) => /^\d{3}_.*\.sql$/.test(n)).map((n) => Number(n.slice(0, 3)));
  return nums.length ? Math.max(...nums) : null;
}

/**
 * Hash a migration TEMPLATE (not the substituted SQL) — first 12 hex of sha256,
 * the identity migrate.ts records in schema_migrations and refuses to see change.
 * One definition, shared: the frozen-range check recomputes it to catch an edit
 * to a migration inside a released range, and it must match what the ledger holds.
 */
export function migrationSha(template) {
  return createHash("sha256").update(template).digest("hex").slice(0, 12);
}

/**
 * The committed release manifest — the machine-readable version↔range map the
 * release step appends to. `git tag`/`gh release` name a release for people; this
 * is what CI reads with no network. Absent or empty means no release cut yet.
 *
 * Each entry: { version, range: [lo, hi], server: <sha>, upstream, date,
 * frozenShas: { "NNN": "<sha12>" } } — the shas letting checkFrozenMigrations
 * catch an edit to an in-range migration.
 */
export function readReleases(path = RELEASES_PATH) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return [];
    throw e;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`${path}: expected a JSON array of releases`);
  return parsed;
}

const CORE_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** Split a version into its semver parts, discarding build metadata (`+…`). */
function parseVersion(v) {
  const noBuild = String(v).split("+", 1)[0];
  const [core, ...pre] = noBuild.split("-");
  const m = CORE_RE.exec(core);
  if (!m) throw new Error(`not a semantic version: ${v}`);
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: pre.join("-") };
}

/**
 * Compare two versions by SemVer 2.0.0 precedence, ignoring build metadata.
 * Returns <0, 0 or >0. A pre-release (`1.0.0-rc.1`) precedes its release
 * (`1.0.0`); pre-release identifiers compare field by field, numeric before
 * alphanumeric. Enough for Daemonic Brain's own numbers, and self-checked
 * below.
 */
export function semverCompare(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (x.major !== y.major) return x.major - y.major;
  if (x.minor !== y.minor) return x.minor - y.minor;
  if (x.patch !== y.patch) return x.patch - y.patch;
  if (x.pre === y.pre) return 0;
  if (x.pre === "") return 1; // no pre-release outranks a pre-release
  if (y.pre === "") return -1;
  const xs = x.pre.split(".");
  const ys = y.pre.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    if (i === xs.length) return -1; // shorter prefix has lower precedence
    if (i === ys.length) return 1;
    const xi = xs[i];
    const yi = ys[i];
    const xn = /^\d+$/.test(xi);
    const yn = /^\d+$/.test(yi);
    if (xn && yn) {
      const d = +xi - +yi;
      if (d !== 0) return d;
    } else if (xn !== yn) {
      return xn ? -1 : 1; // numeric identifiers rank below alphanumeric
    } else if (xi !== yi) {
      return xi < yi ? -1 : 1;
    }
  }
  return 0;
}

/**
 * The version of the release whose migration range covers this migration number,
 * or null when the number is past the last released range (i.e. Unreleased).
 * migrate.ts --dry-run names it per pending migration; preflight uses the last
 * range's upper bound to warn when a brain has run past its version.
 */
export function versionForMigration(n, releases = readReleases()) {
  const num = Number(n);
  for (const r of releases) {
    if (!r.range) continue; // a docs/server-only release closed no migration range
    const [lo, hi] = r.range;
    if (num >= lo && num <= hi) return r.version;
  }
  return null;
}

/** The last released range's upper bound, or 0 when nothing is released. */
export function highestReleasedMigration(releases = readReleases()) {
  let hi = 0;
  for (const r of releases) if (r.range && r.range[1] > hi) hi = r.range[1];
  return hi;
}

/**
 * The schema_version literal a migration template upserts into ob1_config, or
 * null when it writes none — the two INSERT shapes 044 and a cut's set-version
 * migration use. One definition (SMD-1860): check-consistency's 17d holds
 * the highest writer equal to BRAIN_VERSION, and assemble-release.ts refuses a
 * cut whose highest migration does not write the version it is cutting.
 */
export function schemaVersionValue(template) {
  const m = /'schema_version'\s*\)\s*VALUES?[\s\S]*?\(\s*'schema_version'\s*,\s*'([^']+)'/.exec(template)
    || /\(\s*'schema_version'\s*,\s*'([^']+)'\s*\)/.exec(template);
  return m ? m[1] : null;
}

function selfCheck() {
  const eq = (got, want, label) => {
    const g = JSON.stringify(got);
    const w = JSON.stringify(want);
    if (g !== w) {
      console.error(`FAIL ${label}: got ${g}, want ${w}`);
      return 1;
    }
    return 0;
  };
  const sign = (n) => (n < 0 ? -1 : n > 0 ? 1 : 0);
  let bad = 0;
  bad += eq(sign(semverCompare("1.0.0", "1.0.0")), 0, "1.0.0 == 1.0.0");
  bad += eq(sign(semverCompare("1.2.0", "1.10.0")), -1, "minor is numeric, not lexical");
  bad += eq(sign(semverCompare("2.0.0", "1.9.9")), 1, "major dominates");
  bad += eq(sign(semverCompare("1.0.0+upstream.9543c29", "1.0.0+upstream.deadbee")), 0, "build metadata ignored");
  bad += eq(sign(semverCompare("1.0.0-rc.1", "1.0.0")), -1, "pre-release precedes release");
  bad += eq(sign(semverCompare("1.0.0-rc.2", "1.0.0-rc.10")), -1, "numeric pre-release fields");
  bad += eq(sign(semverCompare("2.5.0", BRAIN_VERSION)), 0, "BRAIN_VERSION core is 2.5.0 (the sixteenth release)");
  bad += eq(BRAIN_VERSION, "2.5.0", "BRAIN_VERSION is plain from 2.0.0, no +upstream suffix (SMD-3317)");
  // SMD-3317: from 2.0.0 the version is plain; a brain stamped in the old form orders by its core.
  bad += eq(sign(semverCompare("1.9.0+upstream.9543c29", "2.0.0")), -1, "a 1.x stamp with the pin is behind a plain 2.0.0");
  bad += eq(sign(semverCompare("2.0.0", "2.0.0+upstream.9543c29")), 0, "a plain version and the same core with the pin are equal");
  bad += eq(schemaVersionValue("INSERT INTO ob1_config (key, value) VALUES\n  ('schema_version', '2.0.0')\nON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;"), "2.0.0", "a plain schema_version is read");
  const rel = [{ version: "1.0.0", range: [1, 44] }];
  bad += eq(versionForMigration(44, rel), "1.0.0", "44 is in 1.0.0's range");
  bad += eq(versionForMigration(45, rel), null, "45 is unreleased");
  bad += eq(versionForMigration(20, []), null, "nothing released → null");
  bad += eq(highestReleasedMigration(rel), 44, "highest released is 44");
  const withDocsOnly = [{ version: "1.0.0", range: [1, 44] }, { version: "1.0.1", range: null }];
  bad += eq(versionForMigration(44, withDocsOnly), "1.0.0", "a docs-only release (range null) is skipped, not crashed");
  bad += eq(highestReleasedMigration(withDocsOnly), 44, "a docs-only release does not lower the high-water mark");
  bad += eq(migrationSha("SELECT 1;\n"), migrationSha("SELECT 1;\n"), "sha is deterministic");
  bad += eq(schemaVersionValue("INSERT INTO ob1_config (key, value) VALUES\n  ('schema_version', '1.2.3+upstream.abc')\nON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;"), "1.2.3+upstream.abc", "the schema_version an INSERT writes is read");
  bad += eq(schemaVersionValue("INSERT INTO ob1_config (key, value) VALUES ('embedding_dim', '1024');"), null, "a migration writing no schema_version reads as none");
  if (migrationSha("a").length !== 12) {
    console.error("FAIL sha length is not 12");
    bad++;
  }
  if (bad === 0) console.log("version.mjs self-check PASS");
  return bad === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(selfCheck());
