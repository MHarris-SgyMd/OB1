/**
 * sql-rules.d.mts — types for sql-rules.mjs.
 *
 * sql-rules.mjs is plain JavaScript because it moved out of config.mjs
 * unchanged (SMD-4745). A TypeScript consumer would see `any`, which
 * `tsc --noEmit` rejects under `noImplicitAny`; this file is the missing half.
 * CI's typecheck reads this file, not sql-rules.mjs, so a name declared here
 * and missing there passes it — a static import of the name then fails when
 * its module loads, a dynamic one only when the value is used — and a declared
 * type is never checked against the code.
 */

/** `text` with its comments blanked in place — literal-aware, dollar-quoted bodies scanned within, newlines kept so line numbers hold (SMD-1796, SMD-1316). */
export function stripSqlComments(text: string): string;
/** A statement `--reapply` leaves to the migration that decides its rule last: a CHECK's ADD or VALIDATE, a unique index's CREATE, or a COMMENT on either (SMD-3149). */
export type SupersededStatement = { action: "ADD" | "VALIDATE" | "CREATE UNIQUE INDEX" | "COMMENT"; rule: "constraint" | "index"; table: string; name: string; by: string };
/** By file name, each migration with a statement of its own that makes a rule a later file loosens — an `ADD CONSTRAINT … CHECK` or `VALIDATE CONSTRAINT` of a constraint a later file adds again to the same table, a `CREATE UNIQUE INDEX` a later file drops, and a COMMENT on either before the file that decides it last: its text with those statements blanked (newlines kept), and what was left to which file. Whether the last file added the constraint is the migrator's to check (SMD-3149). */
export function supersededStatements(files: readonly { name: string; sql: string }[]): Map<string, { sql: string; left: SupersededStatement[] }>;
/** What a .sql file may not run in Daemonic Brain: each rule's name, regex (matched over the whole comment-stripped text) and reason (SMD-1796). */
export const SUPABASE_SQL_RULES: readonly { name: string; re: RegExp; msg: string }[];
/** Every SUPABASE_SQL_RULES hit in `text`, comments excepted, with the source line number. */
export function supabaseIsmsIn(text: string): { rule: string; line: number; msg: string }[];
/** The statements a .sql file may never run because each destroys rows a brain holds — DROP TABLE, DROP DATABASE/SCHEMA/OWNED, TRUNCATE (as a statement, not a trigger event or privilege), DELETE FROM with no WHERE — each with its name and reason (SMD-1936). */
export const DESTRUCTIVE_SQL_RULES: readonly { name: string; msg: string }[];
/** Every DESTRUCTIVE_SQL_RULES hit in `text`, comments excepted, statements read whole, with the source line number. */
export function destructiveSqlIn(text: string): { rule: string; line: number; msg: string }[];
/** What blankSqlLiterals writes over the inside of a quoted identifier (`~`), so a caller can tell one from a string literal, whose inside is blanked to spaces. */
export const IDENT_FILL: string;
/** `sql` (comments already stripped) with the inside of every string literal blanked to spaces and of every quoted identifier to IDENT_FILL, quotes and positions kept, a dollar-quoted body scanned within its own bounds: stripSqlComments's quote rules (SMD-1936, SMD-5690). */
export function blankSqlLiterals(sql: string): string;
