/**
 * grants.d.mts — types for grants.mjs.
 *
 * grants.mjs is plain JavaScript, like the config.mjs it moved out of
 * (SMD-4745). A TypeScript consumer would see `any`, which `tsc --noEmit`
 * rejects under `noImplicitAny`; this file is the missing half. CI's typecheck
 * reads this file, not grants.mjs, so a name declared here and missing there
 * passes it — a static import of the name then fails when its module loads, a
 * dynamic one only when the value is used — and a declared type is never
 * checked against the code.
 */

/**
 * One object's requirement in ROLE_GRANTS: the privileges a group needs on it,
 * and what introduced the need — a migration number, or for the `community`
 * group the schemas/ file. Exactly one of `table`, `view`, `sequence` or
 * `function` is set; a function is named with its argument types (SMD-1796).
 */
export type RoleGrant = { table?: string; view?: string; sequence?: string; function?: string; privileges: readonly string[]; since: string };
/** The groups ROLE_GRANTS is keyed by. */
export type RoleGrantGroup = "capture" | "server" | "worker" | "extraction" | "structure" | "querylog" | "jobs" | "pages" | "claims" | "closedclaims" | "priority" | "items" | "deliverables" | "support" | "runs" | "community" | "recipes";
/**
 * Privileges Daemonic Brain's SECURITY INVOKER functions need to run as their
 * caller, grouped by the role that needs each group — tables for the
 * migrations' own groups; tables, sequences and functions for the community
 * schemas'. The single spelling read by preflight's `write privileges` check,
 * `migrate.ts --grant`, and db/README.md.
 */
export const ROLE_GRANTS: Readonly<Record<RoleGrantGroup, readonly RoleGrant[]>>;
/** The advisory lock every `migrate.ts --grant` and `db/login-role.ts` take (SMD-2289). */
export const GRANT_LOCK: string;
/** The order groups are issued and documented in; a plain `migrate.ts --grant <role>` issues them all but NAMED_ONLY_GRANT_GROUPS. */
export const ROLE_GRANT_GROUPS: readonly RoleGrantGroup[];
/** Groups a plain `migrate.ts --grant` leaves out, issued only when `--groups` names them (`runs`, SMD-5500). */
export const NAMED_ONLY_GRANT_GROUPS: readonly RoleGrantGroup[];
/** The groups a plain `migrate.ts --grant <role>` issues: ROLE_GRANT_GROUPS less NAMED_ONLY_GRANT_GROUPS. */
export const PLAIN_GRANT_GROUPS: readonly RoleGrantGroup[];
/** Groups a release removed, each with why: `migrate.ts --groups` refuses one by name (`sleep`, SMD-3315). */
export const RETIRED_GRANT_GROUPS: Readonly<Record<string, string>>;
/** The (table, privilege) pairs the core capture/edit/search path needs unconditionally — preflight's refusal set. */
export const CAPTURE_WRITES: readonly { table: string; privilege: string; since: string }[];
/** The (table, privilege) pairs 016's enqueue trigger adds to the capture path while ob1_config.entity_extraction_key is set, and 113's while ob1_config.subject_pool_key names a pool — thought_work_claims SELECT/INSERT/UPDATE, upserted as the caller (INSERT … ON CONFLICT DO UPDATE reads the conflict). */
export const EXTRACTION_TRIGGER_WRITES: readonly { table: string; privilege: string; since: string }[];
/** A ROLE_GRANTS row's object — its kind and name (a function's name carries its argument types). */
export type GrantObject = { kind: "table" | "view" | "sequence" | "function"; name: string };
export function grantObjectOf(row: RoleGrant): GrantObject;
/** Every object named across the given groups (default: all), in group/list order, de-duplicated by name. */
export function grantedObjects(groups?: readonly string[]): GrantObject[];
/** Every table named across the given groups (default: all), in group/list order, de-duplicated. */
export function grantedTables(groups?: readonly string[]): string[];
/** Every view named across the given groups (default: all), in order, de-duplicated. */
export function grantedViews(groups?: readonly string[]): string[];
/** Every sequence named across the given groups (default: all), in order, de-duplicated. */
export function grantedSequences(groups?: readonly string[]): string[];
/** Every function (with argument types) named across the given groups (default: all), in order, de-duplicated. */
export function grantedFunctions(groups?: readonly string[]): string[];
/** One SELECT returning { kind, name, present } for each object, in order — to_regclass for tables and sequences, to_regprocedure for functions; runs under Bun's SQL and the schema suite's brain alike. */
export function grantPresenceSql(objects: readonly GrantObject[]): string;
/** GRANT statements giving `role` the privileges the given groups need; `present` (object names) skips absent objects; the role is quoted. */
export function grantStatements(role: string, opts?: { groups?: readonly string[]; present?: Set<string> | null }): string[];
/** The groups' rows merged per object, privileges in a stable order — the one list grantStatements issues and grantVerifySql checks. */
export function mergedGrants(groups?: readonly string[], present?: Set<string> | null): { kind: GrantObject["kind"]; name: string; privileges: string[] }[];
/** Every ROLE_GRANTS row in group/list order, NOT merged by name — check-consistency's per-group privilege comparison reads it (SMD-1471). */
export function grantRows(groups?: readonly RoleGrantGroup[]): { group: RoleGrantGroup; kind: GrantObject["kind"]; name: string; privileges: string[] }[];
/** One SELECT returning { kind, name, privilege, held } for USAGE on schema public and every privilege in `merged` — what a GRANT by a grantor without grant option silently fails to give (SMD-1796). */
export function grantVerifySql(role: string, merged: readonly { kind: string; name: string; privileges: readonly string[] }[]): string;
