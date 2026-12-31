/**
 * support.ts — what db/test-schema.ts's parts share (SMD-4732).
 *
 * The suite is cut into parts (part-N.ts beside this file), each its sections as they were written, on a database of
 * its own: each opens with partBrain(), which gives part 1 an empty database its [1] migrates and every other part a
 * freshBrain(), every migration applied once, as [1] leaves one, and ends with partEnds(). db/test-schema.ts runs the
 * parts in order and ends with suiteEnds(), which reports one total, so CI and db/ci-parity.sh run it as before. Here
 * are the helpers the sections share: those that read the migration files, and, from `brainHelpers(db)`, those that
 * work on a part's database.
 *
 * One tally for the process: `assert` is this module's, so the parts a run imports count into one total, and only
 * suiteEnds() and partEnds() report it: a part has no report() to end the run early.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CHUNK_CONTEXT,
  DEFAULT_TRGM_INDEX,
  EMBEDDING_DIM,
  EMBEDDING_MODEL,
  migrationValues,
  substituteMigration,
} from "../config.mjs";
import { createAssert, oneHot } from "../test-support.ts";
import { closeEngine, engineName, openBrain, type Brain } from "../suite-database.ts";

/** db/, which the sections' paths are joined from. */
export const HERE = join(dirname(fileURLToPath(import.meta.url)), "..");
export const MIGRATIONS = join(HERE, "migrations");

/**
 * Migrations are templates; migrate.ts substitutes these at apply time. The
 * values come from config.mjs so this file cannot disagree with the runner about
 * what a placeholder means, or quietly ignore one it has not heard of.
 *
 * `trgm` defaults to DEFAULT_TRGM_INDEX rather than to a literal, so the suite
 * exercises the schema a stock deployment gets and cannot drift from it. SMD-944
 * flipped that default from off to on; a hardcoded `false` here would have kept
 * asserting the old schema and passed. [4] asserts what the default produces and
 * [4b] proves the flag genuinely gates it, in both directions.
 */
export function subst(sql: string, trgm = DEFAULT_TRGM_INDEX): string {
  return substituteMigration(
    sql,
    // backfillLimit pinned: the shell's OB1_BACKFILL_LIMIT must not change what
    // this suite applies ([24] asks for a batch by passing it explicitly);
    // chunkContext pinned for the same reason — [13] asserts the default 013
    // records, and a shell's OB1_CHUNK_CONTEXT must not be what it recorded.
    migrationValues({ dim: EMBEDDING_DIM, model: EMBEDDING_MODEL, trgm, chunkContext: DEFAULT_CHUNK_CONTEXT, backfillLimit: null })
  );
}

const tally = createAssert();
export const assert = tally.assert;

/** A unit vector of EMBEDDING_DIM width that is `1` at one position and 0 elsewhere; a position outside the width throws (`oneHot`). */
export function unit(at: number): string {
  return oneHot(EMBEDDING_DIM, at);
}
/** A unit vector of EMBEDDING_DIM width spanning two axes, so cosine similarity is strictly between. */
export function blend(a: number, b: number, wa: number, wb: number): string {
  const v = new Array(EMBEDDING_DIM).fill(0);
  v[a] = wa;
  v[b] = wb;
  return `[${v.join(",")}]`;
}

export const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();

/** The parts that have opened in this process, and those that have ended, by file name (partBrain, partEnds). */
const started = new Set<string>(), ended = new Set<string>();
/** Files outside the parts that partBrain() refused, so partEnds() adds no second row for one. */
const refusedFiles = new Set<string>();
/** Whether a file is a part: directly in db/test-schema/. */
const isPartFile = (path: string): boolean => dirname(path) === join(HERE, "test-schema");
/**
 * The suite's files beside this one that have not opened in this process: every `.ts` file in db/test-schema/ but
 * support.ts, a declaration file, a dotfile (Finder's, an editor's) and anything not a file. Each is a part, which
 * runs when the entry imports it, so one the entry does not import, imports inside a branch or a function that never
 * runs, or imports after its report, is listed; so is a file a part's name was mistyped for. A helper module beside
 * support.ts would be listed too: helpers go in support.ts.
 */
