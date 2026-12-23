/**
 * version.d.mts — types for version.mjs.
 *
 * version.mjs is plain JavaScript for the same reason config.mjs is: it is
 * imported by migrate.ts, preflight's modules and check-consistency.ts with
 * no build step between them. A TypeScript consumer would see `any`, which
 * `tsc --noEmit` rejects under `noImplicitAny`; this file is the missing half.
 * CI's typecheck reads this file, not version.mjs, so a name declared here and
 * missing there passes it — a static import of the name then fails when its
 * module loads, a dynamic one only when the value is used — and a declared type
 * is never checked against the code. check-consistency's check 68 compares the
 * names this file declares with those version.mjs exports (SMD-5303); the
 * types it does not read.
 */

/** One committed release: a version, the migration range it closed, and its shas. */
export interface Release {
  version: string;
  range: [number, number] | null;
  server: string;
  upstream: string;
  date: string;
  tickets?: string[];
  /** The change numbers this cut assigned, first and last (SMD-1860); the release job attaches those files. */
  changes?: [number, number];
  /** Absent for a docs/server-only cut that closed no migration range. */
  frozenShas?: Record<string, string>;
}

/** The upstream commit Daemonic Brain grew out of — FORK.md's pin, frozen; a release records it as data (releases.json's `upstream`). */
export const UPSTREAM_PIN: string;

/** Daemonic Brain's repository URL, for compare links and release downloads. */
export const REPO_URL: string;

/** The current version: plain `MAJOR.MINOR.PATCH` from 2.0.0; 1.0.0 to 1.9.0 carried `+upstream.<sha>` (SMD-3317). */
export const BRAIN_VERSION: string;

/** First 12 hex of sha256 over a migration template — the ledger's identity. */
export function migrationSha(template: string): string;

/** The committed release manifest; absent or empty means nothing released yet. */
export function readReleases(path?: string): Release[];

/** SemVer 2.0.0 precedence, ignoring build metadata; returns <0, 0 or >0. */
export function semverCompare(a: string, b: string): number;

/** The version whose range covers this migration number, or null (Unreleased). */
export function versionForMigration(n: number | string, releases?: Release[]): string | null;

/** The last released range's upper bound, or 0 when nothing is released. */
export function highestReleasedMigration(releases?: Release[]): number;

/** The highest `NNN_*.sql` number in a migrations directory (db/migrations/ by default), or null when it is absent or holds none. */
export function latestMigration(dir?: string): number | null;

/** The schema_version literal a migration template upserts into ob1_config, or null when it writes none. */
export function schemaVersionValue(template: string): string | null;