function partsNotRun(): string[] {
  const dir = dirname(fileURLToPath(import.meta.url));
  return readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.startsWith(".") && f !== "support.ts" && statSync(join(dir, f)).isFile() && !started.has(f)).sort();
}

/**
 * A database as [1] leaves one: every migration applied once, in order (SMD-4732). The parts after the first each take
 * one, so no part reads what another part's sections left in theirs. A file that fails to apply is a failed row, named,
 * and the rest still apply, as in [1]: a part run alone, with no [1], fails on that row rather than throwing here
 * (whether its sections then reach the tally depends on what they call). A file that applies adds no row, so a run's
 * total is the one-file suite's. Not exported: a part takes its database from partBrain(), and db/test-schema.ts holds
 * no section, so a section put there again, on a freshBrain() of its own, fails the db typecheck. The brain is the
 * caller's, opened (partBrain).
 */
async function freshBrain(db: Brain): Promise<Brain> {
  for (const f of files) {
    try {
      await db.exec(subst(readFileSync(join(MIGRATIONS, f), "utf8")));
    } catch (e) {
      assert(false, `${f} applied for a database of its own (freshBrain) — ${(e as Error).message}`);
    }
  }
  return db;
}
/**
 * A part's database, the part marked opened in this process (SMD-4732): each part's first statement,
 * `const db = await partBrain(import.meta.url)`. Every migration applied once (freshBrain), or, for part 1, whose [1]
 * applies them and asserts each, an empty database (`{ migrated: false }`). It prints the part's name, so a log shows
 * which file the sections after it are in. suiteEnds() fails a row for a part that never opened, and for one that
 * opened and did not end. A file not directly in db/test-schema/ that calls it fails a row: db/test-schema.ts holds no
 * section.
 */
export async function partBrain(url: string, { migrated = true } = {}): Promise<Brain> {
  const path = fileURLToPath(url), name = basename(path), inParts = isPartFile(path);
  // A file outside the parts is no part: one failed row, and suiteEnds() does not hold it to partEnds() as well.
  if (inParts) started.add(name);
  else {
    refusedFiles.add(path);
    assert(false, `${path} opened a database with partBrain(), which only a part directly in db/test-schema/ does: a new migration's section goes at the end of the last part, as db/test-schema.ts's header says`);
  }
  // Opened before its line is printed, so the line names the server's version, which the first open reads.
  const db = await openBrain();
  console.log(`\n── ${inParts ? `db/test-schema/${name}` : path}, on a database of its own, on ${engineName()} ──`);
  return migrated ? await freshBrain(db) : db;
}
/**
 * A part's last statement, `await partEnds(db, import.meta)`: mark the part ended, close its database, and when the
 * part runs alone, report its tally as its own variant, `part N, width W`, which sets the exit code; imported by the
 * entry, the entry reports. A file outside the parts closes its database, fails a row (one partBrain() refused
 * already has its row) and marks no part ended, so the entry's suiteEnds() still holds every part. It reports only
 * when it is run alone and is not the entry, so its failed row sets the exit code; the entry reports in suiteEnds().
 */
export async function partEnds(db: Brain, meta: ImportMeta): Promise<void> {
  const path = fileURLToPath(meta.url), name = basename(path);
  await db.close();
  if (meta.main) await closeEngine();
  if (!isPartFile(path)) {
    if (!refusedFiles.has(path)) {
      assert(false, `${path} called partEnds(), which only a part directly in db/test-schema/ does: a new migration's section goes at the end of the last part, as db/test-schema.ts's header says`);
    }
    if (meta.main && path !== join(HERE, "test-schema.ts")) tally.report(`outside the parts, width ${EMBEDDING_DIM}`);
    return;
  }
  ended.add(name);
  if (meta.main) tally.report(`part ${name.replace(/^part-|\.ts$/g, "")}, width ${EMBEDDING_DIM}`);
}
/**
 * The entry's last statement, `await suiteEnds(\`width ${EMBEDDING_DIM}\`)`: a failed row for each part that did not
 * open (one the entry does not import, imports where it never runs, or whose name was mistyped) and for each that
 * opened and did not end (one imported with no `await` that outlasted the entry), then the report, as the variant
 * given. A row only on a fault, so a passing run's total is the sections'. Not held: a part that exits the process of
 * itself.
 */
export async function suiteEnds(variant: string): Promise<never> {
  for (const f of partsNotRun()) {
    assert(false, `db/test-schema/${f} ran: every .ts file there but support.ts is a part, which opens with partBrain(), and this process never opened this one — import it in db/test-schema.ts, with \`await\`, where the import runs`);
  }
  for (const f of [...started].filter((f) => !ended.has(f)).sort()) {
    assert(false, `db/test-schema/${f} ran to its end before the report: it opened and had not ended. A part ends with \`await partEnds(db, import.meta)\`, and the entry imports it with \`await\``);
  }
  await closeEngine();
  return tally.report(variant);
}

/**
 * The migration that last defines a function, by reading the files rather
 * than naming one: a section that re-applies an OLD migration on purpose
 * ([8b] re-applies 014 to test its seeding; [20] re-applies 014 and 012 to
 * prove the bodies did not move) puts that migration's function back, and
 * must restore the shipped one for the sections after it. A hard-coded "019"
 * would keep reinstalling 019's function the day 020 redefines it, and every
 * later section would pass against a superseded body (first review pass).
 * The helpers here read it as a file's name; a section gets lastDefinerOf's.
 */
function lastDefinerFile(fn: string): string {
  // A statement at the start of a line, optionally schema-qualified — not a
  // header comment quoting one (those lines begin with `--`).
  const re = new RegExp(`^\\s*CREATE(?: OR REPLACE)? FUNCTION (?:public\\.)?${fn}\\(`, "m");
  const f = [...files].reverse().find((x) => re.test(readFileSync(join(MIGRATIONS, x), "utf8")));
  if (!f) throw new Error(`no migration defines ${fn}`);
  return f;
}
/**
 * A function's last definer, for a row's message: `${lastDefinerOf(fn)}` prints the file's name. No row should hold a
 * function to the file that last defines it: that answer is the migration files', not the database's, and a later
 * migration that redefines the function changes it whatever the new body does (SMD-5022, SMD-5232). It is no string,
 * so the db typecheck refuses `lastDefinerOf(fn) === file`, a `.startsWith` on it, its file read by name, and its use
 * where a string is typed, under whatever name it is bound to (SMD-4732; `_refusals` below holds that). Not refused: a
 * conversion to a string first (String(…), a template, `+ ""`, `.toString()`, `.toJSON()`, JSON.stringify), a loose
 * type (`any`, `unknown`, a cast), or two answers compared with each other; each says what it does. A row reads the
 * body from the database; to apply or read the file, call applyLastDefiner or lastDefinerText. Check 65 holds
 * lastDefinerOf's signature.
 */
class LastDefiner {
  readonly #file: string;
  constructor(file: string) { this.#file = file; }
  toString(): string { return this.#file; }
  toJSON(): string { return this.#file; }
}
/** The migration that last defines `fn`, for a message (LastDefiner has why). */
export function lastDefinerOf(fn: string): LastDefiner {
  return new LastDefiner(lastDefinerFile(fn));
}
/**
 * content_fingerprint_of's body as 016 wrote it. 163's listing and 164's read each write its fold out and take
 * "moved" from the function, so [148] and [149] hold the function to this text: a later file that changes what it
 * folds fails both until each read is redefined with it.
 */
export const FINGERPRINT_RULE = "SELECT encode(sha256(convert_to(lower(trim(regexp_replace(p_content, '\\s+', ' ', 'g'))), 'UTF8')), 'hex')";
/** Every function a migration file defines, by the same reading lastDefinerFile makes. */
export function definedIn(file: string): string[] {
  return [...readFileSync(join(MIGRATIONS, file), "utf8").matchAll(/^\s*CREATE(?: OR REPLACE)? FUNCTION (?:public\.)?(\w+)\(/gm)].map((m) => m[1]);
}
/**
 * The files a restore re-applied, for a row's message: `${restored}` prints their names. No row should hold a restore
 * by the files it ran: a later migration that redefines a function changes that list, whatever the restore put back
 * (SMD-5232). It is no array, so the db typecheck refuses `restored.at(-1) === file` and their like; a conversion to a
 * string first is not refused, as LastDefiner's is not. A row reads what the restore put back from the database.
 * Check 65 holds that restoreShipped answers one.
 */
class Restored {
  readonly #files: readonly string[];
  constructor(files: readonly string[]) { this.#files = files; }
  toString(): string { return this.#files.join(", "); }
  toJSON(): string { return this.toString(); }
}
/**
 * The two types' teeth, held by the db typecheck itself (SMD-4732): each line below must fail it. Were LastDefiner or
 * Restored made string-like, or array-like (a `type LastDefiner = string`, `extends String`, a field readable by name,
 * TypeScript's `private` among them), a line would typecheck, its `@ts-expect-error` would then go unused, and the
 * typecheck fails on that. Not held: a member added that answers the name (a getter, an iterator). Never called;
 * check 65 holds it whole.
 */
function _refusals(d: LastDefiner, r: Restored, file: string): void {
  // @ts-expect-error a last definer compared with a file's name
  void (d === file);
  // @ts-expect-error a last definer read as a string
  void d.startsWith(file);
  // @ts-expect-error a last definer where a string is typed
  void [file].includes(d);
  // @ts-expect-error a last definer's file read by name
  void d["file"];
  // @ts-expect-error a restore's files read as an array
  void (r.at(-1) === file);
  // @ts-expect-error a restore's files read by name
  void r["files"];
}
/**
 * A file whose function is another file's body carried, beside it: restoring
 * the first restores the second, whose other functions an earlier file's
 * re-apply may have reverted. 088 is 073's update_thought, answering what it
 * did (SMD-2744): before it, a closure reached 073's stamp functions through
 * update_thought; 088 defines update_thought alone (review pass 5 of PR 2:
 * twelve restores lost 073, and [51]-[55] ran on 055's stamp bodies). 099 is
 * 088's update_thought with the review lock for an unlink (SMD-3045) and
 * carried 073 for the same reason; 148 is 099's with a re-tag's settling of
 * the tags' row (SMD-2298) and carries 073 in its turn, and 088 and 099, no
 * longer last definers, need no entry. 120 is 102's record_thought_relation
 * and 111's validator, each with a thread's edge (SMD-3306), and carries
 * both: 102 last states the comment on supersession_proposals [74] reads, and
 * 111 last defines ob1_record_derivation, which a re-apply of 084 reverts
 * ([74], [92]). 134 is 120's validator with the deliverable kind (SMD-1715)
 * and carries 120, whose door and thread functions it does not define. 137 is
 * 129's ten-argument agenda ordering a tie by the unblocks count (SMD-4264)
 * and carries 129, whose nine-argument wrapper it does not define and whose
 * agenda it needs ([110] drops both). 139 is 055's audit gate with the
 * redact arm (SMD-1723) and carries 055, whose diff rule, capture payload
 * and backfill it does not define; a re-apply of 046 reverts them ([51]).
 * 141 is 061's record_thought_entities
 * with its prune sparing an entity someone stated a priority on (SMD-4241),
 * and carries 061: a restore of the writer re-applied 061, whose other
 * functions it restored and whose DROP took 053's six-argument writer ([52]
 * re-applies 053). 056 and 136, whose apply_entity_type_gate and
 * merge_entities it also carries, are not carried: 056 runs the gate over the
 * rows at each apply. 151 is 150's rebuild_derived, which is 067's with the
 * tags' arm feeding the re-tag pool (SMD-2298), and 111's
 * ob1_record_derivation, each with the settled part's kind (SMD-4446), and
 * carries 067 and 111: 067 last defines the settle and 111 the subject's
 * writer, which a re-apply of 063 or 084 reverts; 150, no longer a last
 * definer, needs no entry. It is 063's derivation_descendants
 * too, a part in its kind order, and does not carry 063: the one function
 * 063 still last defines, record_supersession_proposal, is restored by name
 * wherever a section needs it. 152 is 115's ob1_work_claim_json and
 * renew_work_claim and 140's claim_work, each with the renewal count
 * (SMD-4540), and carries 115 and 140: a restore of any of the three
 * re-runs 115 and 140 first, putting back their other functions (115's
 * release_work_claim, 140's cap functions), then 152. 153 is 130's
 * record_thought_subjects and close_thought_subjects, each taking the
 * repository's lock, the first with a bare pr: or version: key scoped once
 * the operator names a repository (SMD-3887), and carries 130: a restore
 * re-runs 130, putting back its other functions, then 153. 154 is 149's
 * thought_validity with an arm for a settled part's row (SMD-4446) and needs
 * no entry: 149 defines nothing else, so no restore has to run it first.
 * 155 is 153's set_subject_repo and record_thought_subjects with a GitHub
 * link's repository first (SMD-3887 PR 3b-1), and carries 153: a restore
 * re-runs 130 and 153 (153 carries 130), then 155. 156 is 137's ten-argument
 * agenda ordering by what an item gates (SMD-4594), and carries 137: a
 * restore re-runs 129 and 137 (137 carries 129, for its nine-argument
 * wrapper), then 156, then 157, which carries 156's agenda and answers
 * blocked_above beside it (SMD-4594's second PR). 161 is 158's
 * set_work_claim_waiting with the case fold and NOT_OPERATOR's kind (SMD-4716),
 * and carries 158: a restore of the writer re-runs 158, putting back its reader,
 * its lease helper and its guard, then 161. 162 is 141's
 * record_thought_entities, merge_entities and apply_entity_type_gate, 095's
 * ob1_thought_events_in_order, 139's ob1_audit_redacted_diff and 052's
 * thought_changes, each with the mention role or the mentions action
 * (SMD-3339), and carries 052, 095, 139 and 141: a restore re-runs them,
 * putting back their other functions (095's ticket_status_inputs, 139's
 * forget, 141's priority helpers), then 162. Unlike 056's, none of the five
 * files runs the gate over the rows at its apply. 151 carries 154, which
 * amends three of the catalog comments 151 writes (SMD-4446 PR 3a-1, review
 * pass 6: pass 5 named 154's function in the one restore it had found, and
 * every other restore that reached 151 still left those comments as 151 wrote
 * them, for the rows after it). 165 is 154's thought_validity with the
 * partly settled mark (SMD-4446 PR 3c-3) and needs no entry: the one other
 * function 154 defines, settle_stale_part, it still last defines and no
 * earlier file holds, so no re-apply reverts it and no restore of the read
 * has to run 154 first. A restore that reaches 154 through 151 reaches 165
 * by the closure: 154 defines thought_validity, which 165 last defines. 167
 * is 152's ob1_work_claim_json with the claim's place (SMD-5193), and carries
 * 152: a restore re-runs 115, 140 and 152 (152 carries the first two), then
 * 167. 169 is 134's thought_facets_validate with the parent_of link
 * (SMD-5218), and carries 134: a restore of the validator re-runs 134 (and,
 * through it, 120, 102 and 111), then 169, as it re-ran 134 before; 169's
 * other two bodies, 053's record_source_links and 079's
 * consolidation_tickets_linked, need no entry: a restore that names either
 * reaches 169 by its last definer, and re-running 053 or 079 by the closure
 * would bring back what later files replaced. 172 is 138's
 * assert_priority and clear_priority and 142's ob1_priority_review and
 * review_priority_finding, each with the override step or kind (SMD-5390),
 * and needs no entry: the one other function each file defines (138's
 * ob1_priority_closed_json, 142's ob1_priority_activity) only that file
 * holds, so no re-apply reverts it. 176 is 174's approve_ticket and
 * ob1_approval_read, held to the text's class (SMD-5001), and carries 174: a
 * restore of either re-runs 174, whose helpers 176's bodies call, then 176.
 * 182 is 173's thought_facets_validate and record_support with a
 * derived_from source in no set (SMD-5645), and carries 173: a restore of
 * either re-runs 173, which holds the table's comment, support_of and the
 * rest of the record's file, then 182. 185 is 176's approve_ticket and
 * ob1_approval_read with the agent decider's rule (SMD-5605), and carries
 * 176: a restore of either re-runs 176 (and, through it, 174), whose class
 * and helpers 185's bodies call, then 185. 187 is the write functions, the
 * projector, the audit trigger, the queue's trigger and the window's reads
 * with a stated window (SMD-2011), and carries 080 (which holds
 * upsert_thought's 4-argument form), 148, 179 (the window's columns, queue and
 * pass) and 183: a restore of any re-runs those, then 187. 188 is 187's
 * write functions and audit trigger with acquisition a declared event
 * (SMD-3895), and carries 187: a restore of any re-runs 187 (and, through it,
 * what 187 carries), then 188.
 */
const CARRIES: Record<string, string[]> = { "148": ["073"], "120": ["102", "111"], "134": ["120"], "137": ["129"], "139": ["055"], "141": ["061"], "151": ["067", "111", "154"], "152": ["115", "140"], "153": ["130"], "155": ["153"], "156": ["137"], "157": ["156"], "161": ["158"], "162": ["052", "095", "139", "141"], "167": ["152"], "169": ["134"], "176": ["174"], "181": ["144", "173"], "182": ["173"], "185": ["176"], "187": ["080", "148", "179", "183"], "188": ["187"] };
/** The text of the file that last defines `fn`: [20] reads its `requires:` header, as migrate.ts does. */
export function lastDefinerText(fn: string): string {
  return readFileSync(join(MIGRATIONS, lastDefinerFile(fn)), "utf8");
}

/**
 * The helpers that work on one part's database. Each part binds its own: `const { q, one } = brainHelpers(db)`.
 */
export function brainHelpers(db: Brain) {
  /**
   * The query helpers over `db` that the sections share, declared once here (SMD-4309). A section that needs another
   * shape declares its own under the same name, and its own wins inside that section.
   */
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
  const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];
  /** A function's body as the database holds it, by its signature (`name(argtypes)`). */
  const src = async (sig: string) => String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [sig])).s);
  /** The database's refusal of a statement, or "" when it runs. */
  const refused = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return (e as Error).message; } };
  /**
   * A capture under `actor` at unit(axis), tagged codex, with `supersedes` when given (and `recapture: "keep"` for a
   * capture-scope actor): [82], [84] and [87] each wrote this builder out with only its axis changed (SMD-4309).
   */
  const captureAs = (axis: number) => async (content: string, actor: Record<string, unknown>, supersedes?: string) =>
    (await one<{ r: { id: string } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`,
      [content, JSON.stringify({ metadata: { source: "codex" }, actor, ...(actor.scope === "capture" ? { recapture: "keep" } : {}), ...(supersedes ? { supersedes } : {}) }), unit(axis)])).r.id;

  /** Re-apply one migration by prefix, as [1] applied it. */
  async function reapply(prefix: string): Promise<string> {
    const f = files.find((x) => x.startsWith(prefix));
    if (!f) throw new Error(`no migration starts with ${prefix}`);
    await db.exec(subst(readFileSync(join(MIGRATIONS, f), "utf8")));
    return f;
  }

  /** 016's rule, asked of the database rather than re-derived here; [19] and [24] each declared it. */
  const fpOf = async (content: string) =>
    (await db.query<{ f: string }>(`SELECT content_fingerprint_of($1) AS f`, [content])).rows[0].f;
  /** How many functions of this name the schema holds — the overload count, five sections ask it. */
  const functionsNamed = async (name: string) =>
    (await db.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.proname = $1 AND n.nspname = 'public'`, [name])).rows[0].c;
  /**
   * Re-apply the last definer of each named function. A file re-applied for one
   * function redefines EVERY function it holds, and some of those a later file
   * last defines — 046 holds the audit trigger and the refusal trigger with
   * 046's bodies while 055 is their last definer (SMD-2115) — so the closure is
   * taken: for each file re-applied, the last definer of each function it
   * defines is re-applied too, until nothing new joins, in file order. Before
   * SMD-2115 every restore of upsert_thought or update_thought put 046's audit
   * trigger back over 055's silently, and the sections after ran against a body
   * the suite did not know it had. A file that carries another's bodies brings it
   * along (CARRIES).
   */
  async function restoreShipped(...fns: string[]): Promise<Restored> {
    const latest = new Set(fns.map(lastDefinerFile));
    for (let grew = true; grew;) {
      grew = false;
      for (const f of [...latest]) {
        for (const carried of CARRIES[f.slice(0, 3)] ?? []) {
          const base = readdirSync(MIGRATIONS).find((m) => m.startsWith(`${carried}_`));
          if (base && !latest.has(base)) { latest.add(base); grew = true; }
        }
        for (const g of definedIn(f)) { const d = lastDefinerFile(g); if (!latest.has(d)) { latest.add(d); grew = true; } }
      }
    }
    const files = [...latest].sort();
    for (const f of files) await db.exec(subst(readFileSync(join(MIGRATIONS, f), "utf8")));
    return new Restored(files);
  }
  /**
   * Apply the last definer of `fn` again with `routeEstimateMinPages` set, the call [8e] and [67] each wrote out to lower
   * match_thoughts' floor to zero. It answers nothing, so no row can hold which file it was (SMD-5232); a row prints
   * `lastDefinerOf(fn)` in its message.
   */
  async function applyLastDefiner(fn: string, routeEstimateMinPages: number): Promise<void> {
    await db.exec(substituteMigration(readFileSync(join(MIGRATIONS, lastDefinerFile(fn)), "utf8"), migrationValues({ dim: EMBEDDING_DIM, model: EMBEDDING_MODEL, trgm: DEFAULT_TRGM_INDEX, backfillLimit: null, routeEstimateMinPages })));
  }
  /** thoughts_embedding_idx as the migrations built it, read by the first withoutWalkIndex call on this database. */
  let walkIndexAsShipped: string | null = null;
  /**
   * Run `body` with the walk's HNSW index dropped, then build it again from its
   * own definition. Grown a row at a time the graph was most of [8c]–[8e]'s run
   * time, and a VACUUM under it repaired it at length (SMD-2097: 28.6 s to load
   * [8c] with it, 1.2 s without, 4.8 s to build it after). A section that
   * needs a walk to read this index runs ANALYZE after it, or pins the plan, so
   * the planner does not answer from an earlier section's statistics with a
   * sort (SMD-2151); the rebuild keeps the shipped state, which [8e] reads back
   * against the first definition read here.
   */
  async function withoutWalkIndex(body: () => Promise<void>): Promise<void> {
    const def = (await db.query<{ def: string }>(`SELECT pg_get_indexdef('thoughts_embedding_idx'::regclass) AS def`)).rows[0].def;
    walkIndexAsShipped ??= def;
    await db.exec(`DROP INDEX thoughts_embedding_idx`);
    try {
      await body();
    } finally {
      await db.exec(def);
    }
  }
  /** The index's definition the first withoutWalkIndex call read, or null before one. */
  const shippedWalkIndex = () => walkIndexAsShipped;
  /**
   * One statement's rows and the scans of thoughts_embedding_idx it made, so a row can hold that a call walked the
   * index and did not answer from a sort of the matching rows (SMD-2151). In one transaction: pg_stat_get_xact_numscans
   * reads the backend's pending count, which is flushed only when the backend is idle outside a transaction, so the
   * two reads around the statement differ by its scans alone. `pinned` is for a row that holds a call OFF the walk:
   * the call is planned afresh with sorting off (SET LOCAL, gone at the commit), so a call that reaches the walk can
   * only plan it as the index's scan and is counted. Otherwise a small table's walk is a sort of its rows, an exact
   * answer, chosen from the statistics or kept in a generic plan plpgsql cached from the statement's sixth execution
   * since the function was compiled (review pass 2).
   */
  async function withWalkScans<T>(sql: string, params: unknown[] = [], { pinned = false } = {}): Promise<{ rows: T[]; scans: number }> {
    return await db.transaction(async (tx) => {
      if (pinned) await tx.exec(`SET LOCAL plan_cache_mode = force_custom_plan; SET LOCAL enable_sort = off`);
      const count = async () => (await tx.query<{ n: number }>(`SELECT pg_stat_get_xact_numscans('thoughts_embedding_idx'::regclass)::int AS n`)).rows[0].n;
      const before = await count();
      const rows = (await tx.query<T>(sql, params)).rows;
      return { rows, scans: (await count()) - before };
    });
  }
  return { q, one, src, refused, captureAs, reapply, fpOf, functionsNamed, restoreShipped, applyLastDefiner, withoutWalkIndex, shippedWalkIndex, withWalkScans };
}
