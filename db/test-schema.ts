#!/usr/bin/env bun
/**
 * test-schema.ts — apply db/migrations/*.sql to a real Postgres and assert the result.
 *
 * Uses PGlite: actual PostgreSQL 17 compiled to WASM, running in-process with real
 * pgvector. No daemon, no container, no network — so this runs in CI as easily as
 * it does locally, and it is the same query planner and the same operators that a
 * managed Postgres would use.
 *
 * What it protects: the core schema currently exists as prose inside
 * docs/01-getting-started.md, where nothing can execute it and nothing can check
 * it. These migrations are that DDL made applicable, and this file proves they
 * apply, are idempotent, and behave the way the guide describes.
 *
 * Run: bun db/test-schema.ts
 *
 * The sections are cut into parts (SMD-4732): db/test-schema/part-N.ts, each on a
 * database of its own, the helpers they share in db/test-schema/support.ts. This
 * file runs them in order and reports one total. Sections [123] on are still
 * here, on a freshBrain() of their own; each later cut moves the next range out.
 *
 * A new migration's section goes at this file's end, as before.
 *
 * Every `.ts` file in db/test-schema/ but support.ts is a part: a helper the
 * sections share goes in support.ts.
 *
 * To cut the next range out as part N:
 * - Its file, db/test-schema/part-N.ts, holds in order: a docblock naming its
 *   range; the imports its sections use, one directory deeper (`./x` becomes
 *   `../x`, `../x` becomes `../../x`, this file's `./test-schema/support.ts`
 *   becomes `./support.ts`, partBrain and partEnds among its names);
 *   `const db = await partBrain(import.meta.url);`; a `brainHelpers(db)` line
 *   naming the helpers its sections use; the sections; and
 *   `await partEnds(db, import.meta);` last.
 * - The sections move as written, but for a path read from this file's own
 *   place: `new URL("./migrations/…", import.meta.url)` becomes
 *   `join(MIGRATIONS, …)`, `import.meta.dir` becomes `HERE`, and a dynamic
 *   `import("../x")` becomes `import("../../x")`.
 * - Its `await import("./test-schema/part-N.ts");` goes below part N-1's,
 *   under a `// Sections [a]–[b]: part N, …` comment as part N-1's is, above
 *   `freshBrain()` here, with its `await`. suiteEnds() fails a row for a
 *   part that did not open, and for one that opened and did not end.
 * - Here: drop the imports and the brainHelpers names no section left uses
 *   (check-unused names them), and update the range stated in this header and
 *   above `freshBrain()`.
 * - Run the new part alone (`bun test-schema/part-N.ts`) and the whole suite.
 * - Citations of a section elsewhere (`test-schema [N]`, `db/test-schema.ts [N]`)
 *   name the suite and stay: this file runs every part, and the log names
 *   each part's file above its sections.
 * - The checker's entries that name files move with the sections (checks 47
 *   and 54 say which); stage the new file before running the checker, which
 *   reads git's index; and the pull request's record says what moved.
 */

import { readdirSync, readFileSync } from "node:fs";
import { EMBEDDING_DIM, EMBEDDING_MODEL, grantPresenceSql, grantStatements, grantedObjects } from "./config.mjs";
import { UPDATE_THOUGHT_SIGNATURE } from "./plan-config.mjs";
import { stripSqlComments } from "./sql-rules.mjs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { COLUMN_COMMENT_SQL, FUNCTION_COMMENT_SQL, TABLE_COMMENT_SQL } from "./test-support.ts";
import { evidenceIn, ownWords, PASS_SETTLED_PREFIX } from "../server-portable/consolidate.ts";
import { subjectKeyValid, unscopedKey } from "../server-portable/subject.ts";
import { subjectRepoValid } from "../server-portable/subject-repo.ts";
import { visibleIn } from "../server-portable/one-line.ts";
import { MENTION_ROLES, MENTION_TYPES } from "../server-portable/mentions.ts";
import { ENTITY_TYPES } from "../server-portable/entities.ts";
import {
  MIGRATIONS, assert, unit, files, freshBrain, lastDefinerOf, FINGERPRINT_RULE, definedIn, brainHelpers, suiteEnds,
} from "./test-schema/support.ts";

// Sections [1]–[43]: part 1, on the brain its [1] builds.
await import("./test-schema/part-1.ts");

// Sections [44]–[59]: part 2, on a brain of its own.
await import("./test-schema/part-2.ts");

// Sections [60]–[94]: part 3, on a brain of its own.
await import("./test-schema/part-3.ts");

// Sections [95]–[122]: part 4, on a brain of its own.
await import("./test-schema/part-4.ts");

// Sections [123] on, on a brain of their own: every migration applied once, as [1] leaves one.
console.log("\n── db/test-schema.ts, on a database of its own ──");
const db = await freshBrain();
const { q, one, reapply, functionsNamed, restoreShipped } = brainHelpers(db);

console.log("\n[123] Migration 136: a deleted item's priority statements close — close reason `deleted`, by AFTER DELETE row triggers on thoughts and ob1_entities, on delete_thought, a raw DELETE and a prune alike, each item re-projected; a statement whose due reference names the deleted item kept open; merge_entities restating the loser's statements on the survivor, the maker's later one there standing; a role without the priority grants deletes as before and the sweep closes what it left; on upgrade the statements on items already gone closed; the CHECK holding closed_by to `replaced`; a re-apply a no-op (SMD-3711)");
{
  type Assertion = { id: string; item: { kind: string; key: string }; level: number; reason: string | null; due_ref: { kind: string; key: string } | null; asserted_at: string;
    maker: { name: string }; closed_at: string | null; close_reason: string | null; closed_by: string | null };
  const file = files.find((f) => /^\d{3}_priority_deleted_items\.sql$/.test(f)) ?? "no NNN_priority_deleted_items.sql";
  await reapply(file.slice(0, 4));
  // 136's merge_entities, just re-applied, is no longer the shipped one: the merge rows below hold 141's, which keeps 136's
  // rules for the loser's statements (141's [127] holds its due references).
  await restoreShipped("merge_entities");
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[123] op', 'operator'), ('[123] bot', 'agent')`);
  const OP = { name: "[123] op", scope: "write" }, BOT = { name: "[123] bot", scope: "write" };
  const thoughtAs = async (content: string) => {
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[123] op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content) VALUES ($1) RETURNING id`, [content])).rows[0].id;
    });
    return id;
  };
  const entity = async (name: string, type = "tool") =>
    (await db.query<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ($1, $2, lower($2)) RETURNING id::text`, [type, name])).rows[0].id;
  const put = async (kind: string, key: string, level: number, actor: object, o: { ref?: [string, string]; reason?: string } = {}) => {
    const r = (await db.query<{ r: { outcome: string; assertion: Assertion } }>(`SELECT assert_priority($1, $2, $3, NULL, NULL, $4, $5, $6, false, $7::jsonb) AS r`,
      [kind, key, level, o.ref?.[0] ?? null, o.ref?.[1] ?? null, o.reason ?? null, JSON.stringify(actor)])).rows[0].r;
    if (r.outcome !== "asserted") throw new Error(`[123] fixture: assert_priority on ${kind} ${key} answered ${JSON.stringify(r)}`);
    return r.assertion;
  };
  const history = async (kind: string, key: string) => (await db.query<{ r: Assertion[] }>(`SELECT priority_history($1, $2) AS r`, [kind, key])).rows[0].r;
  const of = async (kind: string, key: string) =>
    (await db.query<{ level: number | null; assertions: Assertion[] }>(`SELECT * FROM priority_of($1::jsonb)`, [JSON.stringify([{ kind, key }])])).rows[0];
  const current = async (kind: string, key: string) =>
    (await db.query<{ level: number }>(`SELECT level FROM priority_current WHERE item_kind = $1 AND item_key = $2`, [kind, key])).rows[0]?.level ?? null;
  const drift = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_priority_projection_drift()`)).rows[0].n;
  const row = async (id: string) =>
    (await db.query<{ close_reason: string | null; closed_by: string | null }>(`SELECT close_reason, closed_by::text FROM priority_assertions WHERE id = $1::uuid`, [id])).rows[0];
  const failure = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return String((e as { code?: string }).code ?? "?"); } };

  // The shape: four functions and merge_entities say 136; two row-level AFTER DELETE triggers (review pass 2: a statement
  // trigger's transition table copied every deleted row whole).
  const fns = (await db.query<{ n: string; c: string | null }>(
    `SELECT p.proname AS n, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
      WHERE s.nspname = 'public' AND p.proname IN ('ob1_priority_can_close', 'ob1_priority_close_items', 'ob1_priority_close_deleted', 'ob1_close_orphan_priorities', 'merge_entities') ORDER BY 1`)).rows;
  const triggers = (await db.query<{ t: string; r: string }>(
    `SELECT t.tgname AS t, c.relname AS r FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname IN ('priority_close_on_thought_delete', 'priority_close_on_entity_delete') AND (t.tgtype & 1) = 1 AND (t.tgtype & 8) = 8 ORDER BY 1`)).rows;
  assert(fns.length === 5 && fns.every((f) => /[Mm]igration 136 \/ SMD-3711/.test(f.c ?? "")) && JSON.stringify(triggers.map((t) => `${t.t}:${t.r}`))
           === JSON.stringify(["priority_close_on_entity_delete:ob1_entities", "priority_close_on_thought_delete:thoughts"]),
    `five functions name 136; a row-level AFTER DELETE trigger on thoughts and on ob1_entities (${fns.map((f) => f.n).join(", ")}; ${triggers.map((t) => t.t).join(", ")})`);

  // The ticket's Verify: a thought with an open statement deleted through delete_thought — priority_of answers unknown, the
  // history shows it closed `deleted`, no projection row and no drift; another thought's statement taking its due time
  // from the deleted one stays open, its own level kept.
  const gone = await thoughtAs("[123] a note to delete");
  const other = await thoughtAs("[123] a note that takes its due time from it");
  const onGone = await put("thought", gone, 4, OP, { reason: "renewal" });
  const botOnGone = await put("thought", gone, 2, BOT);
  const refOn = await put("thought", other, 3, OP, { ref: ["thought", gone] });
  const del = (await db.query<{ r: { ok: boolean } }>(`SELECT delete_thought($1::uuid, NULL::jsonb) AS r`, [gone])).rows[0].r;
  const ofGone = await of("thought", gone), hGone = await history("thought", gone);
  assert(del.ok === true && ofGone.level === null && ofGone.assertions.length === 0
         && hGone.length === 2 && hGone.every((h) => h.close_reason === "deleted" && h.closed_at !== null && h.closed_by === null)
         && await current("thought", gone) === null && (await row(refOn.id)).close_reason === null && (await of("thought", other)).level === 3 && await drift() === 0,
    `deleted through delete_thought, the thought's statements (two keys') close as deleted, priority_of answers unknown and no projection row stands; one taking its due time from it stays open at its own level; no drift (${hGone.map((h) => h.close_reason).join(", ")}; ${onGone.id !== botOnGone.id})`);

  // A raw DELETE fires it too, and many thoughts in one statement close together.
  const rawA = await thoughtAs("[123] raw a"), rawB = await thoughtAs("[123] raw b");
  await put("thought", rawA, 1, OP); await put("thought", rawB, 5, OP);
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[123] op" })]);
    await tx.query(`DELETE FROM thoughts WHERE id = ANY($1::uuid[])`, [[rawA, rawB]]);
  });
  assert((await history("thought", rawA))[0]?.close_reason === "deleted" && (await history("thought", rawB))[0]?.close_reason === "deleted" && await drift() === 0,
    `a raw DELETE of two thoughts in one statement closes both their statements as deleted; no drift`);

  // An entity deleted outright (extraction's prune, here by hand) closes its statements.
  const pruned = await entity("[123] pruned");
  await put("entity", pruned, 3, OP);
  await db.query(`DELETE FROM ob1_entities WHERE id = $1::uuid`, [pruned]);
  assert((await history("entity", pruned))[0]?.close_reason === "deleted" && await current("entity", pruned) === null && await drift() === 0,
    `an entity deleted outright closes its statements as deleted, its projection row gone`);

  // merge_entities restates the loser's statements on the survivor: the operator's earlier word on the survivor is replaced
  // by its later one on the loser, restated; the agent's later word on the survivor stands over its earlier one on the loser;
  // a due reference from the loser to the survivor is dropped from the copy.
  const survivor = await entity("[123] Survivor"), loser = await entity("[123] Loser");
  // Apart by a few milliseconds: a merge compares when each word was said, and PGlite's clock can give two calls one.
  const opOnS = await put("entity", survivor, 1, OP);
  await Bun.sleep(5);
  const botOnL = await put("entity", loser, 2, BOT);
  await Bun.sleep(5);
  const opOnL = await put("entity", loser, 4, OP, { ref: ["entity", survivor], reason: "the merged one" });
  await Bun.sleep(5);
  const botOnS = await put("entity", survivor, 3, BOT);
  const merged = (await db.query<{ r: { ok: boolean; priorities_moved: number } }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [survivor, loser])).rows[0].r;
  const onS = (await history("entity", survivor)).filter((h) => h.closed_at === null);
  const restated = onS.find((h) => h.maker.name === "[123] op");
  assert(merged.ok === true && merged.priorities_moved === 1 && onS.length === 2
         && restated?.level === 4 && restated?.reason === "the merged one" && restated?.due_ref === null && restated?.asserted_at === opOnL.asserted_at
         && (await row(opOnL.id)).close_reason === "replaced" && (await row(opOnL.id)).closed_by === restated?.id
         && (await row(opOnS.id)).close_reason === "replaced" && (await row(opOnS.id)).closed_by === restated?.id
         && (await row(botOnL.id)).close_reason === "replaced" && (await row(botOnL.id)).closed_by === botOnS.id && (await row(botOnS.id)).close_reason === null
         && (await history("entity", loser)).every((h) => h.close_reason === "replaced") && await current("entity", survivor) === 4 && await drift() === 0,
    `a merge restates the operator's later statement on the loser on the survivor (level, reason, asserted_at kept, its due reference to the survivor dropped), closing the loser's and its earlier one on the survivor as replaced by it; the agent's later statement on the survivor stands, its earlier one on the loser replaced by it; priorities_moved 1, no drift (${JSON.stringify(merged)})`);

  // The maker's latest word on the survivor is a clear made after its statement on the loser: the loser's is cleared, and
  // nothing is restated (review pass 1: the merge brought back a level the maker had withdrawn).
  const sClear = await entity("[123] Survivor cleared"), lClear = await entity("[123] Loser cleared");
  const opOnLClear = await put("entity", lClear, 4, OP);
  await Bun.sleep(5);
  await put("entity", sClear, 3, OP);
  await Bun.sleep(5);
  await db.query(`SELECT clear_priority('entity', $1, $2::jsonb)`, [sClear, JSON.stringify(OP)]);
  const mergedClear = (await db.query<{ r: { priorities_moved: number } }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sClear, lClear])).rows[0].r;
  assert(mergedClear.priorities_moved === 0 && (await row(opOnLClear.id)).close_reason === "cleared" && (await row(opOnLClear.id)).closed_by === null
         && (await of("entity", sClear)).level === null && await drift() === 0,
    `where the maker cleared its statement on the survivor after stating one on the loser, the merge clears the loser's and restates nothing (${JSON.stringify(mergedClear)})`);

  // A maker's statement on the survivor made by name before its key had an id is that maker's: the restatement replaces it
  // too, one open statement left (review pass 1: matched by maker_key the merge left two).
  const sName = await entity("[123] Survivor by name"), lName = await entity("[123] Loser by id");
  const byName = (await db.query<{ id: string }>(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
     VALUES ('entity', $1, 1, '[123] op', NULL, 'operator', 'operator', 'write', false, 1, now()) RETURNING id::text`, [sName])).rows[0].id;
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await Bun.sleep(5);
  const onLName = await put("entity", lName, 5, OP);
  await db.query(`SELECT merge_entities($1::uuid, $2::uuid)`, [sName, lName]);
  const openOnSName = (await history("entity", sName)).filter((h) => h.closed_at === null);
  assert(openOnSName.length === 1 && openOnSName[0]?.level === 5 && (await row(byName)).close_reason === "replaced" && (await row(byName)).closed_by === openOnSName[0]?.id
         && (await row(onLName.id)).closed_by === openOnSName[0]?.id && await drift() === 0,
    `the maker's by-name statement on the survivor is its own: the restatement replaces it and the loser's, one open statement left (${openOnSName.map((h) => h.level).join(", ")})`);

  // The other way round: the loser's statement made by name before the key had an id, the survivor's by id — the registry
  // gives the name its id, so the survivor's later one stands and the loser's closes as replaced by it.
  const sId = await entity("[123] Survivor by id"), lByName = await entity("[123] Loser by name");
  const loserByName = (await db.query<{ id: string }>(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
     VALUES ('entity', $1, 5, '[123] op', NULL, 'operator', 'operator', 'write', false, 1, now()) RETURNING id::text`, [lByName])).rows[0].id;
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await Bun.sleep(5);  // the times are what a merge compares, and PGlite's clock can give two calls one millisecond
  const onSId = await put("entity", sId, 2, OP);
  const mergedByName = (await db.query<{ r: { priorities_moved: number } }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sId, lByName])).rows[0].r;
  assert(mergedByName.priorities_moved === 0 && (await row(loserByName)).close_reason === "replaced" && (await row(loserByName)).closed_by === onSId.id
         && (await history("entity", sId)).filter((h) => h.closed_at === null).length === 1 && await drift() === 0,
    `a loser's by-name statement is the maker whose id the registry gives that name: its later statement on the survivor stands, the loser's replaced by it (${JSON.stringify(mergedByName)})`);

  // Two merges in turn: the maker's level on the second loser, said later than its level on the first, replaces the first's
  // restatement (review pass 2: by seq, the restatement read as the later word).
  const sTwo = await entity("[123] Survivor of two"), l0 = await entity("[123] First loser"), l1 = await entity("[123] Second loser");
  await put("entity", l0, 2, OP); await Bun.sleep(5); await put("entity", l1, 5, OP);
  await db.query(`SELECT merge_entities($1::uuid, $2::uuid)`, [sTwo, l0]);
  await db.query(`SELECT merge_entities($1::uuid, $2::uuid)`, [sTwo, l1]);
  const openOnTwo = (await history("entity", sTwo)).filter((h) => h.closed_at === null);
  assert(openOnTwo.length === 1 && openOnTwo[0]?.level === 5 && await drift() === 0,
    `two merges in turn leave the maker's later word, 5 from the second loser, on the survivor, not the first loser's restated 2 (${openOnTwo.map((h) => h.level).join(", ")})`);

  // A clear counts from when it was made: the maker stated on the survivor, then on the loser, then cleared the survivor —
  // the clear is its latest word, so the loser's is cleared too.
  const sLate = await entity("[123] Survivor cleared late"), lLate = await entity("[123] Loser before the clear");
  // Apart by a few milliseconds: the times are what is compared, and PGlite's clock can give two calls one millisecond.
  await put("entity", sLate, 3, OP);
  await Bun.sleep(5);
  const onLLate = await put("entity", lLate, 4, OP);
  await Bun.sleep(5);
  await db.query(`SELECT clear_priority('entity', $1, $2::jsonb)`, [sLate, JSON.stringify(OP)]);
  const mergedLate = (await db.query<{ r: { priorities_moved: number } }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sLate, lLate])).rows[0].r;
  assert(mergedLate.priorities_moved === 0 && (await row(onLLate.id)).close_reason === "cleared" && (await of("entity", sLate)).level === null,
    `a clear on the survivor made after the maker's statement on the loser clears it, though the statement it cleared was older (${JSON.stringify(mergedLate)})`);

  // A maker's by-name and by-id statements on the loser are restated in turn, the later replacing the earlier:
  // priorities_moved counts the one left standing (review pass 5).
  const sPair = await entity("[123] Survivor of a pair"), lPair = await entity("[123] Loser with a pair");
  await db.query(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
     VALUES ('entity', $1, 2, '[123] op', NULL, 'operator', 'operator', 'write', false, 1, now())`, [lPair]);
  // Both raw: assert_priority would close the by-name one as the key's own.
  await Bun.sleep(5);
  await db.query(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
     VALUES ('entity', $1, 4, '[123] op', (SELECT canonical_agent_id FROM ob1_agents WHERE label = '[123] op'), 'operator', 'operator', 'write', false, 1, now())`, [lPair]);
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  const pairOpen = (await history("entity", lPair)).filter((h) => h.closed_at === null).length;
  const mergedPair = (await db.query<{ r: { priorities_moved: number } }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sPair, lPair])).rows[0].r;
  const openOnPair = (await history("entity", sPair)).filter((h) => h.closed_at === null);
  assert(pairOpen === 2 && mergedPair.priorities_moved === 1 && openOnPair.length === 1 && openOnPair[0]?.level === 4 && await drift() === 0,
    `a maker's by-name and by-id statements on the loser leave one restatement on the survivor, the later, and priorities_moved says one (${JSON.stringify(mergedPair)})`);

  // A role that may close but not restate (no INSERT on the assertions) merges as before; the delete's trigger closes the
  // loser's as deleted.
  const NOINSERT = "ob1_test_no_insert";
  await db.exec(`CREATE ROLE ${NOINSERT} NOLOGIN`);
  for (const st of [`GRANT USAGE ON SCHEMA public TO ${NOINSERT}`, ...grantStatements(NOINSERT, { groups: ["capture", "extraction"] })]) await db.exec(st);
  const sNo = await entity("[123] Survivor no insert"), lNo = await entity("[123] Loser no insert");
  const onLNo = await put("entity", lNo, 3, OP);
  let noInsertMerge = "";
  try {
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${NOINSERT}`);
      noInsertMerge = JSON.stringify((await tx.query<{ r: { ok: boolean; priorities_moved: number } }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sNo, lNo])).rows[0].r);
    });
  } catch (e) { noInsertMerge = `raised: ${(e as Error).message.split("\n")[0]}`; }
  assert(/"ok":true/.test(noInsertMerge) && /"priorities_moved":0/.test(noInsertMerge) && (await row(onLNo.id)).close_reason === "deleted" && await drift() === 0,
    `a role holding the extraction group's grants, which close but do not write, merges as before; the loser's statement closes as deleted (${noInsertMerge})`);

  // A role holding the priority and extraction groups but no SELECT on the registry merges as before (review pass 2: the
  // maker's id is read from ob1_agents, which the gate did not ask).
  const NOREG = "ob1_test_no_registry";
  await db.exec(`CREATE ROLE ${NOREG} NOLOGIN`);
  for (const st of [`GRANT USAGE ON SCHEMA public TO ${NOREG}`, ...grantStatements(NOREG, { groups: ["extraction", "priority"] })]) await db.exec(st);
  const sReg = await entity("[123] Survivor no registry"), lReg = await entity("[123] Loser no registry");
  const onLReg = await put("entity", lReg, 3, OP);
  let noRegMerge = "";
  try {
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${NOREG}`);
      noRegMerge = JSON.stringify((await tx.query<{ r: { ok: boolean; priorities_moved: number } }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sReg, lReg])).rows[0].r);
    });
  } catch (e) { noRegMerge = `raised: ${(e as Error).message.split("\n")[0]}`; }
  assert(/"ok":true/.test(noRegMerge) && /"priorities_moved":0/.test(noRegMerge) && (await row(onLReg.id)).close_reason === "deleted",
    `a role without SELECT on the registry merges as before, its loser's statement closed as deleted (${noRegMerge})`);
  await db.exec(`DROP OWNED BY ${NOREG}; DROP ROLE ${NOREG}`);

  // A delete under REPEATABLE READ skips, as every priority writer refuses one there, and leaves its statement for the sweep.
  const rr = await thoughtAs("[123] deleted under repeatable read");
  const onRR = await put("thought", rr, 2, OP);
  await db.transaction(async (tx) => {
    await tx.exec(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
    await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[123] op" })]);
    await tx.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [rr]);
  });
  const rrLeft = (await row(onRR.id)).close_reason;
  await db.query(`SELECT * FROM ob1_close_orphan_priorities()`);
  assert(rrLeft === null && (await row(onRR.id)).close_reason === "deleted",
    `a delete under REPEATABLE READ goes through, its statement left open, and the sweep closes it (${rrLeft})`);

  // A merge under REPEATABLE READ restates nothing, as the writers refuse a transaction there (review pass 3); its delete's
  // trigger skips too, and the sweep closes the loser's statement as deleted.
  const sRR = await entity("[123] Survivor repeatable read"), lRR = await entity("[123] Loser repeatable read");
  const onLRR = await put("entity", lRR, 4, OP);
  let rrMerge = "";
  await db.transaction(async (tx) => {
    await tx.exec(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
    rrMerge = JSON.stringify((await tx.query<{ r: { priorities_moved: number } }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sRR, lRR])).rows[0].r);
  });
  const rrLeftOpen = (await row(onLRR.id)).close_reason;
  await db.query(`SELECT * FROM ob1_close_orphan_priorities()`);
  assert(/"priorities_moved":0/.test(rrMerge) && rrLeftOpen === null && (await row(onLRR.id)).close_reason === "deleted" && (await of("entity", sRR)).level === null,
    `a merge under REPEATABLE READ goes through restating nothing; the loser's statement is left open, and the sweep closes it as deleted (${rrMerge})`);

  // The extraction group's own prune closes an entity's statements: its grants are what closing takes.
  const prunedByWorker = await entity("[123] pruned by the worker");
  const onWorker = await put("entity", prunedByWorker, 2, OP);
  let workerDelete = "";
  try {
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${NOINSERT}`);
      await tx.query(`DELETE FROM ob1_entities WHERE id = $1::uuid`, [prunedByWorker]);
      workerDelete = "deleted";
    });
  } catch (e) { workerDelete = `raised: ${(e as Error).message.split("\n")[0]}`; }
  assert(workerDelete === "deleted" && (await row(onWorker.id)).close_reason === "deleted" && await current("entity", prunedByWorker) === null && await drift() === 0,
    `an extraction-group role's prune of an entity closes its statement in the trigger (${workerDelete})`);
  await db.exec(`DROP OWNED BY ${NOINSERT}; DROP ROLE ${NOINSERT}`);

  // The carry: a role holding DELETE on ob1_entities before 136 is granted what closing takes by it.
  const OLDX = "ob1_test_extraction_old";
  await db.exec(`CREATE ROLE ${OLDX} NOLOGIN; GRANT DELETE ON ob1_entities TO ${OLDX}`);
  const heldX = async () => (await db.query<{ g: boolean }>(`SELECT has_table_privilege('${OLDX}', 'priority_assertions', 'UPDATE') AND has_table_privilege('${OLDX}', 'priority_current', 'DELETE') AS g`)).rows[0].g;
  const xBefore = await heldX();
  await reapply(file.slice(0, 4));
  const xAfter = await heldX();
  assert(!xBefore && xAfter, `a role holding DELETE on ob1_entities before 136 is granted UPDATE on the assertions and the projection's writes by it (${xBefore} → ${xAfter})`);
  await db.exec(`DROP OWNED BY ${OLDX}; DROP ROLE ${OLDX}`);

  // A role without the priority grants deletes as before; its delete leaves the statement open, and the sweep closes it.
  const ROLE = "ob1_test_no_priority";
  await db.exec(`CREATE ROLE ${ROLE} NOLOGIN`);
  for (const st of [`GRANT USAGE ON SCHEMA public TO ${ROLE}`, ...grantStatements(ROLE, { groups: ["capture", "server"] })]) await db.exec(st);
  const leftOpen = await thoughtAs("[123] deleted by a role without the priority grants");
  const leftStatement = await put("thought", leftOpen, 2, OP);
  let roleDelete = "";
  try {
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${ROLE}`);
      roleDelete = JSON.stringify((await tx.query<{ r: { ok: boolean } }>(`SELECT delete_thought($1::uuid, $2::jsonb) AS r`, [leftOpen, JSON.stringify({ name: "[123] op" })])).rows[0].r.ok);
    });
  } catch (e) { roleDelete = `raised: ${(e as Error).message.split("\n")[0]}`; }
  const stillOpen = (await row(leftStatement.id)).close_reason;
  const swept = (await db.query<{ thoughts_closed: number; entities_closed: number }>(`SELECT * FROM ob1_close_orphan_priorities()`)).rows[0];
  const sweptAgain = (await db.query<{ thoughts_closed: number; entities_closed: number }>(`SELECT * FROM ob1_close_orphan_priorities()`)).rows[0];
  assert(roleDelete === "true" && stillOpen === null && swept.thoughts_closed === 1 && swept.entities_closed === 0 && (await row(leftStatement.id)).close_reason === "deleted"
         && sweptAgain.thoughts_closed === 0 && sweptAgain.entities_closed === 0 && await drift() === 0,
    `a role granted capture and server alone deletes a thought as before, its statement left open; the sweep closes it as deleted, and a second finds nothing (${roleDelete}, ${JSON.stringify(swept)})`);
  await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);

  // A role that may read the statements but not close them (SELECT alone on the assertions) deletes as before too: the
  // full check, past the cheap one, skips it (review pass 3).
  const READER = "ob1_test_priority_reader";
  await db.exec(`CREATE ROLE ${READER} NOLOGIN`);
  for (const st of [`GRANT USAGE ON SCHEMA public TO ${READER}`, ...grantStatements(READER, { groups: ["capture", "server"] }), `GRANT SELECT ON priority_assertions TO ${READER}`]) await db.exec(st);
  const readerGone = await thoughtAs("[123] deleted by a role that reads priorities");
  const onReaderGone = await put("thought", readerGone, 2, OP);
  let readerDelete = "";
  try {
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${READER}`);
      readerDelete = JSON.stringify((await tx.query<{ r: { ok: boolean } }>(`SELECT delete_thought($1::uuid, $2::jsonb) AS r`, [readerGone, JSON.stringify({ name: "[123] op" })])).rows[0].r.ok);
    });
  } catch (e) { readerDelete = `raised: ${(e as Error).message.split("\n")[0]}`; }
  const readerLeft = (await row(onReaderGone.id)).close_reason;
  await db.query(`SELECT * FROM ob1_close_orphan_priorities()`);
  assert(readerDelete === "true" && readerLeft === null && (await row(onReaderGone.id)).close_reason === "deleted",
    `a role reading the statements but unable to close them deletes as before, its statement left for the sweep (${readerDelete})`);
  await db.exec(`DROP OWNED BY ${READER}; DROP ROLE ${READER}`);

  // The CHECK: `deleted` closes with no closed_by; any other reason refused.
  const still = await thoughtAs("[123] a note that stays");
  const kept = await put("thought", still, 2, OP);
  const checks = [
    await failure(`UPDATE priority_assertions SET closed_at = now(), close_reason = 'deleted', closed_by = gen_random_uuid() WHERE id = $1::uuid`, [kept.id]),
    await failure(`UPDATE priority_assertions SET closed_at = now(), close_reason = 'forgotten' WHERE id = $1::uuid`, [kept.id]),
  ];
  assert(checks.every((c) => c === "23514") && (await row(kept.id)).close_reason === null,
    `the CHECK holds closed_by to replaced alone, and refuses any reason but replaced, cleared and deleted (${checks.join(", ")})`);

  // On upgrade: statements on items gone before 136 (written raw, as 116's writers left them) close; a re-apply then
  // closes nothing more.
  const raw = async (kind: string, key: string) =>
    (await db.query<{ id: string }>(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_source, tier, asserted_at)
       VALUES ($1, $2, 2, '[123] raw', false, 4, now()) RETURNING id::text`, [kind, key])).rows[0].id;
  const orphans = [await raw("thought", "11111111-2222-4333-8444-555555555121"), await raw("entity", "11111111-2222-4333-8444-555555555122"), await raw("thought", "not-a-uuid-121")];
  const living = await raw("thought", still);
  const upper = await raw("thought", still.toUpperCase());
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await reapply(file.slice(0, 4));
  const reasons = await Promise.all(orphans.map(async (id) => (await row(id)).close_reason));
  const closedCount = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM priority_assertions WHERE closed_at IS NOT NULL`)).rows[0].n;
  const before = await closedCount();
  await reapply(file.slice(0, 4));
  assert(reasons.every((r) => r === "deleted") && (await row(living)).close_reason === null && (await row(upper)).close_reason === null && (await row(kept.id)).close_reason === null
         && await closedCount() === before && await drift() === 0,
    `on upgrade the statements on a thought and an entity gone before 136, and on a thought key that is no uuid, close as deleted; a living thought's stay open, keyed in upper case too; a re-apply closes nothing more (${reasons.join(", ")})`);
  // The re-applies above put 136's merge_entities back over 141's.
  await restoreShipped("merge_entities");
}

console.log("\n[124] Migration 137: within one level the agenda puts the item that unblocks more first — after the sooner due time and before kind and key, under both orders, so a Medium blocking 50 open items leads Mediums blocking 6 and 3 whose keys sort first, and of two at 2.1 the one blocking 2 leads the one blocking 1; no score moves, so a Low blocking 50 stays below a Medium blocking none; the due order breaks a tie on the moment by the count too; 129's body re-applied puts key order back; the shape; a re-apply a no-op (SMD-4264)");
{
  const file = files.find((f) => /^\d{3}_agenda_unblocks_order\.sql$/.test(f)) ?? "no NNN_agenda_unblocks_order.sql";
  const the129 = files.find((f) => /^\d{3}_agenda_order\.sql$/.test(f)) ?? "no NNN_agenda_order.sql";
  // [117] re-applied 129's ten-argument agenda: put this file's back first.
  await reapply(file.slice(0, 4));
  const P = "Agenda [124]";
  const NOW = "2027-03-10T15:00:00Z";
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('ag124-op', 'operator')`);
  const OP = { name: "ag124-op", scope: "write" };
  type Ag = { items: { key: string; effective: number; unblocks: number }[]; total: number; left_out: { blocked: number } };
  const ticket = async (issue: string, blockedBy: string[] = []) => {
    const content = `${issue} — [124] ${issue}\nbody`;
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "ag124-op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, $2::jsonb) RETURNING id`,
        [content, JSON.stringify({ source: "linear", issue, status: "Backlog", status_type: "backlog", project: P, labels: [], linear_updated_at: "2027-03-01T00:00:00Z" })])).rows[0].id;
    });
    await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'text/markdown')`, [id, issue, content]);
    if (blockedBy.length) {
      await db.query(`SELECT record_source_links($1::uuid, 'linear', $2::text::jsonb)`, [id, JSON.stringify(blockedBy.map((target) => ({ relation: "blocked_by", target })))]);
    }
  };
  const put = (issue: string, level: number, due: string | null = null) =>
    db.query(`SELECT assert_priority('ticket', $1, $2::int, $3::timestamptz, NULL, NULL, NULL, NULL, false, $4::jsonb)`, [issue, level, due, JSON.stringify(OP)]);
  // Each blocker, then the open tickets it blocks (blocked_by on theirs). UB-6 blocks the same 50 as UB-2.
  const blocks: [string, number][] = [["UB-1", 3], ["UB-2", 50], ["UB-3", 6], ["UB-4", 1], ["UB-5", 2], ["UB-7", 0], ["UB-8", 3], ["UB-9", 5]];
  for (const [b, n] of blocks) {
    await ticket(b);
    for (let i = 1; i <= n; i++) await ticket(`${b}0${String(i).padStart(2, "0")}`, b === "UB-2" ? ["UB-2", "UB-6"] : [b]);
  }
  await ticket("UB-6");
  // Mediums with no date, but UB-8 and UB-9, due at one moment; UB-6 a Low. The blocked tickets state nothing.
  for (const b of ["UB-1", "UB-2", "UB-3", "UB-4", "UB-5", "UB-7"]) await put(b, 2);
  await put("UB-8", 2, "2027-03-20T00:00:00Z"); await put("UB-9", 2, "2027-03-20T00:00:00Z");
  await put("UB-6", 1);
  const scope = JSON.stringify({ project: P });
  const ten = async (order: string) =>
    (await db.query<{ a: Ag }>(`SELECT agenda($1::jsonb, NULL, 100, false, false, false, NULL, $2::timestamptz, false, $3) AS a`, [scope, NOW, order])).rows[0].a;
  const nine = async () => (await db.query<{ a: Ag }>(`SELECT agenda($1::jsonb, NULL, 100, false, false, false, NULL, $2::timestamptz, false) AS a`, [scope, NOW])).rows[0].a;
  const keys = (a: Ag) => a.items.map((i) => `${i.key.slice(3)}:${i.effective}:${i.unblocks}`).join(" ");

  // The shape: the ten-argument agenda's body orders by the count before kind and key, and its comment says so,
  // naming 137; still plpgsql, STABLE, no argument defaulted.
  const fn = (await db.query<{ src: string; c: string | null; l: string; v: string; d: string }>(
    `SELECT p.prosrc AS src, obj_description(p.oid, 'pg_proc') AS c, l.lanname AS l, p.provolatile::text AS v, pg_get_function_arguments(p.oid) AS d
       FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
      WHERE s.nspname = 'public' AND p.proname = 'agenda' AND p.pronargs = 10`)).rows[0];
  assert(/\(k\.s->>'due_at'\)::timestamptz ASC NULLS LAST,\s+COALESCE\(\(k\.s->>'unblocks'\)::int, 0\) DESC,\s+k\.c->>'kind', k\.c->>'key'\) AS rank/.test(fn.src)
      && /then the sooner due time, then the more open items it unblocks \(122's count, to its cap\), then kind and key/.test(fn.c ?? "")
      && /each tie by effective, then the more it unblocks, then kind and key/.test(fn.c ?? "") && /129 \(SMD-4192\) and 137 \(SMD-4264\)/.test(fn.c ?? "")
      && fn.l === "plpgsql" && fn.v === "s" && !/DEFAULT/.test(fn.d),
    `the ten-argument agenda orders by the unblocks count after the due time and before kind and key, its comment saying so for 137; plpgsql, STABLE, nothing defaulted (${fn.l}:${fn.v}; ${(fn.c ?? "").slice(-90)})`);

  // priority: the two dated Mediums first (the sooner due time comes before the count: both 2.2, one moment, UB-9
  // blocking 5 before UB-8 blocking 3); then the undated at 2.2 by the count, 50, 6, 3, where key order put UB-1
  // first; then the two at 2.1, the one blocking 2 first; then the Medium blocking none (2); the Low blocking 50 last
  // (1.2), as no score moved. The blocked tickets are left out.
  const expected = "9:2.2:5 8:2.2:3 2:2.2:50 3:2.2:6 1:2.2:3 5:2.1:2 4:2.1:1 7:2:0 6:1.2:50";
  const byPriority = await ten("priority"), byNine = await nine();
  assert(keys(byPriority) === expected && keys(byNine) === expected && byPriority.total === 9 && byPriority.left_out.blocked === 70,
    `within one level the more an item unblocks, the sooner it comes, after the due time and before the key; a Low blocking 50 stays below a Medium blocking none; a nine-argument call the same (${keys(byPriority)} | ${keys(byNine)} | ${byPriority.total}, ${byPriority.left_out.blocked} blocked)`);

  // due: the dated two first, a tie on the moment and on effective broken by the count; the undated after, as priority.
  const byDue = await ten("due");
  assert(keys(byDue) === expected,
    `under due a tie on the moment and on effective goes to the one unblocking more, the undated after in priority's order (${keys(byDue)})`);

  // 129's body re-applied: key order again among the ties (the mechanism's own mutant, held here). Then 137's back.
  await reapply(the129.slice(0, 4));
  const keyOrder = keys(await ten("priority"));
  await reapply(file.slice(0, 4));
  assert(keyOrder === "8:2.2:3 9:2.2:5 1:2.2:3 2:2.2:50 3:2.2:6 4:2.1:1 5:2.1:2 7:2:0 6:1.2:50" && keys(await ten("priority")) === expected,
    `129's order put the ties in key order, the item blocking 50 behind those blocking 3 and 6; 137 re-applied puts the count first again (${keyOrder})`);

  // A re-apply is a no-op: the same reads.
  await reapply(file.slice(0, 4));
  assert(keys(await ten("priority")) === expected && keys(await ten("due")) === expected, "a re-apply is a no-op: the same reads under both orders");
}

console.log("\n[125] Migration 138: a priority write names every statement it closed and the item it was asked about — a clear naming a ticket that closes the key's statements on the ticket and its row lists both, newest first, each on its own item, and names the ticket as 116 keys it; a set closing two lists both, replaced the newest of them, each closed by the new statement; one closed, a list of one; none, []; unchanged and nothing to clear name the item and close none; a refusal names the item and closes none; a statement of the pool another key holds untouched and unlisted; ob1_priority_closed_json's order and its empty list; a re-apply a no-op (SMD-4238)");
{
  type Assertion = { id: string; item: { kind: string; key: string }; level: number; maker: { name: string }; closed_at: string | null; close_reason: string | null; closed_by: string | null };
  type Answer = { outcome: string; code: string | null; assertion: Assertion | null; replaced?: Assertion | null; winner: Assertion | null; item?: { kind: string; key: string }; closed?: Assertion[] };
  const file = files.find((f) => /^\d{3}_priority_replies_name_every_close\.sql$/.test(f)) ?? "no NNN_priority_replies_name_every_close.sql";
  // Applied again first, as each section's own file is: the rows below hold 138's writers whatever ran before.
  await reapply(file.slice(0, 4));
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[125] op', 'operator'), ('[125] bot', 'agent')`);
  const OP = { name: "[125] op", scope: "write" }, BOT = { name: "[125] bot", scope: "write" }, READER = { name: "[125] op", scope: "read" };
  const thoughtAs = async (content: string, metadata: object | null = null) => {
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[125] op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, $2::jsonb) RETURNING id`, [content, metadata === null ? null : JSON.stringify(metadata)])).rows[0].id;
    });
    return id;
  };
  // A ticket as board-sync writes it: its own row, a linear source row (053). Returns the row's id.
  const ticket = async (issue: string) => {
    const content = `[125] ${issue}`;
    const id = await thoughtAs(content, { source: "linear", issue, status: "Backlog", status_type: "backlog", linear_updated_at: "2027-03-01T00:00:00Z" });
    await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'text/markdown')`, [id, issue, content]);
    return id;
  };
  const put = async (kind: string, key: string, level: number, actor: object) =>
    (await db.query<{ r: Answer }>(`SELECT assert_priority($1, $2, $3, NULL, NULL, NULL, NULL, NULL, false, $4::jsonb) AS r`, [kind, key, level, JSON.stringify(actor)])).rows[0].r;
  const clear = async (kind: string, key: string, actor: object) =>
    (await db.query<{ r: Answer }>(`SELECT clear_priority($1, $2, $3::jsonb) AS r`, [kind, key, JSON.stringify(actor)])).rows[0].r;
  // A key's statement written raw, as a by-name statement or a row recorded late leaves two open in one pool; spaced so
  // each has its own instant (PGlite's clock can repeat a millisecond).
  const raw = async (kind: string, key: string, level: number, maker: string) => {
    await Bun.sleep(5);
    return (await db.query<{ id: string }>(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
       VALUES ($1, $2, $3, $4, (SELECT canonical_agent_id FROM ob1_agents WHERE label = $4), 'operator', 'operator', 'write', false, 1, now()) RETURNING id::text`, [kind, key, level, maker])).rows[0].id;
  };
  const row = async (id: string) =>
    (await db.query<{ close_reason: string | null; closed_by: string | null }>(`SELECT close_reason, closed_by::text FROM priority_assertions WHERE id = $1::uuid`, [id])).rows[0];
  const ids = (a: Answer) => (a.closed ?? []).map((c) => c.id).join();
  // The item an answer names (jsonb orders an object's keys its own way).
  const named = (a: Answer, kind: string, key: string) => a.item?.kind === kind && a.item?.key === key;
  const items = (a: Answer) => (a.closed ?? []).map((c) => `${c.item.kind}:${c.level}`).join();

  // The shape: the two writers and the new function name 138; the new one STABLE SQL.
  const fns = (await db.query<{ n: string; v: string; l: string; c: string | null }>(
    `SELECT p.proname AS n, p.provolatile AS v, l.lanname AS l, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
      WHERE s.nspname = 'public' AND p.proname IN ('assert_priority', 'clear_priority', 'ob1_priority_closed_json') ORDER BY 1`)).rows;
  assert(fns.length === 3 && fns.every((f) => /[Mm]igration 138 \/ SMD-4238/.test(f.c ?? "")) && fns.find((f) => f.n === "ob1_priority_closed_json")?.v === "s"
         && fns.find((f) => f.n === "ob1_priority_closed_json")?.l === "sql",
    `three functions name 138: the two writers replaced, ob1_priority_closed_json new (STABLE, SQL) (${fns.map((f) => `${f.n}:${f.v}:${f.l}`).join(", ")})`);

  const rowA = await ticket("SMD-9991");
  await ticket("SMD-9992");

  // The ticket's Verify: a key holding statements on both a ticket and its row clears the ticket. Both close, named
  // newest first, each on its own item; the reply names the ticket as asked, keyed as 116 keys it; another key's
  // statement on the row stands, unlisted, and is the winner after.
  const onTicket = await raw("ticket", "SMD-9991", 1, "[125] op");
  const onRow = await raw("thought", rowA, 5, "[125] op");
  const botsRow = await put("thought", rowA, 3, BOT);
  const both = await clear(" Ticket ", " smd-9991 ", OP);
  assert(both.outcome === "cleared" && named(both, "ticket", "SMD-9991") && ids(both) === `${onRow},${onTicket}`
         && items(both) === "thought:5,ticket:1" && both.assertion?.id === onRow && both.closed?.every((c) => c.close_reason === "cleared" && c.closed_at !== null)
         && both.winner?.id === botsRow.assertion?.id && (await row(botsRow.assertion!.id)).close_reason === null,
    `a clear naming the ticket closes the key's statements on the ticket and its row, lists both newest first on their own items, names the ticket as 116 keys it; another key's stands, the winner (${both.outcome}; ${JSON.stringify(both.item)}; ${items(both)})`);

  // A set closing two: both listed newest first, `replaced` the newest, each closed by the new statement.
  const t2 = await raw("ticket", "SMD-9991", 2, "[125] op");
  const r2 = await raw("thought", rowA, 4, "[125] op");
  const setBoth = await put("thought", rowA, 1, OP);
  const newId = setBoth.assertion?.id ?? "";
  assert(setBoth.outcome === "asserted" && named(setBoth, "thought", rowA) && ids(setBoth) === `${r2},${t2}` && setBoth.replaced?.id === r2
         && (await row(t2)).closed_by === newId && (await row(r2)).closed_by === newId && setBoth.closed?.every((c) => c.close_reason === "replaced" && c.closed_by === newId),
    `a set closing the key's statements on the row and the ticket lists both, newest first, replaced the newest, each closed by the new statement (${items(setBoth)})`);

  // One closed: a list of one, the same as `replaced`. None (a first statement): []. The same again: unchanged, [].
  const one = await put("ticket", "SMD-9991", 2, OP);
  const first = await put("ticket", "SMD-9992", 3, OP);
  const same = await put("ticket", "SMD-9992", 3, OP);
  assert(one.outcome === "asserted" && ids(one) === newId && one.replaced?.id === newId && named(one, "ticket", "SMD-9991")
         && first.outcome === "asserted" && JSON.stringify(first.closed) === "[]" && first.replaced === null
         && same.outcome === "unchanged" && JSON.stringify(same.closed) === "[]" && named(same, "ticket", "SMD-9992"),
    `one closed is a list of one, the replaced statement; a first statement closes none ([]); the same again is unchanged and closes none, naming the item (${ids(one)} | ${JSON.stringify(first.closed)} | ${same.outcome})`);

  // A single clear: a list of one, the assertion. Nothing to clear: [], the item named, the winner the pool's (on the row).
  const clearOne = await clear("ticket", "SMD-9991", OP);
  const nothing = await clear("ticket", "SMD-9991", OP);
  assert(clearOne.outcome === "cleared" && ids(clearOne) === one.assertion?.id && clearOne.assertion?.id === one.assertion?.id
         && nothing.outcome === "nothing_to_clear" && JSON.stringify(nothing.closed) === "[]" && named(nothing, "ticket", "SMD-9991")
         && nothing.winner?.item.kind === "thought" && nothing.winner?.id === botsRow.assertion?.id,
    `a single clear lists the one it closed; nothing to clear lists none and names the ticket, the winner the pool's on its row (${nothing.outcome}; winner on ${nothing.winner?.item.kind})`);

  // A refusal names the item and closes none: a read-only envelope (both writers), and an item the brain does not hold.
  const roSet = await put("ticket", "smd-9991", 2, READER);
  const roClear = await clear("ticket", "smd-9991", READER);
  const missing = await put("ticket", "SMD-9993", 2, OP);
  // Every other refusal site too (review pass 4): a capture key on a ticket (ITEM_NOT_YOURS), and a due reference to
  // a thought the brain does not hold (ITEM_NOT_FOUND after the item's own check).
  const notYours = await put("ticket", "SMD-9991", 2, { name: "[125] op", scope: "capture" });
  const noRef = (await db.query<{ r: Answer }>(`SELECT assert_priority('ticket', 'SMD-9991', 2, NULL, NULL, 'thought', '11111111-2222-4333-8444-555555555124', NULL, false, $1::jsonb) AS r`,
    [JSON.stringify(OP)])).rows[0].r;
  assert(notYours.code === "ITEM_NOT_YOURS" && noRef.code === "ITEM_NOT_FOUND" && [notYours, noRef].every((a) => JSON.stringify(a.closed) === "[]" && named(a, "ticket", "SMD-9991")),
    `a capture key's refusal and a missing due reference's name the item and close none (${notYours.code}, ${noRef.code})`);
  assert(roSet.code === "READ_ONLY_KEY" && roClear.code === "READ_ONLY_KEY" && missing.code === "ITEM_NOT_FOUND"
         && [roSet, roClear, missing].every((a) => JSON.stringify(a.closed) === "[]")
         && named(roSet, "ticket", "SMD-9991") && named(roClear, "ticket", "SMD-9991")
         && named(missing, "ticket", "SMD-9993"),
    `a refusal, read-only on either writer or an item not held, names the item as 116 keys it and closes none (${roSet.code}, ${roClear.code}, ${missing.code})`);

  // ob1_priority_closed_json: newest first by seq whatever the ids' order; [] for none and for NULL.
  const order = (await db.query<{ r: Assertion[] }>(`SELECT ob1_priority_closed_json(ARRAY[$1, $2, $3]::uuid[]) AS r`, [onTicket, t2, onRow])).rows[0].r.map((a) => a.id).join();
  const empty = (await db.query<{ a: unknown; b: unknown }>(`SELECT ob1_priority_closed_json('{}'::uuid[]) AS a, ob1_priority_closed_json(NULL) AS b`)).rows[0];
  assert(order === `${t2},${onRow},${onTicket}` && JSON.stringify(empty.a) === "[]" && JSON.stringify(empty.b) === "[]",
    `ob1_priority_closed_json lists newest first whatever the ids' order, and [] for none or NULL (${order === `${t2},${onRow},${onTicket}`}, ${JSON.stringify(empty)})`);

  // A re-apply is a no-op: the writers answer as before.
  await reapply(file.slice(0, 4));
  const again = await put("ticket", "SMD-9992", 4, OP);
  assert(again.outcome === "asserted" && ids(again) === first.assertion?.id && named(again, "ticket", "SMD-9992"),
    `a re-apply is a no-op: the writers answer with the item and the closed list (${again.outcome})`);
}

console.log("\n[126] Migration 140: the per-holder cap on live work claims, operator-settable — work_claim_cap_settings one standing row at most, history after (an UPDATE but its end, a DELETE and a TRUNCATE refused); ob1_work_claim_cap_builtin() 50; ob1_work_claim_cap_refusal at the range's edges; ob1_work_claim_cap() the builtin under the standing setting; set_work_claim_cap an operator key's alone, by its agent id, refusing a bad cap, writing nothing for the cap standing, NULL clearing; claim_work refusing a NEW claim past the holder's cap CLAIM_LIMIT, counting live claims by agent id or by name, a renewal and a lapsed claim exempt, a release freeing a slot; a stored cap the refusal names failing every new claim 22000 while a renewal is still taken, work_claim_cap_setting() saying it without raising; claim_work 140's body, which 152 carries with the renewal count (SMD-4540); a re-apply a no-op (SMD-3606)");
{
  const file = files.find((f) => /^\d{3}_work_claim_cap\.sql$/.test(f)) ?? "no NNN_work_claim_cap.sql";
  // [103] re-applies 115's claim_work for its idempotency check, then restores the last definer's (SMD-3778): 152, carrying
  // 140's body with the renewal count (SMD-4540). This restore is the backstop so this section holds it.
  await restoreShipped("claim_work");
  type Claim = { id: string; issue: string; holder: string; holder_agent_id: string | null; state: string; expires_at: string };
  type Answer = { outcome: string; code: string | null; message: string | null; claim: Claim | null; held_by: Claim[]; token: string | null; cap?: number; held?: number };
  const failure = async (sql: string, params: unknown[] = []) => {
    try { await db.query(sql, params); return "taken"; } catch (e) { return `${String((e as { code?: string }).code ?? "?")} ${String((e as Error).message).split("\n")[0]}`; }
  };
  const ans = async (sql: string, params: unknown[]): Promise<Answer> => {
    try { return (await db.query<{ r: Answer }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, code: null, message: null, claim: null, held_by: [], token: null }; }
  };
  const claim = (issue: string, actor: object | null, token: string | null = null, lease = 14400) =>
    ans(`SELECT claim_work($1, NULL, NULL, $3, $2, $4::jsonb) AS r`, [issue, token, lease, actor === null ? null : JSON.stringify(actor)]);
  const release = (id: string, token: string, actor: object) =>
    ans(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb) AS r`, [id, token, JSON.stringify(actor)]);
  const setCap = async (cap: number | null, actor: unknown) => (await one<{ r: Record<string, unknown> }>(`SELECT set_work_claim_cap($1, $2::jsonb) AS r`, [cap, actor === null ? null : JSON.stringify(actor)])).r;
  const capNow = async () => Number((await one<{ c: number }>(`SELECT ob1_work_claim_cap() AS c`)).c);
  const settingNow = async () => (await one<{ r: Record<string, unknown> }>(`SELECT work_claim_cap_setting() AS r`)).r;
  const refusal = async (c: number | null) => (await one<{ r: string | null }>(`SELECT ob1_work_claim_cap_refusal($1) AS r`, [c])).r;
  // Both columns back by five hours (over the default four-hour lease), so the claim has lapsed (expires_at < now) while the lease interval, which work_claims_lease checks positive, stands (as [103]'s age does).
  const age = (id: string) => db.query(`UPDATE work_claims SET claimed_at = claimed_at - interval '5 hours', expires_at = expires_at - interval '5 hours' WHERE id = $1::uuid`, [id]);
  const liveFor = async (name: string) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM work_claims WHERE holder_name = $1 AND released_at IS NULL AND expires_at > now()`, [name])).n;
  const rows = async () => q<{ id: string; cap: number; set_by: string; ended_by: string | null; standing: boolean }>(
    `SELECT id::text AS id, cap, set_by, ended_by, ended_at IS NULL AS standing FROM work_claim_cap_settings ORDER BY id`);

  await db.exec(`SELECT set_agent_kind('[126] op', 'operator'); SELECT set_agent_kind('[126] h', 'agent'); SELECT set_agent_kind('[126] h2', 'agent'); INSERT INTO ob1_agents (label) VALUES ('[126] plain') ON CONFLICT DO NOTHING`);
  const idOf = async (label: string) => (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).id;
  const OP = { name: "[126] op", agent_id: await idOf("[126] op") };
  const H = { name: "[126] h", agent_id: await idOf("[126] h") };

  // The shape: the table, its key and one-standing index, two triggers; eight functions commented by 140, the reads STABLE,
  // the builtin and refusal IMMUTABLE, the setter, the guard and the lock VOLATILE, none SECURITY DEFINER.
  const cols = (await q<{ c: string }>(`SELECT string_agg(attname || ' ' || format_type(atttypid, atttypmod) || CASE WHEN attnotnull THEN ' not null' ELSE '' END, ', ' ORDER BY attnum) AS c
      FROM pg_attribute WHERE attrelid = 'work_claim_cap_settings'::regclass AND attnum > 0 AND NOT attisdropped`))[0].c;
  const idx = (await one<{ d: string | null }>(`SELECT pg_get_indexdef(to_regclass('work_claim_cap_settings_one_standing')) AS d`)).d ?? "";
  const trig = (await one<{ t: string }>(`SELECT string_agg(tgname || ':' || tgtype::text, ' ' ORDER BY tgname) AS t FROM pg_trigger WHERE tgrelid = 'work_claim_cap_settings'::regclass AND NOT tgisinternal`)).t;
  const FNS = ["ob1_work_claim_cap_builtin()", "ob1_work_claim_cap_refusal(integer)", "ob1_work_claim_cap_settings_guard()", "ob1_work_claim_cap()", "set_work_claim_cap(integer, jsonb)", "work_claim_cap_setting()", "ob1_work_claim_holder_lock(text, uuid)", "ob1_work_claim_holder_live_count(text, uuid, timestamptz)"];
  const fns = await q<{ f: string; v: string; d: boolean; c: string | null }>(
    `SELECT p.oid::regprocedure::text AS f, p.provolatile AS v, p.prosecdef AS d, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = ANY ($1::regprocedure[]) ORDER BY 1`, [FNS]);
  const vol = Object.fromEntries(fns.map((f) => [f.f, f.v]));
  assert(cols === "id bigint not null, cap integer not null, set_by text not null, set_by_agent_id uuid not null, set_at timestamp with time zone not null, ended_at timestamp with time zone, ended_by text, ended_by_agent_id uuid"
         && /UNIQUE INDEX work_claim_cap_settings_one_standing ON public\.work_claim_cap_settings USING btree \(\(true\)\) WHERE \(ended_at IS NULL\)/.test(idx)
         && trig === "work_claim_cap_settings_history:31 work_claim_cap_settings_no_truncate:34"
         && fns.length === 8 && fns.every((f) => !f.d && /[Mm]igration 140 \/ SMD-3606/.test(f.c ?? ""))
         && vol["ob1_work_claim_cap()"] === "s" && vol["work_claim_cap_setting()"] === "s" && vol["ob1_work_claim_holder_live_count(text,uuid,timestamp with time zone)"] === "s"
         && vol["ob1_work_claim_cap_builtin()"] === "i" && vol["ob1_work_claim_cap_refusal(integer)"] === "i"
         && vol["set_work_claim_cap(integer,jsonb)"] === "v" && vol["ob1_work_claim_cap_settings_guard()"] === "v" && vol["ob1_work_claim_holder_lock(text,uuid)"] === "v",
    `the table's columns, its one-standing index, a row trigger before INSERT, UPDATE and DELETE and a statement trigger before TRUNCATE; eight functions commented by 140 with the right volatilities, none SECURITY DEFINER (${cols}; ${trig}; ${fns.map((f) => `${f.f}:${f.v}`).join(", ")})`);

  // No setting: the cap is the built-in 50; the setting says so.
  const none = { c: await capNow(), s: await settingNow(), b: Number((await one<{ b: number }>(`SELECT ob1_work_claim_cap_builtin() AS b`)).b) };
  assert(none.c === 50 && none.b === 50 && none.s.cap === 50 && none.s.source === "builtin" && (await rows()).length === 0,
    `with no setting the cap is the built-in 50, and work_claim_cap_setting() says source builtin (${JSON.stringify(none.s)})`);

  // The refusal at the range's edges: NULL, below 1, above 100000 refused; 1, 50, 100000 taken.
  const probes: [number | null, boolean][] = [[null, true], [0, true], [-5, true], [1, false], [2, false], [50, false], [100000, false], [100001, true], [999999, true]];
  const refs = await Promise.all(probes.map(([c]) => refusal(c)));
  assert(probes.every(([, bad], i) => (refs[i] !== null) === bad) && /a cap is required/.test(refs[0] ?? "") && /a cap below 1 \(0\)/.test(refs[1] ?? "") && /a cap above 100000 \(100001\)/.test(refs[7] ?? ""),
    `ob1_work_claim_cap_refusal refuses NULL, below 1 and above 100000, takes 1, 50 and 100000 (${probes.map(([c], i) => `${c}:${refs[i] === null ? "ok" : "no"}`).join(" ")})`);

  // Who may set: an operator key by its agent id; a name alone, an agent's key, an unclassified key refused saying what it is; no envelope raises; a bad cap BAD_CAP.
  const refusedBy = [await setCap(10, { name: "[126] op" }), await setCap(10, { name: "[126] h", agent_id: H.agent_id }), await setCap(10, { name: "[126] plain", agent_id: await idOf("[126] plain") })];
  const noEnvelope = await failure(`SELECT set_work_claim_cap(10)`);
  const badCap = [await setCap(0, OP), await setCap(100001, OP)];
  assert(refusedBy.every((r) => r.ok === false && r.error === "NOT_OPERATOR") && refusedBy[0].kind === null && /named by its name alone$/.test(String(refusedBy[0].message))
         && refusedBy[1].kind === "agent" && refusedBy[2].kind === null && /is unclassified$/.test(String(refusedBy[2].message))
         && /needs a holder: no actor envelope names one/.test(noEnvelope)
         && badCap.every((r) => r.ok === false && r.error === "BAD_CAP") && /a cap below 1/.test(String(badCap[0].message)) && /a cap above 100000/.test(String(badCap[1].message))
         && (await rows()).length === 0,
    `only an operator key by its agent id sets the cap; a name alone, an agent's and an unclassified key answer NOT_OPERATOR, no envelope raises, a bad cap BAD_CAP, nothing written (${refusedBy.map((r) => `${r.error}:${r.kind}`).join(", ")}; ${noEnvelope.slice(0, 40)})`);

  // Set a low cap, and the cap bites: two claims taken, the third refused CLAIM_LIMIT naming the cap and the count; a
  // renewal of the holder's own claim is exempt even at the cap; a release frees a slot; a lapsed claim does not count.
  const set2 = await setCap(2, OP);
  const setSame = await setCap(2, OP);  // the cap already standing: nothing written, changed false (132's no-op)
  const c1 = await claim("SMD-8601", H);
  const c2 = await claim("SMD-8602", H);
  const c3 = await claim("SMD-8603", H);
  const renewAtCap = await claim("SMD-8601", H, c1.token);  // the holder's own, with its token: renewed, never capped
  assert(set2.ok === true && set2.changed === true && setSame.ok === true && setSame.changed === false && (await rows()).filter((r) => r.standing).length === 1 && (await capNow()) === 2
         && c1.outcome === "claimed" && c2.outcome === "claimed"
         && c3.outcome === "refused" && c3.code === "CLAIM_LIMIT" && c3.cap === 2 && c3.held === 2 && c3.claim === null && c3.token === null
         && /^\[126\] h holds 2 live claims, the cap of 2; release one/.test(c3.message ?? "")
         && renewAtCap.outcome === "renewed",
    `at a cap of 2 the holder's first two claims are taken, the third refused CLAIM_LIMIT naming the cap and the count, and its own renewal is exempt (${c1.outcome}, ${c2.outcome}, ${c3.outcome}:${c3.code}:${c3.cap}/${c3.held}, renew ${renewAtCap.outcome})`);

  const rel = await release(c1.claim!.id, c1.token!, H);
  const c3b = await claim("SMD-8603", H);  // a slot freed by the release
  const c4 = await claim("SMD-8604", H);   // at the cap again
  await age(c2.claim!.id);                  // c2 lapses: it counts as free
  const c4b = await claim("SMD-8604", H);  // c3b + c4b = 2 live, c2 lapsed uncounted
  assert(rel.outcome === "released" && c3b.outcome === "claimed" && c4.outcome === "refused" && c4.code === "CLAIM_LIMIT"
         && c4b.outcome === "claimed" && (await liveFor("[126] h")) === 2,
    `a release frees a slot (the next claim taken), the cap bites again, and a lapsed claim does not count so a new claim is taken (${c3b.outcome}, ${c4.outcome}, ${c4b.outcome})`);

  // The operator raises the cap, and more claims pass; clearing it returns to the built-in 50.
  const raise = await setCap(5, OP);
  const capAtFive = await capNow();
  const more = [await claim("SMD-8605", H), await claim("SMD-8606", H), await claim("SMD-8607", H)];  // 2 live + 3 = 5, then the 6th refused
  const sixth = await claim("SMD-8608", H);
  const cleared = await setCap(null, OP);
  const capAfterClear = await capNow();
  assert(raise.changed === true && capAtFive === 5 && more.filter((r) => r.outcome === "claimed").length === 3 && sixth.code === "CLAIM_LIMIT"
         && cleared.ok === true && cleared.changed === true && capAfterClear === 50 && (await settingNow()).source === "builtin",
    `the operator raises the cap to 5 (three more taken, the sixth refused), and clearing returns to the built-in 50 (${more.map((r) => r.outcome).join(",")}, ${sixth.code}, cleared ${capAfterClear})`);

  // The holder is the agent id when it has one, the name alone when it does not: a name-only key is capped by its name,
  // apart from another name-only key.
  await setCap(1, OP);
  const N1 = { name: "[126] nameonly" }, N2 = { name: "[126] nameonly-two" };
  const n1a = await claim("SMD-8631", N1);
  const n1b = await claim("SMD-8632", N1);  // the same name at the cap of 1: refused
  const n2a = await claim("SMD-8633", N2);  // a different name: its own count
  assert(n1a.outcome === "claimed" && n1a.claim!.holder_agent_id === null && n1b.code === "CLAIM_LIMIT" && n2a.outcome === "claimed",
    `a name-only key is capped by its name, apart from another name-only key (${n1a.outcome}:${n1a.claim?.holder_agent_id}, ${n1b.code}, ${n2a.outcome})`);
  await setCap(null, OP);

  // History: a row changes only to end, once; a DELETE, a TRUNCATE refused; a raw row with a bad cap, a second standing row, a non-operator maker refused; one standing.
  await setCap(7, OP);
  const hist = [
    await failure(`UPDATE work_claim_cap_settings SET cap = 9 WHERE ended_at IS NULL`),
    await failure(`UPDATE work_claim_cap_settings SET ended_by = 'x' WHERE ended_at IS NOT NULL`),
    await failure(`DELETE FROM work_claim_cap_settings WHERE ended_at IS NOT NULL`),
    await failure(`TRUNCATE work_claim_cap_settings`),
    await failure(`INSERT INTO work_claim_cap_settings (cap, set_by, set_by_agent_id, set_at) VALUES (200000, 'x', $1::uuid, now())`, [OP.agent_id]),
    await failure(`INSERT INTO work_claim_cap_settings (cap, set_by, set_by_agent_id, set_at) VALUES (9, 'x', $1::uuid, now())`, [OP.agent_id]),
    await failure(`INSERT INTO work_claim_cap_settings (cap, set_by, set_by_agent_id, set_at) VALUES (9, 'x', gen_random_uuid(), now())`),
    await failure(`INSERT INTO work_claim_cap_settings (cap, set_by, set_by_agent_id, set_at) VALUES (9, 'x', $1::uuid, now())`, [H.agent_id]),
    await failure(`INSERT INTO work_claim_cap_settings (cap, set_by, set_by_agent_id, set_at, ended_at, ended_by, ended_by_agent_id) VALUES (9, 'x', $1::uuid, now(), now(), 'x', $1::uuid)`, [OP.agent_id]),
    await failure(`UPDATE work_claim_cap_settings SET ended_at = now(), ended_by = 'x', ended_by_agent_id = $1::uuid WHERE ended_at IS NULL`, [H.agent_id]),
  ];
  assert(/^23001 work_claim_cap_settings is history: a row changes only to end, once/.test(hist[0]) && /^23001 .* a row changes only to end, once/.test(hist[1])
         && /^23001 work_claim_cap_settings is history: DELETE refused/.test(hist[2]) && /^23001 work_claim_cap_settings is history: TRUNCATE refused/.test(hist[3])
         && /^22023 a cap above 100000/.test(hist[4]) && /^23505 .*work_claim_cap_settings_one_standing/.test(hist[5])
         && /^42501 work_claim_cap_settings: set_by_agent_id \S+ is no key the registry classifies operator$/.test(hist[6]) && /^42501 work_claim_cap_settings: set_by_agent_id /.test(hist[7])
         && /^23001 work_claim_cap_settings: a setting stands when written/.test(hist[8]) && /^42501 work_claim_cap_settings: ended_by_agent_id \S+ is no key the registry classifies operator$/.test(hist[9])
         && (await rows()).filter((r) => r.standing).length === 1,
    `history: an UPDATE of a standing row and of an ended row refused, a DELETE and a TRUNCATE refused; a raw row with a bad cap, a second standing row, an unknown or an agent's maker, one written already ended, and an end by an agent's key all refused; one standing (${hist.map((h) => h.slice(0, 36)).join(" | ")})`);

  // A stored cap the refusal names (the trigger off, as a later migration narrowing the range would leave one): every new
  // claim fails 22000 naming the setting, a renewal is still taken, work_claim_cap_setting() says it without raising; a clear mends it.
  const e1 = await claim("SMD-8611", H, null, 14400);  // a live claim with a token to renew later
  await db.exec(`ALTER TABLE work_claim_cap_settings DISABLE TRIGGER work_claim_cap_settings_history; UPDATE work_claim_cap_settings SET cap = 200000 WHERE ended_at IS NULL; ALTER TABLE work_claim_cap_settings ENABLE TRIGGER work_claim_cap_settings_history`);
  const brokenClaim = await claim("SMD-8612", H);
  const brokenRenew = await claim("SMD-8611", H, e1.token);
  const said = await settingNow();
  const capRaise = await failure(`SELECT ob1_work_claim_cap()`);
  const mend = await setCap(null, OP);
  assert(/^raised: /.test(brokenClaim.outcome) && /the operator's work-claim cap .* is refused/.test(brokenClaim.outcome) && brokenRenew.outcome === "renewed"
         && said.source === "operator" && said.cap === 200000 && /a cap above 100000/.test(String(said.refused))
         && /^22000 /.test(capRaise) && mend.changed === true && (await capNow()) === 50,
    `a stored cap the refusal names fails every new claim 22000 naming it, a renewal is still taken, the setting says it without raising, and a clear mends it (${brokenClaim.outcome.slice(0, 50)}; renew ${brokenRenew.outcome}; ${JSON.stringify(said).slice(0, 70)})`);

  // A re-apply is a no-op: the cap and the reader answer as before. 152 carries this file's claim_work with its renewal
  // count (SMD-4540), so it is the last definer, and is restored after: [137] and later sections hold the counting body.
  await reapply(file.slice(0, 4));
  const bodyCounts = async () => /renewals = renewals \+ 1/.test((await db.query<{ d: string }>(`SELECT pg_get_functiondef('claim_work(text,text,text,integer,text,jsonb)'::regprocedure) AS d`)).rows[0].d);
  const reappliedCounts = await bodyCounts();
  assert((await capNow()) === 50 && !reappliedCounts && (await claim("SMD-8621", H)).outcome === "claimed",
    `a re-apply is a no-op: the built-in cap stands, the database holds this file's claim_work (no renewal count), and a claim is taken (${await capNow()}, counts ${reappliedCounts})`);
  await restoreShipped("claim_work");
  assert(await bodyCounts(), "…and the restore puts 152's counting claim_work back for the sections after");
}

console.log("\n[127] Migration 141: an entity's priority statements follow it — the prunes (record_thought_entities, prune_orphan_entities) spare an entity with an open statement, or one an open statement takes its due time from, a re-extraction naming it again keeping its id, and take it once the statement is cleared; a deliberate DELETE and a forgetting (rebuild_derived, unchanged) still close it as deleted; a role without SELECT on the assertions prunes as before, for the sweep; merge_entities restates each open statement whose due reference names the loser to name the survivor (a reference that would name its own item dropped), counted as priority_refs_moved, nothing for a role that cannot restate or above READ COMMITTED; apply_entity_type_gate's merge moves the retyped entity's statements and references, counting what stands; the shape; a re-apply a no-op (SMD-4241)");
{
  type Assertion = { id: string; item: { kind: string; key: string }; level: number; reason: string | null; due_ref: { kind: string; key: string } | null; asserted_at: string;
    maker: { name: string }; closed_at: string | null; close_reason: string | null; closed_by: string | null };
  type J = Record<string, unknown>;
  const file = files.find((f) => /^\d{3}_entity_priorities_follow\.sql$/.test(f)) ?? "no NNN_entity_priorities_follow.sql";
  await reapply(file.slice(0, 4));
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[127] op', 'operator'), ('[127] bot', 'agent')`);
  const OP = { name: "[127] op", scope: "write" }, BOT = { name: "[127] bot", scope: "write" };
  const thought = async (content: string) => {
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[127] op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content) VALUES ($1) RETURNING id`, [content])).rows[0].id;
    });
    return id;
  };
  const entity = async (name: string, type = "tool") =>
    (await db.query<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ($1, $2, normalize_entity_name($2)) RETURNING id::text`, [type, name])).rows[0].id;
  const idOf = async (type: string, name: string) =>
    (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE entity_type = $1 AND normalized_name = normalize_entity_name($2)`, [type, name])).rows[0]?.id ?? null;
  const exists = async (id: string) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_entities WHERE id = $1::uuid`, [id])).rows[0].n === 1;
  const E = (name: string, type = "tool") => ({ name, type, confidence: 0.9 });
  const rte = async (id: string, ents: unknown[]) =>
    (await db.query<{ r: J }>(`SELECT record_thought_entities($1::uuid, 'extract:m@p126', $2::jsonb, '[]'::jsonb, NULL, NULL) AS r`, [id, JSON.stringify(ents)])).rows[0].r;
  const put = async (kind: string, key: string, level: number, actor: object, o: { ref?: [string, string]; reason?: string } = {}) => {
    const r = (await db.query<{ r: { outcome: string; assertion: Assertion } }>(`SELECT assert_priority($1, $2, $3, NULL, NULL, $4, $5, $6, false, $7::jsonb) AS r`,
      [kind, key, level, o.ref?.[0] ?? null, o.ref?.[1] ?? null, o.reason ?? null, JSON.stringify(actor)])).rows[0].r;
    if (r.outcome !== "asserted") throw new Error(`[127] fixture: assert_priority on ${kind} ${key} answered ${JSON.stringify(r)}`);
    return r.assertion;
  };
  const clear = async (kind: string, key: string, actor: object) => db.query(`SELECT clear_priority($1, $2, $3::jsonb)`, [kind, key, JSON.stringify(actor)]);
  const history = async (kind: string, key: string) => (await db.query<{ r: Assertion[] }>(`SELECT priority_history($1, $2) AS r`, [kind, key])).rows[0].r;
  const open = async (kind: string, key: string) => (await history(kind, key)).filter((h) => h.closed_at === null);
  const row = async (id: string) =>
    (await db.query<{ close_reason: string | null; closed_by: string | null }>(`SELECT close_reason, closed_by::text FROM priority_assertions WHERE id = $1::uuid`, [id])).rows[0];
  const drift = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_priority_projection_drift()`)).rows[0].n;
  const merge = async (s: string, l: string) => (await db.query<{ r: J }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [s, l])).rows[0].r;

  // The shape: two new functions, and the four carried, each naming 141; the partial index.
  const named = (await db.query<{ n: string }>(
    `SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
      WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') ILIKE '%migration 141 / SMD-4241%' ORDER BY 1`)).rows.map((r) => r.n);
  assert(JSON.stringify(named) === JSON.stringify(["apply_entity_type_gate", "merge_entities", "ob1_entity_has_open_priority", "ob1_priority_merge_entity",
                                                   "prune_orphan_entities", "record_thought_entities"]),
    `six functions name 141: two new, four carried, rebuild_derived not among them (${named.join(", ")})`);
  const dueIdx = (await db.query<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'priority_assertions_open_due_ref_idx'`)).rows[0]?.d ?? "";
  assert(/\(due_ref_kind, due_ref_key\) WHERE \(\(closed_at IS NULL\) AND \(due_ref_key IS NOT NULL\)\)/.test(dueIdx),
    `a partial index on the open statements' due references serves the spare test and the merge (${dueIdx})`);

  // The ticket's Verify: an entity with a statement, re-extracted under the same name, keeps its id and its statement.
  const t1 = await thought("[127] Atlas and Borealis ship on Friday");
  await rte(t1, [E("[127] Atlas"), E("[127] Borealis")]);
  const atlas = (await idOf("tool", "[127] Atlas"))!, borealis = (await idOf("tool", "[127] Borealis"))!;
  const onAtlas = await put("entity", atlas, 4, OP, { reason: "the launch" });
  const again = await rte(t1, [E("[127] Atlas"), E("[127] Borealis")]);
  assert(again.ok === true && await idOf("tool", "[127] Atlas") === atlas && (await row(onAtlas.id)).close_reason === null,
    `a re-extraction naming the entity again keeps its id, and its statement stands (${JSON.stringify(again)})`);

  // The thought's next extraction names neither: Borealis, with no statement, is pruned; Atlas, with one, is spared, its
  // statement open and its projection standing.
  const none = await rte(t1, []);
  assert(none.pruned_entities === 1 && !(await exists(borealis)) && await exists(atlas) && (await row(onAtlas.id)).close_reason === null
         && (await open("entity", atlas)).length === 1 && await drift() === 0,
    `record_thought_entities prunes the unmentioned entity without a statement and spares the one with an open statement (${JSON.stringify(none)})`);

  // A later capture naming Atlas finds it, under its id, statement and all.
  const t2 = await thought("[127] Atlas again");
  await rte(t2, [E("[127] Atlas")]);
  assert(await idOf("tool", "[127] Atlas") === atlas && (await open("entity", atlas))[0]?.id === onAtlas.id,
    `a later capture naming the spared entity writes onto it, its statement standing`);

  // Cleared, the next prune touching it takes it.
  await clear("entity", atlas, OP);
  const after = await rte(t2, []);
  assert(after.pruned_entities === 1 && !(await exists(atlas)) && (await row(onAtlas.id)).close_reason === "cleared",
    `once its statement is cleared, the next prune takes the entity (${JSON.stringify(after)})`);

  // rebuild_derived, its input leaving, is a forgetting (SMD-1723's forget_thought, rebuild.ts --gone, whose reason is
  // 'operator: forget'), and spares nothing (the maintainer, review pass 1; review pass 2: whatever the reason says): the
  // walk's prune (a thought whose entities came through the writer, lineage and all) and the fallback's (mentions written
  // raw, no lineage row) both take an entity with a statement, which 136's trigger closes as deleted.
  const walked = await thought("[127] the walk's thought");
  await rte(walked, [E("[127] Walked kept"), E("[127] Walked gone")]);
  const wKept = (await idOf("tool", "[127] Walked kept"))!, wGone = (await idOf("tool", "[127] Walked gone"))!;
  const onWKept = await put("entity", wKept, 3, OP);
  const lineage = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM derivations WHERE artifact_kind = 'entities' AND artifact_id = $1::uuid`, [walked])).rows[0].n;
  await db.query(`SELECT rebuild_derived($1::uuid, 'operator: forget', true, NULL, false, false)`, [walked]);
  const raw = await thought("[127] the fallback's thought");
  const fKept = await entity("[127] Fallback kept"), fGone = await entity("[127] Fallback gone");
  await db.query(`INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key) VALUES ($1::uuid, $2::uuid, 0.9, 'extract:raw'), ($1::uuid, $3::uuid, 0.9, 'extract:raw')`, [raw, fKept, fGone]);
  const onFKept = await put("entity", fKept, 2, OP);
  await db.query(`SELECT rebuild_derived($1::uuid, '[127] input gone', true, NULL, false, false)`, [raw]);
  assert(lineage === 1 && !(await exists(wKept)) && !(await exists(wGone)) && (await row(onWKept.id)).close_reason === "deleted"
         && !(await exists(fKept)) && !(await exists(fGone)) && (await row(onFKept.id)).close_reason === "deleted" && await drift() === 0,
    `rebuild_derived with its input leaving, whatever its reason, prunes an entity with a statement in the walk's prune and in the fallback's, closed as deleted (${lineage})`);

  // prune_orphan_entities spares it too; a deliberate DELETE still closes it as deleted (136).
  const lone = await entity("[127] Lone with a word"), bare = await entity("[127] Lone bare");
  const onLone = await put("entity", lone, 5, BOT);
  const swept = (await db.query<{ n: number }>(`SELECT prune_orphan_entities() AS n`)).rows[0].n;
  const spared = await exists(lone), bareGone = !(await exists(bare));
  await db.query(`DELETE FROM ob1_entities WHERE id = $1::uuid`, [lone]);
  assert(swept >= 1 && spared && bareGone && (await row(onLone.id)).close_reason === "deleted" && await drift() === 0,
    `prune_orphan_entities spares the entity with a statement and takes the bare one; an operator's DELETE then closes its statement as deleted (${swept})`);

  // An entity with no statement of its own that another item's open statement takes its due time from is spared too
  // (review pass 1: pruned, the reference named a deleted id and read no due time); once that statement is cleared, the
  // next prune takes it.
  const tE = await thought("[127] Keel is named here");
  await rte(tE, [E("[127] Keel")]);
  const keel = (await idOf("tool", "[127] Keel"))!;
  const dueOnKeel = await thought("[127] due when Keel is");
  await put("thought", dueOnKeel, 3, OP, { ref: ["entity", keel] });
  const keelPrune = await rte(tE, []);
  const keelSpared = await exists(keel);
  await clear("thought", dueOnKeel, OP);
  await db.query(`SELECT prune_orphan_entities()`);
  assert(keelPrune.pruned_entities === 0 && keelSpared && !(await exists(keel)),
    `an entity an open statement takes its due time from is spared, and pruned once that statement is cleared (${JSON.stringify(keelPrune)})`);

  // A role without SELECT on the assertions prunes as before (no 42501 from the spare test): the entity goes, its statement
  // left open, and 136's sweep closes it.
  const BLIND = "ob1_test_prune_blind";
  await db.exec(`CREATE ROLE ${BLIND} NOLOGIN`);
  for (const st of [`GRANT USAGE ON SCHEMA public TO ${BLIND}`, ...grantStatements(BLIND, { groups: ["capture", "extraction"] }),
                    `REVOKE SELECT ON priority_assertions FROM ${BLIND}`]) await db.exec(st);
  const blindT = await thought("[127] pruned by a role that cannot read priorities");
  await rte(blindT, [E("[127] Blind")]);
  const blind = (await idOf("tool", "[127] Blind"))!;
  const onBlind = await put("entity", blind, 3, OP);
  let blindRun = "";
  try {
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${BLIND}`);
      blindRun = JSON.stringify((await tx.query<{ r: J }>(`SELECT record_thought_entities($1::uuid, 'extract:m@p126', '[]'::jsonb, '[]'::jsonb, NULL, NULL) AS r`, [blindT])).rows[0].r.pruned_entities);
    });
  } catch (e) { blindRun = `raised: ${(e as Error).message.split("\n")[0]}`; }
  const blindLeft = (await row(onBlind.id)).close_reason;
  await db.query(`SELECT * FROM ob1_close_orphan_priorities()`);
  assert(blindRun === "1" && !(await exists(blind)) && blindLeft === null && (await row(onBlind.id)).close_reason === "deleted",
    `a role without SELECT on the assertions prunes as before, the statement left open for the sweep, which closes it (${blindRun})`);
  await db.exec(`DROP OWNED BY ${BLIND}; DROP ROLE ${BLIND}`);

  // A merge restates the due references naming the loser: another maker's statement on a thought, and a statement on the
  // survivor (its reference, which would now name itself, dropped: 116's CHECK refuses one); a closed statement naming the
  // loser untouched; the loser's own statement restated on the survivor beside them, as 136 does.
  const S = await entity("[127] Survivor"), L = await entity("[127] Loser");
  const tRef = await thought("[127] due when the loser is"), tRef2 = await thought("[127] also due when the loser is");
  const refBot = await put("thought", tRef, 3, BOT, { ref: ["entity", L], reason: "follows the loser" });
  const refOld = await put("thought", tRef2, 1, OP, { ref: ["entity", L] });
  await Bun.sleep(5);
  const refNew = await put("thought", tRef2, 2, OP, { ref: ["entity", L] });  // closes refOld as replaced
  const refOnS = await put("entity", S, 4, BOT, { ref: ["entity", L] });
  const onL = await put("entity", L, 2, OP);
  const m = await merge(S, L);
  const onT = await open("thought", tRef), onT2 = await open("thought", tRef2), onS = await open("entity", S);
  const sBot = onS.find((h) => h.maker.name === "[127] bot"), sOp = onS.find((h) => h.maker.name === "[127] op");
  assert(m.ok === true && m.priority_refs_moved === 3 && m.priorities_moved === 1
         && onT.length === 1 && onT[0].due_ref?.key === S && onT[0].due_ref?.kind === "entity" && onT[0].level === 3 && onT[0].reason === "follows the loser"
         && onT[0].maker.name === "[127] bot" && onT[0].asserted_at === refBot.asserted_at
         && (await row(refBot.id)).close_reason === "replaced" && (await row(refBot.id)).closed_by === onT[0].id
         && onT2.length === 1 && onT2[0].level === 2 && onT2[0].due_ref?.key === S && (await row(refOld.id)).closed_by === refNew.id
         && sBot?.level === 4 && sBot?.due_ref === null && (await row(refOnS.id)).closed_by === sBot?.id
         && sOp?.level === 2 && (await row(onL.id)).closed_by === sOp?.id && await drift() === 0,
    `a merge restates the references naming the loser: a thought's (another maker's, level, reason and asserted_at kept) to name the survivor; the survivor's own with the reference dropped; a closed one untouched; the loser's own statement restated; priority_refs_moved 3, priorities_moved 1 (${JSON.stringify(m)})`);

  // The maker's statement on the survivor naming the loser, restated with its reference dropped, is then replaced by the
  // same maker's later statement on the loser, restated: priority_refs_moved counts what still stands, none.
  const S2 = await entity("[127] Survivor replaced"), L2 = await entity("[127] Loser later");
  const refOnS2 = await put("entity", S2, 1, OP, { ref: ["entity", L2] });
  await Bun.sleep(5);  // the times are what the merge compares, and PGlite's clock can give two calls one millisecond
  const onL2 = await put("entity", L2, 5, OP);
  const m2 = await merge(S2, L2);
  const onS2 = await open("entity", S2);
  assert(m2.priority_refs_moved === 0 && m2.priorities_moved === 1 && onS2.length === 1 && onS2[0].level === 5
         && (await row(onL2.id)).closed_by === onS2[0].id && (await row(refOnS2.id)).close_reason === "replaced" && await drift() === 0,
    `a reference restated on the survivor and then replaced by the maker's later word on the loser is not counted: priority_refs_moved 0, priorities_moved 1 (${JSON.stringify(m2)})`);

  // A role that cannot restate (the extraction group's: no INSERT) moves no reference: the thought's still names the loser.
  const NOINS = "ob1_test_no_insert_126";
  await db.exec(`CREATE ROLE ${NOINS} NOLOGIN`);
  for (const st of [`GRANT USAGE ON SCHEMA public TO ${NOINS}`, ...grantStatements(NOINS, { groups: ["capture", "extraction"] })]) await db.exec(st);
  const sNo = await entity("[127] Survivor no insert"), lNo = await entity("[127] Loser no insert");
  const tNo = await thought("[127] due when the loser no insert is");
  const refNo = await put("thought", tNo, 3, OP, { ref: ["entity", lNo] });
  let noIns = "";
  try {
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${NOINS}`);
      noIns = JSON.stringify((await tx.query<{ r: J }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sNo, lNo])).rows[0].r);
    });
  } catch (e) { noIns = `raised: ${(e as Error).message.split("\n")[0]}`; }
  assert(/"ok":true/.test(noIns) && /"priority_refs_moved":0/.test(noIns) && (await row(refNo.id)).close_reason === null,
    `a role that cannot restate merges as before, the reference left naming the loser (${noIns})`);
  await db.exec(`DROP OWNED BY ${NOINS}; DROP ROLE ${NOINS}`);

  // Under REPEATABLE READ a merge moves no reference, as the writers refuse a transaction there.
  const sRR = await entity("[127] Survivor repeatable read"), lRR = await entity("[127] Loser repeatable read");
  const tRR = await thought("[127] due when the loser repeatable read is");
  const refRR = await put("thought", tRR, 3, OP, { ref: ["entity", lRR] });
  let rr = "";
  await db.transaction(async (tx) => {
    await tx.exec(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
    rr = JSON.stringify((await tx.query<{ r: J }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [sRR, lRR])).rows[0].r);
  });
  assert(/"priority_refs_moved":0/.test(rr) && (await row(refRR.id)).close_reason === null,
    `a merge under REPEATABLE READ moves no reference (${rr})`);

  // apply_entity_type_gate's merge: a person named like an identifier is retyped to the tool of its name and merged into
  // it; its statement moves onto the tool and a reference naming it now names the tool, where 136 closed both.
  const toType = (await db.query<{ t: string | null }>(`SELECT entity_type_gate('WGT-1261', 'person') AS t`)).rows[0].t;
  const target = await entity("WGT-1261", toType ?? "tool"), retyped = await entity("WGT-1261", "person");
  const onRetyped = await put("entity", retyped, 4, OP, { reason: "the widget" });
  const tGate = await thought("[127] due when the widget is");
  const refGate = await put("thought", tGate, 2, BOT, { ref: ["entity", retyped] });
  const gate = (await db.query<{ r: J }>(`SELECT apply_entity_type_gate() AS r`)).rows[0].r;
  const onTarget = await open("entity", target), onTGate = await open("thought", tGate);
  assert(toType !== null && toType !== "person" && !(await exists(retyped)) && (gate.merged_entities as number) >= 1
         && (gate.priorities_moved as number) >= 1 && (gate.priority_refs_moved as number) >= 1
         && onTarget.length === 1 && onTarget[0].level === 4 && onTarget[0].reason === "the widget" && (await row(onRetyped.id)).closed_by === onTarget[0].id
         && onTGate.length === 1 && onTGate[0].due_ref?.key === target && (await row(refGate.id)).closed_by === onTGate[0].id && await drift() === 0,
    `the gate's retype merge moves the entity's statement onto the one it merges into and restates the reference naming it, where the delete closed them (${toType}; ${JSON.stringify(gate)})`);

  // Two retyped rows bound for one target (a person and a place named like a ticket, both project by the gate under 056's rule and 065's): the first
  // merges, then the second, whose maker's later statement replaces the first's restatement. priorities_moved counts the
  // one standing (review pass 2: summed per merge, it said two).
  const target2 = await entity("WGT-1262", toType ?? "project"), asPerson = await entity("WGT-1262", "person");
  await put("entity", asPerson, 2, OP);
  await Bun.sleep(5);  // the times are what the merge compares, and PGlite's clock can give two calls one millisecond
  const asPlace = await entity("WGT-1262", "place");
  await put("entity", asPlace, 5, OP);
  const gate2 = (await db.query<{ r: J }>(`SELECT apply_entity_type_gate() AS r`)).rows[0].r;
  const onTarget2 = await open("entity", target2);
  assert(!(await exists(asPerson)) && !(await exists(asPlace)) && gate2.priorities_moved === 1 && onTarget2.length === 1 && onTarget2[0].level === 5 && await drift() === 0,
    `two retyped rows merging into one target, the second's later statement replacing the first's restatement, count one moved (${JSON.stringify(gate2)})`);

  // A re-apply moves nothing and replaces the functions as they were.
  const closedCount = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM priority_assertions WHERE closed_at IS NOT NULL`)).rows[0].n;
  const before = await closedCount();
  await reapply(file.slice(0, 4));
  assert(await closedCount() === before && await drift() === 0, `a re-apply closes nothing`);
}

console.log("\n[128] Migration 142: priority findings — ob1_priority_review() finds a stale statement by the brain's own keys (not a source's), an overdue item, an operator and a source two levels apart, and a statement left on a settled item, one pending finding each; refreshes, moots what no longer holds, and raises nothing a decision suppressed; review_priority_finding lets an operator key alone accept (stating a level, or clearing its own) or reject, the writers making the operator's statement; the shape; a re-apply a no-op (SMD-3671)");
{
  type J = Record<string, unknown>;
  type Finding = { id: string; kind: string; item_kind: string; item_key: string; status: string; assertion_ids: string[]; evidence: J; suppressed_until: string | null };
  const file = files.find((f) => /^\d{3}_priority_findings\.sql$/.test(f)) ?? "no NNN_priority_findings.sql";
  await reapply(file.slice(0, 4));
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[128] op', 'operator'), ('[128] bot', 'agent')`);
  const idOfAgent = async (label: string) => (await db.query<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).rows[0].id;
  const OP = { name: "[128] op", agent_id: await idOfAgent("[128] op"), scope: "write" };
  const BOT = { name: "[128] bot", agent_id: await idOfAgent("[128] bot"), scope: "write" };
  const thought = async (content: string) => {
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[128] op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content) VALUES ($1) RETURNING id`, [content])).rows[0].id;
    });
    return id;
  };
  const put = async (kind: string, key: string, level: number, actor: object, due: string | null = null) => {
    const r = (await db.query<{ r: { outcome: string; assertion: { id: string } } }>(`SELECT assert_priority($1, $2, $3, $4::timestamptz, NULL, NULL, NULL, NULL, false, $5::jsonb) AS r`,
      [kind, key, level, due, JSON.stringify(actor)])).rows[0].r;
    if (r.outcome !== "asserted") throw new Error(`[128] fixture: assert_priority on ${kind} ${key} answered ${JSON.stringify(r)}`);
    return r.assertion.id;
  };
  // A source's statement, as board-sync writes one: tier 2, maker_source.
  const sourced = async (kind: string, key: string, level: number) =>
    (await db.query<{ id: string }>(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
       VALUES ($1, $2, $3, '[128] source', 'ingested', 'ingested', 'write', true, 2, now()) RETURNING id::text`, [kind, key, level])).rows[0].id;
  const review = async (days = 60, plus = "61 days") =>
    (await db.query<{ r: J }>(`SELECT ob1_priority_review($1, now() + $2::interval) AS r`, [days, plus])).rows[0].r;
  const findings = async (key: string) =>
    (await db.query<Finding>(`SELECT id::text, kind, item_kind, item_key, status, assertion_ids::text[], evidence, suppressed_until::text FROM priority_findings WHERE item_key = $1 ORDER BY found_at, kind`, [key])).rows;
  const pending = async (key: string, kind: string) => (await findings(key)).find((f) => f.kind === kind && f.status === "pending");
  const decide = async (id: string, decision: string, o: { level?: number; due?: string; clear?: boolean; note?: string } = {}, actor: object = OP) =>
    (await db.query<{ r: J }>(`SELECT review_priority_finding($1::uuid, $2, $3, $4::timestamptz, $5, $6, $7::jsonb) AS r`,
      [id, decision, o.level ?? null, o.due ?? null, o.clear ?? false, o.note ?? null, JSON.stringify(actor)])).rows[0].r;
  const openOn = async (kind: string, key: string) =>
    (await db.query<{ maker_name: string; level: number; tier: number }>(`SELECT maker_name, level, tier FROM ob1_priority_open($1, $2) ORDER BY seq`, [kind, key])).rows;
  await db.exec(`DELETE FROM priority_findings`);

  // The shape: the table, its one-pending index, three functions naming 142.
  const fns = (await db.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
     WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') LIKE '%Migration 142 / SMD-3671%' ORDER BY 1`)).rows.map((r) => r.n);
  const uniq = (await db.query<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'priority_findings_one_pending'`)).rows[0]?.d ?? "";
  assert(JSON.stringify(fns) === JSON.stringify(["ob1_priority_activity", "ob1_priority_review", "review_priority_finding"]) && /UNIQUE INDEX .*\(kind, item_kind, item_key\) WHERE \(status = 'pending'/.test(uniq),
    `three functions name 142, and one pending finding per kind and item is the index's (${fns.join(", ")})`);

  // The ticket's Verify, seeded: an agent's level-4 statement with no activity for 61 days, an open item due the day
  // before, and an operator's High against a source's Low each yield one finding; nothing's priority changes.
  const staleT = await thought("[128] a note an agent marked urgent and nobody touched");
  const staleId = await put("thought", staleT, 4, BOT);
  const dueT = await thought("[128] a note due tomorrow");
  await put("thought", dueT, 2, BOT, new Date(Date.now() + 86_400_000).toISOString());
  const odItem = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, $2, NULL, NULL, false, $3::jsonb) AS r`,
    ["[128] renew the lease", new Date(Date.now() + 86_400_000).toISOString(), JSON.stringify(OP)])).rows[0].r;
  const itemId = String((odItem.item as J | undefined)?.id ?? odItem.id ?? (odItem.item as J | undefined)?.item_id ?? "");
  const disT = await thought("[128] a note the operator and its source disagree on");
  const srcId = await sourced("thought", disT, 1);
  const opId = await put("thought", disT, 3, OP);
  const before = JSON.stringify([await openOn("thought", staleT), await openOn("thought", dueT), await openOn("thought", disT)]);
  const first = await review(60, "2 days");  // the window not passed: overdue and disagree only
  // The scan is the brain's whole: earlier sections' statements make findings of their own, so this section reads its items'.
  const early = [await pending(dueT, "overdue"), await pending(itemId, "overdue"), await pending(disT, "disagree")];
  const earlyStale = await pending(staleT, "stale");
  const r1 = await review();                   // 61 days on: stale too
  const st = await pending(staleT, "stale"), od = await pending(dueT, "overdue"), oi = await pending(itemId, "overdue"), dg = await pending(disT, "disagree");
  const after = JSON.stringify([await openOn("thought", staleT), await openOn("thought", dueT), await openOn("thought", disT)]);
  assert(early.every(Boolean) && !earlyStale && (first.found as number) >= 3,
    `two days on, before the window: the two overdue and the disagreement, no stale yet (${JSON.stringify(first)})`);
  assert(itemId !== "" && !!st && st.assertion_ids.includes(staleId) && !!od && !!oi && !!dg && dg.assertion_ids.includes(opId) && dg.assertion_ids.includes(srcId)
         && (dg.evidence.operator as J).level === 3 && (dg.evidence.source as J).level === 1 && before === after,
    `seeded: a stale agent statement, a note and an open item past due, and an operator's 3 against a source's 1 each yield one pending finding; no statement moves (${JSON.stringify(r1)})`);

  // A source's own statement never goes stale (decision 9: Linear's level is Linear's); nor a level-0 one. The note
  // holds an agent's level 0 beside its source's 3, so the scan reads it (a pool of source statements alone is not read).
  const srcOnlyT = await thought("[128] a note its source stated on, and an agent at none");
  await sourced("thought", srcOnlyT, 3);
  await put("thought", srcOnlyT, 0, BOT);
  const noneT = await thought("[128] a note stated at none");
  await put("thought", noneT, 0, BOT);
  await review();
  assert((await findings(srcOnlyT)).length === 0 && (await findings(noneT)).length === 0,
    `a source's statement, and a statement at level 0, raise no stale finding`);

  // Idempotent: a second scan refreshes, finds nothing new.
  const r2 = await review();
  assert(r2.found === 0 && (r2.refreshed as number) >= 4 && (await findings(staleT)).filter((f) => f.kind === "stale").length === 1,
    `a second scan finds nothing new and refreshes what stands (${JSON.stringify(r2)})`);

  // A condition gone: moot. The operator agrees with the source now (a level within one).
  await put("thought", disT, 2, OP);
  const r3 = await review();
  const dgNow = (await findings(disT)).find((f) => f.id === dg!.id);
  assert(dgNow?.status === "moot" && !(await pending(disT, "disagree")) && (r3.moot as number) >= 1,
    `the operator's level moved within one of the source's: the pending disagreement goes moot (${JSON.stringify(r3)})`);

  // settled: an agent's statement on an open item since done yields a settled finding, not stale.
  const settledItem = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, NULL, NULL, NULL, false, $2::jsonb) AS r`, ["[128] fix the gate", JSON.stringify(OP)])).rows[0].r;
  const sItem = String((settledItem.item as J | undefined)?.id ?? settledItem.id ?? "");
  await put("item", sItem, 3, BOT);
  await db.query(`SELECT set_item_status($1, 'done', NULL, $2::jsonb)`, [sItem, JSON.stringify(OP)]);
  await review();
  const sf = await findings(sItem);
  assert(sf.some((f) => f.kind === "settled" && f.status === "pending") && !sf.some((f) => f.kind === "stale"),
    `a statement left on an item since done yields a settled finding, not a stale one (${sf.map((f) => f.kind).join(", ")})`);

  // Only an operator key decides, by its agent id.
  const notOp = await decide(st!.id, "reject", {}, BOT);
  const byName = await decide(st!.id, "reject", {}, { name: "[128] op", scope: "write" });
  assert(notOp.error === "NOT_OPERATOR" && byName.error === "NOT_OPERATOR" && (await pending(staleT, "stale"))?.id === st!.id,
    `an agent key, and the operator named by name alone, are refused NOT_OPERATOR; the finding stays pending (${notOp.error}, ${byName.error})`);

  // Accepting says the outcome: neither or both refused.
  const neither = await decide(st!.id, "accept");
  const both = await decide(st!.id, "accept", { level: 2, clear: true });
  const rejectWithLevel = await decide(st!.id, "reject", { level: 2 });
  assert(neither.error === "ACCEPT_NEEDS_OUTCOME" && both.error === "ACCEPT_NEEDS_OUTCOME" && rejectWithLevel.error === "BAD_OUTCOME",
    `accepting needs a level or clear, not both; a level goes with accepting (${neither.error}, ${both.error}, ${rejectWithLevel.error})`);

  // Accepting with a level: the operator's own statement, tier 1, through assert_priority; suppressed for the window.
  const acc = await decide(st!.id, "accept", { level: 1, note: "no longer urgent" });
  const onStale = await openOn("thought", staleT);
  assert(acc.ok === true && acc.status === "accepted" && onStale.some((s) => s.maker_name === "[128] op" && s.tier === 1 && s.level === 1)
         && onStale.some((s) => s.maker_name === "[128] bot" && s.level === 4) && typeof acc.suppressed_until === "string",
    `accepting with level 1 writes the operator's tier-1 statement beside the agent's, which stands; suppressed until the window passes (${JSON.stringify(acc).slice(0, 160)})`);
  const again = await decide(st!.id, "reject");
  assert(again.error === "NOT_PENDING" && again.status === "accepted", `a decided finding is not decided again (${again.error})`);

  // Rejecting changes nothing, and suppresses the same finding for the window: the overdue note stays overdue, unraised.
  const rej = await decide(od!.id, "reject", { note: "it can wait" });
  const r4 = await review(60, "2 days");  // within the decision's window
  assert(rej.ok === true && rej.status === "rejected" && !(await pending(dueT, "overdue")) && (r4.suppressed as number) >= 1,
    `rejecting changes nothing, and the same overdue finding is not raised again within the window (${JSON.stringify(r4)})`);
  // Past the window, it is raised again.
  const r5 = await review(60, "200 days");
  assert(!!(await pending(dueT, "overdue")), `past the decision's window, the finding is raised again (${JSON.stringify(r5)})`);

  // Clearing closes the operator's own statement; with none, NOTHING_TO_CLEAR and the finding stays pending.
  const nothing = await decide(oi!.id, "accept", { clear: true });
  assert(nothing.error === "NOTHING_TO_CLEAR" && (await pending(itemId, "overdue"))?.id === oi!.id,
    `clearing where the operator holds no statement is refused NOTHING_TO_CLEAR, the finding pending (${nothing.error})`);
  const clrT = await thought("[128] the operator's own stale word");
  await put("thought", clrT, 3, OP);
  await review();
  const cf = await pending(clrT, "stale");
  const cleared = await decide(cf!.id, "accept", { clear: true });
  assert(cleared.ok === true && (await openOn("thought", clrT)).length === 0 && (cleared.answer as J).outcome === "cleared",
    `clearing closes the operator's own stale statement through clear_priority (${JSON.stringify(cleared).slice(0, 120)})`);

  // Accepting an overdue finding with a new due time: the operator states the level and the due time.
  const newDue = new Date(Date.now() + 90 * 86_400_000).toISOString();
  const moved = await decide(oi!.id, "accept", { level: 2, due: newDue });
  const onItem = (await db.query<{ due_at: string }>(`SELECT due_at::text FROM ob1_priority_open('item', $1) WHERE maker_name = '[128] op'`, [itemId])).rows;
  assert(moved.ok === true && onItem.length === 1 && Date.parse(onItem[0].due_at) === Date.parse(newDue),
    `accepting an overdue finding with level 2 and a new due time writes the operator's statement with them (${JSON.stringify(moved).slice(0, 120)})`);

  // A bad window is refused; so is a role without the priority group's grant on the findings.
  let badWindow = "";
  try { await db.query(`SELECT ob1_priority_review(0)`); } catch (e) { badWindow = String((e as { code?: string }).code); }
  const NOGRANT = "ob1_test_no_findings";
  await db.exec(`CREATE ROLE ${NOGRANT} NOLOGIN`);
  for (const st of [`GRANT USAGE ON SCHEMA public TO ${NOGRANT}`, ...grantStatements(NOGRANT, { groups: ["capture", "server"] })]) await db.exec(st);
  let noGrant = "";
  try { await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ${NOGRANT}`); await tx.query(`SELECT ob1_priority_review()`); }); }
  catch (e) { noGrant = String((e as { code?: string }).code); }
  await db.exec(`DROP OWNED BY ${NOGRANT}; DROP ROLE ${NOGRANT}`);
  assert(badWindow === "22023" && noGrant === "42501", `a window of 0 days is refused 22023; a role without the priority group 42501 (${badWindow}, ${noGrant})`);

  // A writer's refusal decides nothing (review pass 1): a read-only operator key's accept is WRITER_REFUSED, the
  // finding still pending. A note past the writer's 1000-character reason is kept whole, the reason cut.
  const roT = await thought("[128] a note a read-only operator key reviews");
  await put("thought", roT, 3, BOT);
  await review();
  const rof = await pending(roT, "stale");
  const readOnly = await decide(rof!.id, "accept", { level: 1 }, { ...OP, scope: "read" });
  // Only a write-scoped key decides (review passes 3 and 5): a read key's reject, a capture key's reject and accept.
  const readReject = await decide(rof!.id, "reject", {}, { ...OP, scope: "read" });
  const captureRej = await decide(rof!.id, "reject", {}, { ...OP, scope: "capture" });
  // A writer's refusal decides nothing: the finding's note deleted under it, the writer answers ITEM_NOT_FOUND.
  const goneT = await thought("[128] a note deleted under its finding");
  await put("thought", goneT, 3, BOT);
  await review();
  const gf = await pending(goneT, "stale");
  await db.query(`SELECT delete_thought($1::uuid, $2::jsonb)`, [goneT, JSON.stringify(OP)]);
  const captureAcc = await decide(gf!.id, "accept", { level: 1 });
  const longNote = "n".repeat(1500);
  const longAcc = await decide(rof!.id, "accept", { level: 1, note: longNote });
  const kept = (await db.query<{ n: number }>(`SELECT length(decision_note)::int AS n FROM priority_findings WHERE id = $1::uuid`, [rof!.id])).rows[0].n;
  assert(readOnly.error === "NOT_WRITE_SCOPE" && readReject.error === "NOT_WRITE_SCOPE" && captureRej.error === "NOT_WRITE_SCOPE"
         && captureAcc.error === "WRITER_REFUSED" && /ITEM_NOT_FOUND/.test(String(captureAcc.message))
         && longAcc.ok === true && kept === 1500,
    `a read key's accept and reject and a capture key's reject are NOT_WRITE_SCOPE; an accept the writer refuses (the note deleted) is WRITER_REFUSED naming ITEM_NOT_FOUND, deciding nothing; a 1500-character note is kept whole, the reason cut (${readOnly.error}, ${readReject.error}, ${captureRej.error}, ${captureAcc.error}, ${kept})`);

  // A maker's older statement in a ticket's pool is not its stance (review pass 1): the operator's 5 on the ticket's own
  // row and its later 2 on the ticket, both open (written raw, as a late row leaves them), against the source's 1 on
  // the ticket — its newest, 2, agrees within one, so no disagreement.
  let rowT = "";
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[128] op" })]);
    const content = "[128] SMD-9871 the ticket's own row";
    rowT = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, $2::jsonb) RETURNING id`,
      [content, JSON.stringify({ source: "linear", issue: "SMD-9871", status: "Backlog", status_type: "backlog", linear_updated_at: "2027-03-01T00:00:00Z" })])).rows[0].id;
    await tx.query(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-9871', $2, 'text/markdown')`, [rowT, content]);
  });
  const rawOp = async (kind: string, key: string, level: number) =>
    db.query(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
       VALUES ($1, $2, $3, '[128] op', $4::uuid, 'operator', 'operator', 'write', false, 1, now())`, [kind, key, level, OP.agent_id]);
  await rawOp("thought", rowT, 5);
  await Bun.sleep(5);
  await rawOp("ticket", "SMD-9871", 2);
  await sourced("ticket", "SMD-9871", 1);
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await review(60, "2 days");
  const subject = (await db.query<{ k: string }>(`SELECT (ob1_priority_subject('thought', $1)).key AS k`, [rowT])).rows[0].k;
  assert(subject === "SMD-9871" && !(await pending("SMD-9871", "disagree")),
    `the operator's newest statement in the ticket's pool (2) agrees within one of the source's 1: its older 5 on the ticket's row raises no disagreement (${subject})`);

  // A settled finding decided is not raised again while its statements are those decided on (review pass 1): past
  // the window too, as the agent's statement on the done item stays open (only its maker can close it).
  const sfp = sf.find((f) => f.kind === "settled" && f.status === "pending")!;
  await decide(sfp.id, "reject", { note: "the agent's to clear" });
  await review(60, "200 days");
  assert(!(await pending(sItem, "settled")), `a decided settled finding is not raised again past its window while its statements are the same`);

  // Activity within the window keeps a statement from going stale: a note stated on, then edited; the scan's now put
  // 60 days past a moment between the statement and the edit, so the statement is older than the window and the edit
  // within it. A note stated before that moment and not edited is the control: stale.
  const activeT = await thought("[128] a note stated on, then edited");
  const ctlT = await thought("[128] a note stated on, never edited");
  await put("thought", ctlT, 3, BOT);
  await put("thought", activeT, 3, BOT);
  await Bun.sleep(20);
  const mid = (await db.query<{ m: string }>(`SELECT (clock_timestamp() - interval '10 milliseconds')::text AS m`)).rows[0].m;
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[128] op" })]);
    await tx.query(`UPDATE thoughts SET content = content || ' (edited)' WHERE id = $1::uuid`, [activeT]);
  });
  const edited = (await db.query<{ u: string }>(`SELECT updated_at::text AS u FROM thoughts WHERE id = $1::uuid`, [activeT])).rows[0].u;
  await db.query(`SELECT ob1_priority_review(60, $1::timestamptz + interval '60 days')`, [mid]);
  assert(Date.parse(edited) > Date.parse(mid) && !(await pending(activeT, "stale")) && !!(await pending(ctlT, "stale")),
    `a note edited within the window is active, no stale finding; the note left alone is stale (${edited} after ${mid})`);

  // Review pass 2. Re-confirming keeps the operator's own statement's terms: its due time, start and reason stand.
  const keepT = await thought("[128] the operator's word with a due time and a start");
  const keepDue = new Date(Date.now() + 400 * 86_400_000).toISOString(), keepStart = new Date(Date.now() - 86_400_000).toISOString();
  const kr = (await db.query<{ r: { outcome: string } }>(`SELECT assert_priority('thought', $1, 3, $2::timestamptz, $3::timestamptz, NULL, NULL, 'launch blocker', false, $4::jsonb) AS r`,
    [keepT, keepDue, keepStart, JSON.stringify(OP)])).rows[0].r;
  // Its due time a year off: in force, never stale — the window passed, so the scan's now is past the start too.
  await review(60, "61 days");
  const inForce = !(await pending(keepT, "stale"));
  await review(60, "500 days");
  const kf = await pending(keepT, "stale");
  const kacc = kf ? await decide(kf.id, "accept", { level: 3 }) : { ok: false };
  const keptRow = (await db.query<{ due_at: string; not_before: string; reason: string }>(
    `SELECT due_at::text, not_before::text, reason FROM ob1_priority_open('thought', $1) WHERE maker_name = '[128] op'`, [keepT])).rows;
  assert(kr.outcome === "asserted" && inForce && kacc.ok === true && keptRow.length === 1 && Date.parse(keptRow[0].due_at) === Date.parse(keepDue)
         && Date.parse(keptRow[0].not_before) === Date.parse(keepStart) && keptRow[0].reason === "launch blocker",
    `a statement due a year off is in force, not stale; past it, re-confirming the level keeps its due time, start and reason (${JSON.stringify(keptRow)})`);

  // A background pass's write is no activity (review pass 2: read from updated_at, a re-embed silenced every finding).
  const bgT = await thought("[128] a note a background pass rewrote");
  await put("thought", bgT, 3, BOT);
  await Bun.sleep(20);
  const bgMid = (await db.query<{ m: string }>(`SELECT (clock_timestamp() - interval '10 milliseconds')::text AS m`)).rows[0].m;
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "reembed", background: "reembed" })]);
    await tx.query(`UPDATE thoughts SET metadata = metadata || '{"x": 1}'::jsonb WHERE id = $1::uuid`, [bgT]);
  });
  const bgAudit = (await db.query<{ b: string | null }>(`SELECT actor_context->>'background' AS b FROM thought_audit WHERE thought_id = $1::uuid ORDER BY created_at DESC LIMIT 1`, [bgT])).rows[0]?.b;
  await db.query(`SELECT ob1_priority_review(60, $1::timestamptz + interval '60 days')`, [bgMid]);
  assert(bgAudit === "reembed" && !!(await pending(bgT, "stale")),
    `a background pass's rewrite within the window is no activity: the note still goes stale (${bgAudit})`);

  // An unchanged pending finding is not rewritten by a second scan.
  const stillAt = async (id: string) => (await db.query<{ r: string }>(`SELECT refreshed_at::text AS r FROM priority_findings WHERE id = $1::uuid`, [id])).rows[0].r;
  const bgf = await pending(bgT, "stale");
  const at1 = await stillAt(bgf!.id);
  await db.query(`SELECT ob1_priority_review(60, $1::timestamptz + interval '60 days 1 minute')`, [bgMid]);
  assert(await stillAt(bgf!.id) === at1, `a second scan leaves an unchanged pending finding unwritten`);

  // Review pass 3. One due time, one finding: a note's open item due before now gives the item's overdue finding, not
  // a second on the note, which takes its due time from the item.
  const parentT = await thought("[128] a note with an item due yesterday");
  await put("thought", parentT, 2, BOT);
  const child = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, $2, $3::uuid, NULL, false, $4::jsonb) AS r`,
    ["[128] pay the invoice", new Date(Date.now() - 86_400_000).toISOString(), parentT, JSON.stringify(OP)])).rows[0].r;
  const childId = String((child.item as J | undefined)?.id ?? child.id ?? "");
  await review(60, "1 day");
  assert(!!(await pending(childId, "overdue")) && !(await pending(parentT, "overdue")),
    `an open item past due is one overdue finding, on the item, not a second on the note it was read from`);

  // A new level is a new statement: accepting a disagreement at another level keeps none of the operator's old reason.
  const lvT = await thought("[128] a note the operator moves the level of");
  await db.query(`SELECT assert_priority('thought', $1, 4, NULL, NULL, NULL, NULL, 'critical for launch', false, $2::jsonb)`, [lvT, JSON.stringify(OP)]);
  await sourced("thought", lvT, 1);
  await review(60, "1 day");
  const lvf = await pending(lvT, "disagree");
  const moved2 = lvf ? await decide(lvf.id, "accept", { level: 1 }) : { ok: false };
  const lvRow = (await db.query<{ reason: string; level: number }>(`SELECT reason, level FROM ob1_priority_open('thought', $1) WHERE maker_name = '[128] op'`, [lvT])).rows;
  assert(moved2.ok === true && lvRow.length === 1 && lvRow[0].level === 1 && lvRow[0].reason !== "critical for launch",
    `accepting a disagreement at a new level writes a new statement, the old reason not carried (${JSON.stringify(lvRow)})`);

  // The operator's statement is read from the pool (review pass 3): stated on a ticket's own row, with a due time and a
  // reason, against the source's 1 on the ticket; re-confirming 3 on the ticket's finding keeps both.
  let row2 = "";
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[128] op" })]);
    const content = "[128] SMD-9872 the ticket's own row";
    row2 = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, $2::jsonb) RETURNING id`,
      [content, JSON.stringify({ source: "linear", issue: "SMD-9872", status: "Backlog", status_type: "backlog", linear_updated_at: "2027-03-01T00:00:00Z" })])).rows[0].id;
    await tx.query(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-9872', $2, 'text/markdown')`, [row2, content]);
  });
  const rowDue = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await db.query(`SELECT assert_priority('thought', $1, 3, $2::timestamptz, NULL, NULL, NULL, 'row reason', false, $3::jsonb)`, [row2, rowDue, JSON.stringify(OP)]);
  await sourced("ticket", "SMD-9872", 1);
  await review(60, "1 day");
  const pf = await pending("SMD-9872", "disagree");
  const pacc = pf ? await decide(pf.id, "accept", { level: 3 }) : { ok: false };
  const onPool = (await db.query<{ reason: string; due_at: string }>(`SELECT reason, due_at::text FROM ob1_priority_open('ticket', 'SMD-9872') WHERE maker_name = '[128] op'`)).rows;
  assert(pacc.ok === true && onPool.length === 1 && onPool[0].reason === "row reason" && Date.parse(onPool[0].due_at) === Date.parse(rowDue),
    `re-confirming on a ticket's finding keeps the operator's statement's terms though it stood on the ticket's own row (${JSON.stringify(onPool)})`);

  // An operator's decision is the item's activity (review pass 3): an entity with no other activity, the operator's 3
  // stated 90 days ago against the source's 1; re-confirming the disagreement writes nothing (the same terms), and the
  // item, reviewed now, does not go stale within the window.
  const ent = (await db.query<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('tool', '[128] Winch', '[128] winch') RETURNING id::text`)).rows[0].id;
  await db.query(`INSERT INTO priority_assertions (item_kind, item_key, level, reason, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
     VALUES ('entity', $1, 3, 'winch reason', '[128] op', $2::uuid, 'operator', 'operator', 'write', false, 1, now() - interval '90 days')`, [ent, OP.agent_id]);
  // The source's 1 backdated too: a statement on the pool is activity.
  await db.query(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
     VALUES ('entity', $1, 1, '[128] source', 'ingested', 'ingested', 'write', true, 2, now() - interval '90 days')`, [ent]);
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await review(60, "1 minute");
  const ef = await pending(ent, "disagree");
  const staleBefore = !!(await pending(ent, "stale"));
  const eacc = ef ? await decide(ef.id, "accept", { level: 3 }) : { ok: false, answer: null };
  await review(60, "1 day");
  assert(staleBefore && eacc.ok === true && ((eacc.answer as J | null)?.outcome) === "unchanged" && !(await pending(ent, "stale")),
    `an entity's 90-day-old statement, stale, is reviewed through its disagreement: the writer answers unchanged, and the decision is activity, so it is not stale again within the window (${JSON.stringify(eacc).slice(0, 120)})`);

  // Review pass 4. A level outside 0 to 5 is refused as a value; a due time given replaces a kept start after it.
  const startT = await thought("[128] the operator's word with a start");
  const startAt = new Date(Date.now() + 100 * 86_400_000).toISOString();
  await db.query(`SELECT assert_priority('thought', $1, 3, NULL, $2::timestamptz, NULL, NULL, 'from spring', false, $3::jsonb) AS r`, [startT, startAt, JSON.stringify(OP)]);
  await review(60, "200 days");
  const sf4 = await pending(startT, "stale");
  const badLevel = sf4 ? await decide(sf4.id, "accept", { level: 7 }) : { error: "no finding" };
  const earlyDue = new Date(Date.now() + 50 * 86_400_000).toISOString();
  const earlyAcc = sf4 ? await decide(sf4.id, "accept", { level: 3, due: earlyDue }) : { ok: false };
  const startRow = (await db.query<{ due_at: string; not_before: string | null }>(`SELECT due_at::text, not_before::text FROM ob1_priority_open('thought', $1) WHERE maker_name = '[128] op'`, [startT])).rows;
  assert(badLevel.error === "BAD_OUTCOME" && earlyAcc.ok === true && startRow.length === 1 && Date.parse(startRow[0].due_at) === Date.parse(earlyDue) && startRow[0].not_before === null,
    `a level of 7 is BAD_OUTCOME; re-confirming with a due time before the kept start drops the start rather than raising (${badLevel.error}, ${JSON.stringify(startRow)})`);

  // A clear made directly is activity: an entity's agent statement 90 days old beside the operator's, which the operator
  // clears today; the agent's is not stale.
  const ent4 = (await db.query<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('tool', '[128] Capstan', '[128] capstan') RETURNING id::text`)).rows[0].id;
  for (const [maker, agent, kind, tier, level] of [["[128] bot", BOT.agent_id, "agent", 3, 4], ["[128] op", OP.agent_id, "operator", 1, 3]] as const)
    await db.query(`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
       VALUES ('entity', $1, $2, $3, $4::uuid, $5, $5, 'write', false, $6, now() - interval '90 days')`, [ent4, level, maker, agent, kind, tier]);
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await db.query(`SELECT clear_priority('entity', $1, $2::jsonb)`, [ent4, JSON.stringify(OP)]);
  await review(60, "1 minute");
  assert(!(await pending(ent4, "stale")), `a clear the operator made directly today is activity: the agent's 90-day-old statement beside it is not stale`);

  // One due time, one finding, through a due reference: a note due when an open item is, the item past due.
  const refT = await thought("[128] a note due when its item is");
  const refItem = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, $2, NULL, NULL, false, $3::jsonb) AS r`,
    ["[128] ship the parts", new Date(Date.now() - 86_400_000).toISOString(), JSON.stringify(OP)])).rows[0].r;
  const refItemId = String((refItem.item as J | undefined)?.id ?? refItem.id ?? "");
  await db.query(`SELECT assert_priority('thought', $1, 2, NULL, NULL, 'item', $2, NULL, false, $3::jsonb)`, [refT, refItemId, JSON.stringify(BOT)]);
  await review(60, "1 day");
  assert(!!(await pending(refItemId, "overdue")) && !(await pending(refT, "overdue")),
    `a note whose due time is its referenced item's raises no overdue finding of its own: the item's stands alone`);

  // Review pass 5. A settled item's finding is accepted by clearing or stating none, not a level.
  const doneItem = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, NULL, NULL, NULL, false, $2::jsonb) AS r`, ["[128] close the hatch", JSON.stringify(OP)])).rows[0].r;
  const doneId = String((doneItem.item as J | undefined)?.id ?? doneItem.id ?? "");
  await put("item", doneId, 3, BOT);
  await db.query(`SELECT set_item_status($1, 'done', NULL, $2::jsonb)`, [doneId, JSON.stringify(OP)]);
  await review(60, "1 day");
  const dsf = await pending(doneId, "settled");
  const levelOnSettled = dsf ? await decide(dsf.id, "accept", { level: 2 }) : { error: "no finding" };
  assert(levelOnSettled.error === "BAD_OUTCOME" && !!(await pending(doneId, "settled")), `accepting a settled finding with a level is BAD_OUTCOME, the finding pending (${levelOnSettled.error})`);

  // A passed due time is not carried: re-confirming an overdue item's level leaves it without the passed due.
  const pastT = await thought("[128] the operator's word, due already");
  await db.query(`SELECT assert_priority('thought', $1, 3, $2::timestamptz, NULL, NULL, NULL, 'was due', false, $3::jsonb)`,
    [pastT, new Date(Date.now() - 86_400_000).toISOString(), JSON.stringify(OP)]);
  await review(60, "1 day");
  const pof = await pending(pastT, "overdue");
  const pacc5 = pof ? await decide(pof.id, "accept", { level: 3 }) : { ok: false };
  const pastRow = (await db.query<{ due_at: string | null }>(`SELECT due_at::text FROM ob1_priority_open('thought', $1) WHERE maker_name = '[128] op'`, [pastT])).rows;
  assert(pacc5.ok === true && pastRow.length === 1 && pastRow[0].due_at === null,
    `re-confirming an overdue item's level drops the passed due time rather than keeping it overdue (${JSON.stringify(pastRow)})`);

  // A due time through a reference to a settled item stays the referring item's finding (review pass 5).
  const setItem = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, $2, NULL, NULL, false, $3::jsonb) AS r`,
    ["[128] fit the rudder", new Date(Date.now() - 86_400_000).toISOString(), JSON.stringify(OP)])).rows[0].r;
  const setItemId = String((setItem.item as J | undefined)?.id ?? setItem.id ?? "");
  const refT2 = await thought("[128] a note due when a settled item was");
  await db.query(`SELECT assert_priority('thought', $1, 2, NULL, NULL, 'item', $2, NULL, false, $3::jsonb)`, [refT2, setItemId, JSON.stringify(BOT)]);
  await db.query(`SELECT set_item_status($1, 'done', NULL, $2::jsonb)`, [setItemId, JSON.stringify(OP)]);
  await review(60, "1 day");
  assert(!(await pending(setItemId, "overdue")) && !!(await pending(refT2, "overdue")),
    `a note due when an item since done was keeps its own overdue finding: the done item raises none`);

  // A replace is no activity (review pass 5): a merge's move closes a statement as replaced today and restates it with
  // its old time; the entity, untouched otherwise, still goes stale.
  const ent5 = (await db.query<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('tool', '[128] Bollard', '[128] bollard') RETURNING id::text`)).rows[0].id;
  const rawBot = async (key: string, extra = "", params: unknown[] = []) =>
    (await db.query<{ id: string }>(`INSERT INTO priority_assertions (id, item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at${extra ? ", due_ref_kind, due_ref_key" : ""})
       VALUES (gen_random_uuid(), 'entity', $1, 3, '[128] bot', $2::uuid, 'agent', 'agent', 'write', false, 3, now() - interval '90 days'${extra})
       RETURNING id::text`, [key, BOT.agent_id, ...params])).rows[0].id;
  const moved0 = await rawBot(ent5);
  await db.query(`UPDATE priority_assertions SET closed_at = now(), close_reason = 'replaced', closed_by = gen_random_uuid() WHERE id = $1::uuid`, [moved0]);
  await rawBot(ent5);
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await review(60, "1 minute");
  assert(!!(await pending(ent5, "stale")), `a statement replaced today by a move, its restatement keeping the old time, is no activity: the entity goes stale`);

  // A statement due when another item is stays in force while that due time is ahead (review passes 5 and 6): an
  // entity's 90-day-old statement due when an open item due next month is raises no stale finding; one due when an
  // item with no due time is has no deadline, and goes stale.
  const openRef = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, $2, NULL, NULL, false, $3::jsonb) AS r`,
    ["[128] order the chain", new Date(Date.now() + 30 * 86_400_000).toISOString(), JSON.stringify(OP)])).rows[0].r;
  const openRefId = String((openRef.item as J | undefined)?.id ?? openRef.id ?? "");
  const ent6 = (await db.query<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('tool', '[128] Cleat', '[128] cleat') RETURNING id::text`)).rows[0].id;
  await rawBot(ent6, ", 'item', $3", [openRefId]);
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await review(60, "1 minute");
  const noDueRef = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, NULL, NULL, NULL, false, $2::jsonb) AS r`, ["[128] someday the mast", JSON.stringify(OP)])).rows[0].r;
  const noDueRefId = String((noDueRef.item as J | undefined)?.id ?? noDueRef.id ?? "");
  const ent7 = (await db.query<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('tool', '[128] Davit', '[128] davit') RETURNING id::text`)).rows[0].id;
  await rawBot(ent7, ", 'item', $3", [noDueRefId]);
  await db.query(`SELECT * FROM ob1_rebuild_priority_projection()`);
  await review(60, "1 minute");
  assert(!(await pending(ent6, "stale")) && !!(await pending(ent7, "stale")),
    `an entity's 90-day-old statement due when an item due next month is stays in force; one due when an item with no due time is goes stale`);

  // Review pass 6. A decision suppresses only while its statements are those decided on: accepting an overdue finding
  // with a new due time, which then passes, raises the new deadline's finding at once.
  const mvT = await thought("[128] a note whose deadline moves");
  await db.query(`SELECT assert_priority('thought', $1, 3, $2::timestamptz, NULL, NULL, NULL, NULL, false, $3::jsonb)`,
    [mvT, new Date(Date.now() - 86_400_000).toISOString(), JSON.stringify(OP)]);
  await review(60, "1 minute");
  const mvf = await pending(mvT, "overdue");
  const mvDue = new Date(Date.now() + 2 * 86_400_000).toISOString();
  await decide(mvf!.id, "accept", { level: 3, due: mvDue });
  await review(60, "1 day");
  const heldBack = !(await pending(mvT, "overdue"));
  await review(60, "3 days");
  assert(heldBack && !!(await pending(mvT, "overdue")), `a moved deadline holds no finding while ahead, and once it passes is raised at once, not held for the window`);

  // The operator's counted statement is its stance: an older operator key's 4 beside a newer operator key's 1, the
  // source's 1 — no disagreement.
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[128] op2', 'operator')`);
  const OP2 = { name: "[128] op2", agent_id: await idOfAgent("[128] op2"), scope: "write" };
  const twoOpT = await thought("[128] a note two operator keys stated on");
  await put("thought", twoOpT, 4, OP2);
  await Bun.sleep(5);
  await put("thought", twoOpT, 1, OP);
  await sourced("thought", twoOpT, 1);
  await review(60, "1 minute");
  assert(!(await pending(twoOpT, "disagree")), `an older operator key's 4 raises no disagreement when the newer operator statement, the counted one, agrees with the source`);

  // A moot finding past the window is pruned; a decided one stays.
  const mootCount = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM priority_findings WHERE status = 'moot'`)).rows[0].n;
  const decidedCount = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM priority_findings WHERE status IN ('accepted', 'rejected')`)).rows[0].n;
  const decidedBefore = await decidedCount();
  await review(60, "400 days");
  assert(await mootCount() === 0 || (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM priority_findings WHERE status = 'moot' AND moot_at < now() + interval '340 days'`)).rows[0].n === 0,
    `moot findings older than the window are pruned`);
  assert(await decidedCount() === decidedBefore, `decided findings stay (${decidedBefore})`);

  // An overdue finding's deadline is not carried through a due reference either (review pass 6): the operator's 3 due
  // when an item since done was; re-confirming the level writes it without the reference.
  const pastItem = (await db.query<{ r: J }>(`SELECT open_item($1, NULL, $2, NULL, NULL, false, $3::jsonb) AS r`,
    ["[128] caulk the deck", new Date(Date.now() - 86_400_000).toISOString(), JSON.stringify(OP)])).rows[0].r;
  const pastItemId = String((pastItem.item as J | undefined)?.id ?? pastItem.id ?? "");
  const refOpT = await thought("[128] the operator's word, due when a done item was");
  await db.query(`SELECT assert_priority('thought', $1, 3, NULL, NULL, 'item', $2, NULL, false, $3::jsonb)`, [refOpT, pastItemId, JSON.stringify(OP)]);
  await db.query(`SELECT set_item_status($1, 'done', NULL, $2::jsonb)`, [pastItemId, JSON.stringify(OP)]);
  await review(60, "1 minute");
  const rof6 = await pending(refOpT, "overdue");
  const racc = rof6 ? await decide(rof6.id, "accept", { level: 3 }) : { ok: false };
  const refOpRow = (await db.query<{ due_ref_key: string | null }>(`SELECT due_ref_key FROM ob1_priority_open('thought', $1) WHERE maker_name = '[128] op'`, [refOpT])).rows;
  assert(!!rof6 && racc.ok === true && refOpRow.length === 1 && refOpRow[0].due_ref_key === null,
    `re-confirming an overdue finding's level drops the due reference that made it overdue (${JSON.stringify(refOpRow)})`);

  // A re-apply keeps the rows and replaces the functions as they were.
  const count = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM priority_findings`)).rows[0].n;
  const n = await count();
  await reapply(file.slice(0, 4));
  assert(await count() === n && (await review()).ok === true, `a re-apply keeps the findings and the scan answers (${n})`);
}

console.log("\n[129] Migration 139: forget a thought — refused CITED while an active citation leans on it, nothing touched; then forgotten: no row anywhere holds its text or its id (the log's events redacted in place, kept with their actor; the child's derived_from stripped and the child listed; the relation facet targeting it, the expired citation of it, the page section built on it with the page re-rendered, the priority statements on it, on its open item and taking a due time from it, the item with its events and a close proposal citing it, its deliverable's events, the query log's references), each counted in the evidence; the projections without drift; the ledger's row; the same text refused OB005 on capture and on edit unless reinstated; a twin's text kept and named; forgetting again FORGOTTEN, an unknown id NOT_FOUND; the redact amendment refusing each unlawful change; the guards refusing an unrelated delete; delete_thought unchanged; the shape; a re-apply a no-op (SMD-1723)");
{
  const file = files.find((f) => /^\d{3}_forget_thought\.sql$/.test(f)) ?? "no NNN_forget_thought.sql";
  // Earlier sections re-applied 055's gate and 116's, 117's and 134's guards: put 139's back first.
  await reapply(file.slice(0, 4));
  type J = Record<string, unknown>;
  const q = async <T = J>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
  const one = async <T = J>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];
  const code = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return "taken"; } catch (e) { return String((e as { code?: string }).code ?? "?"); } };
  // An earlier section may leave the priority projection drifted (142's [128] plants statements raw): rebuilt
  // first, so a drift below is the forget's.
  const driftBefore = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_priority_projection_drift()`)).n;
  await db.query(`SELECT ob1_rebuild_priority_projection()`);
  const SECRET = "vault code 4417-ALPHA-125";
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('fg125-op', 'operator')`);
  const OP = { name: "fg125-op", scope: "write" };
  const ACT = JSON.stringify(OP);
  const thought = async (content: string, meta: J = {}) => {
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [ACT]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata, content_fingerprint) VALUES ($1, $2::jsonb, content_fingerprint_of($1)) RETURNING id`,
        [content, JSON.stringify(meta)])).rows[0].id;
    });
    return id;
  };
  const edit = async (id: string, content: string) => db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [ACT]);
    await tx.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [id, content]);
  });
  const forget = async (id: string | null) => (await one<{ r: J }>(`SELECT forget_thought($1::uuid, $2::jsonb) AS r`, [id, ACT])).r;

  // The shape: forget_thought and the ledger; the gate carries the redact arm's sentinel beside the other two.
  const fn = await one<{ n: number; c: string | null }>(`SELECT count(*)::int AS n, max(obj_description(p.oid, 'pg_proc')) AS c FROM pg_proc p WHERE p.proname = 'forget_thought'`);
  const gate = await one<{ src: string }>(`SELECT prosrc AS src FROM pg_proc WHERE proname = 'thought_audit_refuse_mutation'`);
  const lcols = (await q<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'thought_forgotten' ORDER BY ordinal_position`)).map((r) => r.c).join(",");
  assert(fn.n === 1 && /migration 139 \/ SMD-1723/i.test(fn.c ?? "") && /ob1:audit-amend-redacts-forgotten-only/.test(gate.src)
      && /ob1:audit-amend-fills-payload-only/.test(gate.src) && /ob1:audit-amend-fills-null-only/.test(gate.src)
      && lcols === "id,thought_id,forgotten_at,actor_name,actor_agent_id,fingerprints,evidence",
    `forget_thought and its comment; the gate's three named amendments; the ledger's seven columns (${lcols})`);

  // The fixture. T, edited once; a child derived from it; O, another thought, with a relation facet targeting T, an
  // expired citation of T and, for the refusal, an active one; a priority statement on T with the text in its reason,
  // one on O taking its due time from T; an open item read from T, with a statement of its own; a close proposal on
  // an item from O whose evidence is T; T a deliverable of the spec O; a page section built on T; the query log
  // naming T three ways; an entity only T names, its snapshot vector, and the record T was ingested as.
  const T = await thought(`note: ${SECRET}`, { people: ["Ada"], topic: SECRET, source: `a call about the ${SECRET}` });
  await edit(T, `note, edited: ${SECRET}`);
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [ACT]);
    await tx.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1::uuid`, [T, JSON.stringify({ note: `edited for ${SECRET}` })]);
  });
  const C = await thought("a summary built on the note");
  await db.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [C, JSON.stringify([T])]);
  const O = await thought("another thought, which stays");
  const rel = (await one<{ r: { ok?: boolean; id?: string } }>(`SELECT record_thought_relation($1::uuid, $2::uuid, 'related', 0.6, 'consolidate:t@p4', NULL, 'a', 'b', NULL) AS r`, [O, T])).r;
  await db.query(`INSERT INTO thought_facets (thought_id, kind, payload, valid_until) VALUES ($1::uuid, 'citation', jsonb_build_object('text', $3::text, 'stance', 'stated', 'source_id', $2::text), now() - interval '1 day')`, [O, T, `as it said: ${SECRET}`]);
  const active = (await one<{ id: string }>(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'citation', jsonb_build_object('text', 'leans on it', 'stance', 'stated', 'source_id', $2::text)) RETURNING id`, [O, T])).id;
  await db.query(`SELECT assert_priority('thought', $1, 4, NULL, NULL, NULL, NULL, $2, false, $3::jsonb)`, [T, `because ${SECRET}`, ACT]);
  await db.query(`SELECT assert_priority('thought', $1, 2, NULL, NULL, 'thought', $2, 'due when T is', false, $3::jsonb)`, [O, T, ACT]);
  const item = (await one<{ r: { item: { id: string } } }>(`SELECT open_item($1, NULL, NULL, $2::uuid, NULL, false, $3::jsonb) AS r`, [`call about ${SECRET}`, T, ACT])).r.item.id;
  await db.query(`SELECT assert_priority('item', $1, 3, NULL, NULL, NULL, NULL, $2, false, $3::jsonb)`, [item, `item reason ${SECRET}`, ACT]);
  await db.query(`SELECT assert_priority('thought', $1, 1, NULL, NULL, 'item', $2, 'due when the item is', false, $3::jsonb)`, [C, item, ACT]);
  const itemO = (await one<{ r: { item: { id: string } } }>(`SELECT open_item('an item of O', NULL, NULL, $1::uuid, NULL, false, $2::jsonb) AS r`, [O, ACT])).r.item.id;
  await db.query(`SELECT propose_item_close($1, 'done', $2::uuid, NULL, $3, $4::jsonb)`, [itemO, T, `done, per ${SECRET}`, ACT]);
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('fg127-decider', 'operator')`);
  const acceptedId = (await one<{ id: string }>(`SELECT id FROM open_item_close_proposals WHERE item_id = $1::uuid AND evidence_thought_id = $2::uuid`, [itemO, T])).id;
  const accepted = (await one<{ r: J }>(`SELECT decide_item_close($1::uuid, true, NULL, $2::jsonb) AS r`, [acceptedId, JSON.stringify({ name: "fg127-decider", scope: "write" })])).r;
  await db.query(`SELECT propose_item_close($1, 'done', $2::uuid, NULL, 'per O, not T', $3::jsonb)`, [item, O, ACT]);
  const tEntity = (await one<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('topic', 'Vault T Entity 127', 'vault t entity 127') RETURNING id`)).id;
  await db.query(`INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key) VALUES ($1::uuid, $2::uuid, 0.9, 'extract:m@p0')`, [T, tEntity]);
  const tfp = (await one<{ f: string }>(`SELECT content_fingerprint AS f FROM thoughts WHERE id = $1::uuid`, [T])).f;
  await db.query(`INSERT INTO ob1_embedding_snapshot (content_fingerprint, embedding_model, embedding, dims) VALUES ($1, 'm127', $2::vector, ${EMBEDDING_DIM})`, [tfp, `[${Array(EMBEDDING_DIM).fill(0.2).join(",")}]`]);
  const deliv = (await one<{ r: { event?: J } }>(`SELECT record_deliverable($1, $2, 'v1', $3::jsonb) AS r`, [T, O, ACT])).r;
  await db.query(`SELECT upsert_page('forget-125', 'Forget 125', 'topic', '{}'::jsonb, 'fg125-op', NULL)`);
  const page = (await one<{ id: string }>(`SELECT id FROM pages WHERE slug = 'forget-125'`)).id;
  await db.query(`SELECT write_page_section($1::uuid, 'facts', $2, 'generated', NULL, '{}'::jsonb, $3::uuid[], NULL, 'fg125-op')`, [page, "Ada said SECTION-125", [T]]);
  await db.query(`SELECT write_page_section($1::uuid, 'context', 'about O', 'generated', NULL, '{}'::jsonb, $2::uuid[], NULL, 'fg125-op')`, [page, [O]]);
  await db.query(`UPDATE page_sections SET pending_body_md = 'PENDING-126 draft', pending_at = now(), pending_evidence_thought_ids = $2::uuid[] WHERE page_id = $1::uuid AND section_key = 'context'`, [page, [T]]);
  await db.query(`SELECT upsert_page('forget-126-old', 'Forget 126 old', 'topic', '{}'::jsonb, 'fg125-op', NULL)`);
  const page2 = (await one<{ id: string }>(`SELECT id FROM pages WHERE slug = 'forget-126-old'`)).id;
  await db.query(`SELECT write_page_section($1::uuid, 'facts', 'HIST-126 built on T', 'generated', NULL, '{}'::jsonb, $2::uuid[], NULL, 'fg125-op')`, [page2, [T]]);
  await db.query(`SELECT write_page_section($1::uuid, 'facts', 'rewritten on O', 'generated', NULL, '{}'::jsonb, $2::uuid[], NULL, 'fg125-op')`, [page2, [O]]);
  await db.query(`INSERT INTO query_log (kind, tool, query, result_ids, result_scores) VALUES ('search', 'search', 'vault', ARRAY[$1::uuid, $2::uuid], ARRAY[0.9, 0.8]::real[])`, [T, O]);
  await db.query(`INSERT INTO query_log (kind, tool, target_id) VALUES ('action', 'update_thought', $1::uuid)`, [T]);
  await db.query(`INSERT INTO query_log (kind, tool, result_items) VALUES ('agenda', 'agenda', $1::jsonb)`, [JSON.stringify([{ kind: "item", key: O }, { kind: "item", key: T }, { kind: "item", key: item }, { kind: "ticket", key: "FG-126" }])]);
  await db.query(`INSERT INTO thought_sources (thought_id, system, identity, canonical, media_type, canonical_hash)
                  VALUES ($1::uuid, 'linear', 'FG-128', 'the canonical', 'application/json', encode(sha256(convert_to('the canonical', 'UTF8')), 'hex'))`, [T]);
  // 142's priority review: a finding on T and one on its item, which the forget deletes (merged after 139).
  await db.query(`INSERT INTO priority_findings (kind, item_kind, item_key, window_days) VALUES ('stale', 'thought', $1, 30), ('overdue', 'item', $2, 30)`, [T, item]);
  const events = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit WHERE thought_id = $1::uuid`, [T])).n;
  assert(rel.ok !== false && deliv.event !== undefined && events === 3,
    `the fixture: a relation recorded, T a deliverable, T's capture and its two edits in the log (${JSON.stringify(rel).slice(0, 60)} | ${JSON.stringify(deliv).slice(0, 80)} | ${events})`);

  // Under ob1.projecting_replay rebuild_derived refuses (REPLAYING): no half forget, the refusal the answer.
  let replaying: J = {};
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.projecting_replay', 'on', true)`);
    await tx.query(`DELETE FROM thought_facets WHERE id = $1::uuid`, [active]);
    replaying = (await tx.query<{ r: J }>(`SELECT forget_thought($1::uuid, $2::jsonb) AS r`, [T, ACT])).rows[0].r;
    throw new Error("roll back");
  }).catch(() => undefined);
  const afterReplay = await one<{ live: boolean; led: number; red: number }>(
    `SELECT EXISTS (SELECT 1 FROM thoughts WHERE id = $1::uuid) AS live, (SELECT count(*)::int FROM thought_forgotten WHERE thought_id = $1::uuid) AS led,
            (SELECT count(*)::int FROM thought_audit WHERE thought_id = $1::uuid AND redacted_at IS NOT NULL) AS red`, [T]);
  assert(replaying.ok === false && replaying.error === "REPLAYING" && (replaying.rebuild as J)?.ok === false && afterReplay.live && afterReplay.led === 0 && afterReplay.red === 0,
    `under replay the forget answers rebuild_derived's REPLAYING, with its report, and nothing is forgotten (${JSON.stringify(replaying).slice(0, 80)}; ${JSON.stringify(afterReplay)})`);

  // Above READ COMMITTED it is refused, as every priority writer is (116; review pass 7): its priority reads must
  // postdate their locks.
  let isolated = "";
  await db.transaction(async (tx) => {
    await tx.query(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
    try { await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [T, ACT]); isolated = "taken"; } catch (e) { isolated = String((e as { code?: string }).code ?? "?"); }
    throw new Error("roll back");
  }).catch(() => undefined);
  assert(isolated === "0A000", `under REPEATABLE READ the forget is refused, feature_not_supported (${isolated})`);

  // Refused CITED while an active citation leans on it (the maintainer, 2026-11-13): nothing touched.
  const cited = await forget(T);
  const untouched = await one<{ live: boolean; red: number; led: number }>(
    `SELECT EXISTS (SELECT 1 FROM thoughts WHERE id = $1::uuid) AS live,
            (SELECT count(*)::int FROM thought_audit WHERE thought_id = $1::uuid AND redacted_at IS NOT NULL) AS red,
            (SELECT count(*)::int FROM thought_forgotten WHERE thought_id = $1::uuid) AS led`, [T]);
  assert(cited.ok === false && cited.error === "CITED" && cited.cited_by === 1 && (cited.citations as J[])[0]?.id === active
      && untouched.live && untouched.red === 0 && untouched.led === 0,
    `an active citation refuses the forget, CITED with the citing row, as delete_thought; the thought, its log and the ledger untouched (${JSON.stringify(cited).slice(0, 120)})`);
  await db.query(`DELETE FROM thought_facets WHERE id = $1::uuid`, [active]);

  // Forgotten.
  const copied = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM open_item_events WHERE item_id = $1::uuid AND proposal_id = $2::uuid AND reason LIKE '%' || $3 || '%'`, [itemO, acceptedId, SECRET])).n;
  assert(copied === 1, `the fixture: the proposal citing T accepted by a second key, its reason copied onto O's item's status event (${copied}; ${JSON.stringify(accepted).slice(0, 80)})`);
  const ans = await forget(T);
  const removed = ans.removed as Record<string, number>;
  // rebuild_derived on a live thought: its entity mention and the entity only it named, and its snapshot vector; the
  // ledger holds the same counts the answer gave (review pass 5: none of these was held).
  const live = await one<{ ent: number; snap: number; ledger: J }>(`SELECT (SELECT count(*)::int FROM ob1_entities WHERE id = $1::uuid) AS ent,
    (SELECT count(*)::int FROM ob1_embedding_snapshot WHERE content_fingerprint = $2) AS snap,
    (SELECT evidence->'removed' FROM thought_forgotten WHERE thought_id = $3::uuid) AS ledger`, [tEntity, tfp, T]);
  assert(live.ent === 0 && live.snap === 0 && JSON.stringify(live.ledger) === JSON.stringify(ans.removed),
    `rebuild_derived reached the live thought's entity and snapshot vector, and the ledger holds the answer's counts (${JSON.stringify(live).slice(0, 160)})`);
  assert(ans.ok === true && removed.relations === 1 && removed.inactive_citations === 1 && removed.derived_refs === 2
      && removed.page_sections === 2 && removed.priority_statements === 4 && removed.priority_findings === 2 && removed.item_proposals === 2 && removed.item_reasons === 1 && removed.items === 1
      && removed.item_events >= 1 && removed.query_log_rows === 3 && removed.deliverable_events >= 1 && removed.audit_events === events + 1
      && JSON.stringify(ans.irreproducible) === JSON.stringify([C, page].sort()) && JSON.stringify(ans.pages) === JSON.stringify([page, page2].sort()) && ans.gone === false
      && JSON.stringify(ans.twins) === "[]" && Array.isArray(ans.outside) && (ans.outside as string[]).length === 5,
    `forgotten: each store's count in the evidence, the child and the page (whose derived_from is its sections' evidence) listed for review, and the page whose section was once built on it, no twin, the copies outside named (${JSON.stringify(removed)} | ${JSON.stringify(ans.irreproducible)} | ${JSON.stringify(ans.pages)})`);

  // The record it was ingested as, in the answer and the ledger, so a sync leaves it out (review pass 7); the ledger's
  // actor is the tombstone's, both read from the call's envelope.
  const tomb = await one<{ n: string | null; a: string | null; ln: string | null; la: string | null; src: J | null }>(
    `SELECT (SELECT actor_name FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq DESC LIMIT 1) AS n,
            (SELECT canonical_agent_id::text FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq DESC LIMIT 1) AS a,
            f.actor_name AS ln, f.actor_agent_id::text AS la, f.evidence->'source' AS src
       FROM thought_forgotten f WHERE f.thought_id = $1::uuid`, [T]);
  const fg128 = createHash("sha256").update("FG-128", "utf8").digest("hex");
  assert(JSON.stringify(ans.source) === JSON.stringify({ system: "linear", identity_sha256: fg128 }) && JSON.stringify(tomb.src) === JSON.stringify(ans.source)
      && !JSON.stringify(ans).includes("FG-128")
      && tomb.ln === "fg125-op" && tomb.ln === tomb.n && tomb.la === tomb.a,
    `the record it was ingested as named in the answer and the ledger by its identity's sha256, the identity itself nowhere in either; the ledger's actor the tombstone's (${JSON.stringify(ans.source)} | ${JSON.stringify(tomb)})`);

  // Nowhere holds the text.
  const text = await q<{ t: string; n: number }>(`
    SELECT 'thought_audit' AS t, count(*)::int AS n FROM thought_audit WHERE diff::text LIKE '%' || $1 || '%'
    UNION ALL SELECT 'thought_audit.source', count(*)::int FROM thought_audit WHERE source LIKE '%' || $1 || '%'
    UNION ALL SELECT 'thoughts', count(*)::int FROM thoughts WHERE content LIKE '%' || $1 || '%' OR metadata::text LIKE '%' || $1 || '%'
    UNION ALL SELECT 'thought_facets', count(*)::int FROM thought_facets WHERE payload::text LIKE '%' || $1 || '%'
    UNION ALL SELECT 'priority_assertions', count(*)::int FROM priority_assertions WHERE reason LIKE '%' || $1 || '%'
    UNION ALL SELECT 'open_item_events', count(*)::int FROM open_item_events WHERE text LIKE '%' || $1 || '%' OR reason LIKE '%' || $1 || '%'
    UNION ALL SELECT 'open_items', count(*)::int FROM open_items WHERE text LIKE '%' || $1 || '%'
    UNION ALL SELECT 'open_item_close_proposals', count(*)::int FROM open_item_close_proposals WHERE reason LIKE '%' || $1 || '%'
    UNION ALL SELECT 'page_sections', count(*)::int FROM page_sections WHERE body_md LIKE '%' || $1 || '%' OR COALESCE(pending_body_md, '') LIKE '%' || $1 || '%'
    UNION ALL SELECT 'page_section_revisions', count(*)::int FROM page_section_revisions WHERE body_md LIKE '%' || $1 || '%'`, [SECRET]);
  // The section built on it is gone with its revisions, and the page re-rendered without it; the page thought's own
  // log keeps its earlier render — another thought's history, the limit named: the page is listed for review.
  const section = await one<{ now: boolean; secs: number; revs: number; log: number; pend: number; hist: number }>(
    `SELECT (SELECT content LIKE '%SECTION-125%' FROM thoughts WHERE id = $1::uuid) AS now,
            (SELECT count(*)::int FROM page_sections WHERE COALESCE(pending_body_md, '') LIKE '%PENDING-126%') AS pend,
            (SELECT count(*)::int FROM page_section_revisions WHERE body_md LIKE '%HIST-126%') AS hist,
            (SELECT count(*)::int FROM page_sections WHERE body_md LIKE '%SECTION-125%') AS secs,
            (SELECT count(*)::int FROM page_section_revisions WHERE body_md LIKE '%SECTION-125%') AS revs,
            (SELECT count(*)::int FROM thought_audit WHERE thought_id = $1::uuid AND diff::text LIKE '%SECTION-125%') AS log`, [page]);
  assert(text.every((r) => r.n === 0) && section.now === false && section.secs === 0 && section.revs === 0 && section.log > 0 && section.pend === 0 && section.hist > 0,
    `no table holds the text; the section built on it gone with its revisions and the page re-rendered without it, a section holding it only as pending evidence gone too; the page's own log keeping the earlier render, and the other page's revision its earlier body, as named (${text.filter((r) => r.n > 0).map((r) => `${r.t}=${r.n}`).join(", ") || "none"}; ${JSON.stringify(section)})`);

  // Nowhere holds the id, but the log's own events (kept, redacted) and the ledger.
  const ids = await q<{ t: string; n: number }>(`
    SELECT 'thoughts' AS t, count(*)::int AS n FROM thoughts WHERE id = $1::uuid OR derived_from @> jsonb_build_array($1::text)
    UNION ALL SELECT 'thought_facets', count(*)::int FROM thought_facets WHERE payload->>'target' = $1::text OR payload->>'source_id' = $1::text OR thought_id = $1::uuid
    UNION ALL SELECT 'priority_assertions', count(*)::int FROM priority_assertions WHERE item_key = $1::text OR due_ref_key = $1::text OR item_key = $2::text OR due_ref_key = $2::text
    UNION ALL SELECT 'priority_findings', count(*)::int FROM priority_findings WHERE item_key IN ($1::text, $2::text)
    UNION ALL SELECT 'priority_current', count(*)::int FROM priority_current WHERE item_key IN ($1::text, $2::text)
    UNION ALL SELECT 'open_item_events', count(*)::int FROM open_item_events WHERE origin_thought_id = $1::uuid OR item_id::text = $2::text
    UNION ALL SELECT 'open_item_close_proposals', count(*)::int FROM open_item_close_proposals WHERE evidence_thought_id = $1::uuid
    UNION ALL SELECT 'deliverable_events', count(*)::int FROM deliverable_events WHERE thought_id = $1::uuid
    UNION ALL SELECT 'page_sections', count(*)::int FROM page_sections WHERE $1::uuid = ANY(evidence_thought_ids)
    UNION ALL SELECT 'query_log', count(*)::int FROM query_log WHERE $1::uuid = ANY(result_ids) OR target_id = $1::uuid OR result_items::text LIKE '%' || $1::text || '%'`, [T, item]);
  const kept = await one<{ n: number; red: number; actors: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE redacted_at IS NOT NULL)::int AS red, count(*) FILTER (WHERE actor_name = 'fg125-op')::int AS actors
       FROM thought_audit WHERE thought_id = $1::uuid`, [T]);
  const otherSearch = await one<{ ids: string[]; sc: number[] }>(`SELECT result_ids::text[] AS ids, result_scores AS sc FROM query_log WHERE kind = 'search' AND query = 'vault'`);
  const agendaRow = await one<{ k: string }>(`SELECT (SELECT string_agg(e->>'key', ',' ORDER BY o) FROM jsonb_array_elements(result_items) WITH ORDINALITY x(e, o)) AS k FROM query_log WHERE kind = 'agenda' AND tool = 'agenda' AND result_items::text LIKE '%FG-126%'`);
  assert(ids.every((r) => r.n === 0) && kept.n === events + 1 && kept.red === kept.n && kept.actors === kept.n
      && JSON.stringify(otherSearch.ids) === JSON.stringify([O]) && JSON.stringify(otherSearch.sc.map((x) => Math.round(x * 10) / 10)) === "[0.8]"
      && agendaRow.k === `${O},FG-126`,
    `no table holds the id; the log keeps every event of it, redacted, with its actor; the search row keeps the other result with its own score, the agenda row its other items (${agendaRow.k}; ${ids.filter((r) => r.n > 0).map((r) => `${r.t}=${r.n}`).join(", ") || "none"}; ${JSON.stringify(kept)})`);

  // The projections: no drift, and T's priority unknown.
  const drift = await one<{ p: number; i: number; d: number; lvl: number | null }>(
    `SELECT (SELECT count(*)::int FROM ob1_priority_projection_drift()) AS p, (SELECT count(*)::int FROM ob1_item_projection_drift()) AS i,
            (SELECT count(*)::int FROM ob1_deliverable_projection_drift()) AS d,
            (SELECT level FROM priority_of(jsonb_build_array(jsonb_build_object('kind', 'thought', 'key', $1::text)))) AS lvl`, [T]);
  assert(drift.p === 0 && drift.i === 0 && drift.d === 0 && drift.lvl === null,
    `no projection drifts, and priority_of answers unknown for the forgotten thought (${JSON.stringify(drift)}; ${driftBefore} drifted before this section, rebuilt)`);

  // The ledger, and the text refused on its way back — on capture and on edit — unless reinstated.
  const led = await one<{ n: number; fps: string[]; who: string | null }>(`SELECT count(*)::int AS n, max(fingerprints::text)::text[] AS fps, max(actor_name) AS who FROM thought_forgotten WHERE thought_id = $1::uuid`, [T]);
  const fpNow = (await one<{ f: string }>(`SELECT content_fingerprint_of($1) AS f`, [`note, edited: ${SECRET}`])).f;
  const fpFirst = (await one<{ f: string }>(`SELECT content_fingerprint_of($1) AS f`, [`note: ${SECRET}`])).f;
  const recapture = await code(`INSERT INTO thoughts (content) VALUES ($1)`, [`note: ${SECRET}`]);
  const reedit = await code(`UPDATE thoughts SET content = $2 WHERE id = $1::uuid`, [O, `note, edited: ${SECRET}`]);
  let reinstated = "";
  try {
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.reinstate_forgotten', 'on', true)`);
      await tx.query(`INSERT INTO thoughts (content) VALUES ($1)`, [`note: ${SECRET}`]);
      reinstated = "taken";
      throw new Error("roll back");
    });
  } catch { /* rolled back on purpose */ }
  assert(led.n === 1 && led.who === "fg125-op" && led.fps.includes(fpNow) && led.fps.includes(fpFirst)
      && recapture === "OB005" && reedit === "OB005" && reinstated === "taken",
    `one ledger row by the key, holding both texts' fingerprints; the first text refused OB005 on capture, the last on an edit of another thought; reinstated it is taken (${recapture}, ${reedit}, ${reinstated})`);

  // A twin keeps its text: forgetting one of two thoughts holding the same text leaves the fingerprint out of the
  // ledger, names the twin, and the text can still be captured.
  // The twin holds the text under a NULL key, as 018 leaves a second holder (003's unique index admits one).
  const twinA = await thought("twin text 125");
  const twinB = (await one<{ id: string }>(`INSERT INTO thoughts (content) VALUES ('twin text 125') RETURNING id`)).id;
  const tw = await forget(twinA);
  const twFps = (await one<{ f: string[] }>(`SELECT fingerprints AS f FROM thought_forgotten WHERE thought_id = $1::uuid`, [twinA])).f;
  const twinRecapture = await code(`INSERT INTO thoughts (content) VALUES ('twin text 125')`);
  assert(tw.ok === true && JSON.stringify(tw.twins) === JSON.stringify([twinB]) && twFps.length === 0 && twinRecapture === "taken",
    `a twin keeps the text: named in twins, its fingerprint left out of the ledger, the text still taken (${JSON.stringify(tw.twins)}, ${JSON.stringify(twFps)}, ${twinRecapture})`);

  // Again: FORGOTTEN with its time; an unknown id NOT_FOUND; no id refused 22023.
  const again = await forget(T), unknown = await forget("11111111-2222-4333-8444-555555555125");
  const noId = await code(`SELECT forget_thought(NULL::uuid)`);
  assert(again.ok === false && again.error === "FORGOTTEN" && typeof again.forgotten_at === "string" && unknown.error === "NOT_FOUND"
      && unknown.id === "11111111-2222-4333-8444-555555555125" && noId === "22023",
    `forgetting again is FORGOTTEN with its time, an unknown id NOT_FOUND, no id 22023 (${JSON.stringify(again).slice(0, 90)}, ${unknown.error}, ${noId})`);

  // The redact amendment refuses every change but its own; the ledger and the guards refuse the rest.
  const victim = await thought("a thought nobody is forgetting");
  const amend = (sets: string, forgetting: string) => code(
    `DO $t$ BEGIN PERFORM set_config('ob1.audit_amend', 'redact', true); PERFORM set_config('ob1.forgetting', '${forgetting}', true);
       UPDATE thought_audit SET ${sets} WHERE thought_id = '${victim}'; END $t$`);
  const standing = await amend(`diff = ob1_audit_redacted_diff(diff, action), redacted_at = now()`, victim);
  await db.query(`SELECT delete_thought($1::uuid, $2::jsonb)`, [victim, ACT]);
  const refusals = [
    standing,
    await amend(`diff = ob1_audit_redacted_diff(diff, action), redacted_at = now()`, ""),
    await amend(`diff = ob1_audit_redacted_diff(diff, action), redacted_at = now()`, T),
    await amend(`diff = '{"content": "something else"}'::jsonb, redacted_at = now()`, victim),
    await amend(`diff = ob1_audit_redacted_diff(diff, action), redacted_at = now(), actor_name = 'someone'`, victim),
    await amend(`diff = ob1_audit_redacted_diff(diff, action)`, victim),
    await code(`UPDATE thought_audit SET redacted_at = now() WHERE thought_id = $1::uuid`, [T]),
    await code(`DELETE FROM thought_audit WHERE thought_id = $1::uuid`, [T]),
    await code(`DELETE FROM thought_forgotten WHERE thought_id = $1::uuid`, [T]),
    await code(`UPDATE thought_forgotten SET evidence = '{}'::jsonb WHERE thought_id = $1::uuid`, [T]),
  ];
  const lawful = await amend(`diff = ob1_audit_redacted_diff(diff, action), redacted_at = now()`, victim);
  const twice = await amend(`diff = ob1_audit_redacted_diff(diff, action), redacted_at = now()`, victim);
  // The guards: under the forget's setting, a statement on a thought it isn't forgetting is still kept.
  await db.query(`SELECT assert_priority('thought', $1, 2, NULL, NULL, NULL, NULL, 'kept', false, $2::jsonb)`, [O, ACT]);
  const guarded = await code(`DO $t$ BEGIN PERFORM set_config('ob1.forgetting', '${T}', true); DELETE FROM priority_assertions WHERE item_key = '${O}'; END $t$`);
  // The events guard's blank (review pass 5) admits the reason alone, and only on an event whose proposal cites the
  // thought being forgotten (review pass 6: two mutants loosening it passed). An accepted proposal citing O, and the
  // event the T proposal left, are the probes.
  const itemO3 = (await one<{ r: { item: { id: string } } }>(`SELECT open_item('a third item of O', NULL, NULL, $1::uuid, NULL, false, $2::jsonb) AS r`, [O, ACT])).r.item.id;
  await db.query(`SELECT propose_item_close($1, 'done', $2::uuid, NULL, 'per O, kept', $3::jsonb)`, [itemO3, O, ACT]);
  const oProp = (await one<{ id: string }>(`SELECT id FROM open_item_close_proposals WHERE item_id = $1::uuid AND evidence_thought_id = $2::uuid`, [itemO3, O])).id;
  await db.query(`SELECT decide_item_close($1::uuid, true, NULL, $2::jsonb)`, [oProp, JSON.stringify({ name: "fg127-decider", scope: "write" })]);
  const armOther = await code(`DO $t$ BEGIN PERFORM set_config('ob1.forgetting', '${T}', true); UPDATE open_item_events SET reason = NULL WHERE proposal_id = '${oProp}'; END $t$`);
  const armColumn = await code(`DO $t$ BEGIN PERFORM set_config('ob1.forgetting', '${T}', true); UPDATE open_item_events SET reason = NULL, text = 'changed' WHERE proposal_id = '${acceptedId}'; END $t$`);
  const livingGuarded = await code(`DO $t$ BEGIN PERFORM set_config('ob1.forgetting', '${O}', true); DELETE FROM priority_assertions WHERE item_key = '${O}'; END $t$`);
  const itemGuarded = await code(`DO $t$ BEGIN PERFORM set_config('ob1.forgetting', '${T}', true); DELETE FROM open_item_events WHERE item_id = '${itemO}'; END $t$`);
  assert(refusals.every((r) => r !== "taken") && lawful === "taken" && twice !== "taken" && guarded !== "taken" && itemGuarded !== "taken" && livingGuarded !== "taken" && armOther !== "taken" && armColumn !== "taken",
    `the redact amendment takes only a deleted thought's events under the forget's setting naming it, only to the redacted diff with its stamp, once; the log refuses a DELETE; the ledger an UPDATE and a DELETE; the guards an unrelated delete under the forget, and a living thought's own under a setting naming it; the events guard's blank refuses an event whose proposal cites another thought, and a change to another column (${refusals.join(",")} | ${lawful}, ${twice} | ${guarded}, ${itemGuarded}, ${livingGuarded}, ${armOther}, ${armColumn})`);

  // A thought deleted before it is forgotten is forgotten all the same, from what the log still holds.
  const G = await thought(`deleted first: ${SECRET}-G`);
  await db.query(`SELECT delete_thought($1::uuid, $2::jsonb)`, [G, ACT]);
  const gfp = (await one<{ f: string }>(`SELECT content_fingerprint_of($1) AS f`, [`deleted first: ${SECRET}-G`])).f;
  await db.query(`INSERT INTO ob1_embedding_snapshot (content_fingerprint, embedding_model, embedding, dims) VALUES ($1, 'm126', $2::vector, ${EMBEDDING_DIM})`, [gfp, `[${Array(EMBEDDING_DIM).fill(0.1).join(",")}]`]);
  const gone = await forget(G);
  const gSnap = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_embedding_snapshot WHERE content_fingerprint = $1`, [gfp])).n;
  const gLog = await one<{ n: number; red: number; text: number }>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE redacted_at IS NOT NULL)::int AS red,
    count(*) FILTER (WHERE diff::text LIKE '%' || $2 || '%')::int AS text FROM thought_audit WHERE thought_id = $1::uuid`, [G, `${SECRET}-G`]);
  const gAgain = await forget(G);
  assert(gone.ok === true && gone.gone === true && (gone.removed as Record<string, number>).audit_events === 2 && gLog.n === 2 && gLog.red === 2 && gLog.text === 0
      && (gone.rebuild as J).snapshot_rows === 1 && gSnap === 0
      && gAgain.error === "FORGOTTEN" && await code(`INSERT INTO thoughts (content) VALUES ($1)`, [`deleted first: ${SECRET}-G`]) === "OB005",
    `a thought deleted first is forgotten all the same: gone, its snapshot vector deleted, its capture and tombstone redacted, then FORGOTTEN, its text refused (${gSnap}; ${JSON.stringify(gLog)}, ${gAgain.error})`);

  // Detach first, then forget (review pass 2): a thought deleted with its citations detached is forgotten, the
  // detached citations deleted; and an entity only it named, left with no mention by the delete, pruned.
  const D = await thought(`cited, then detached: ${SECRET}-D`);
  const citer = await thought("a thought that cites D");
  await db.query(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'citation', jsonb_build_object('text', $3::text, 'stance', 'stated', 'source_id', $2::text))`, [citer, D, `per D: ${SECRET}-D`]);
  const entity = (await one<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('topic', 'Vault D Entity 126', 'vault d entity 126') RETURNING id`)).id;
  await db.query(`INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key) VALUES ($1::uuid, $2::uuid, 0.9, 'extract:m@p0')`, [D, entity]);
  const dCited = await forget(D);
  const detached = (await one<{ r: J }>(`SELECT delete_thought($1::uuid, $2::jsonb, true) AS r`, [D, ACT])).r;
  const dGone = await forget(D);
  const dLeft = await one<{ cites: number; ent: number }>(`SELECT (SELECT count(*)::int FROM thought_facets WHERE payload::text LIKE '%' || $1 || '%') AS cites,
    (SELECT count(*)::int FROM ob1_entities WHERE id = $2::uuid) AS ent`, [`${SECRET}-D`, entity]);
  assert(dCited.error === "CITED" && detached.detached === 1 && dGone.ok === true && dGone.gone === true
      && (dGone.removed as Record<string, number>).detached_citations === 1 && (dGone.orphan_entities as number) >= 1
      && dLeft.cites === 0 && dLeft.ent === 0,
    `cited, then detached by the delete, then forgotten: the detached citation deleted, the entity only it named pruned (${dCited.error}; ${JSON.stringify(detached)}; ${JSON.stringify(dGone.removed)}; ${JSON.stringify(dLeft)})`);

  // Detached by the forget itself (review pass 8): the citing row deleted with the rest, the row still standing when
  // the record it was ingested as is read, so the ledger keeps it — delete_thought first had taken thought_sources' row.
  const X = await thought(`cited, then forgotten with detach: ${SECRET}-X`);
  const xCiter = await thought("a thought that cites X");
  await db.query(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'citation', jsonb_build_object('text', $3::text, 'stance', 'stated', 'source_id', $2::text))`, [xCiter, X, `per X: ${SECRET}-X`]);
  await db.query(`INSERT INTO thought_sources (thought_id, system, identity, canonical, media_type, canonical_hash)
                  VALUES ($1::uuid, 'linear', 'FG-128X', 'cx', 'application/json', encode(sha256(convert_to('cx', 'UTF8')), 'hex'))`, [X]);
  const xRefused = await forget(X);
  const xGone = (await one<{ r: J }>(`SELECT forget_thought($1::uuid, $2::jsonb, true) AS r`, [X, ACT])).r;
  const xLeft = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_facets WHERE payload::text LIKE '%' || $1 || '%'`, [`${SECRET}-X`])).n;
  assert(xRefused.error === "CITED" && xGone.ok === true && xGone.gone === false && (xGone.removed as Record<string, number>).detached_citations === 1 && xLeft === 0
      && JSON.stringify(xGone.source) === JSON.stringify({ system: "linear", identity_sha256: createHash("sha256").update("FG-128X", "utf8").digest("hex") }),
    `cited, refused, then forgotten with detach: the citing row deleted, the record it was ingested as kept in the ledger (${xRefused.error}; ${JSON.stringify(xGone.removed)}; ${JSON.stringify(xGone.source)}; ${xLeft})`);

  // A write that raced the forget (the maintainer, review pass 2: a second forget sweeps it): planted after T's
  // forget — a statement on T, an orphan event on the item it took, a close proposal citing it, a page section built
  // on it, a thought derived from it — the second call takes each and writes a ledger row; a third is FORGOTTEN.
  await db.query(`INSERT INTO priority_assertions (item_kind, item_key, level, reason, maker_name, maker_source, tier, asserted_at)
    VALUES ('thought', $1, 3, $2, 'fg125-op', false, 2, now())`, [T, `raced reason ${SECRET}`]);
  await db.query(`INSERT INTO open_item_events (item_id, event, status, text, actor_name, actor_proved, at)
    VALUES ($1::uuid, 'updated', 'open', $2, 'fg125-op', true, now())`, [item, `raced edit ${SECRET}`]);
  const itemO2 = (await one<{ r: { item: { id: string } } }>(`SELECT open_item('another item of O', NULL, NULL, $1::uuid, NULL, false, $2::jsonb) AS r`, [O, ACT])).r.item.id;
  // Planted raw: after the forget the writers refuse to name T, as they should; these stand for writes that landed
  // during it.
  await db.query(`INSERT INTO open_item_close_proposals (item_id, status, evidence_thought_id, reason, proposer_name, proposed_at)
    VALUES ($1::uuid, 'done', $2::uuid, $3, 'fg125-op', now())`, [itemO2, T, `raced: ${SECRET}`]);
  await db.query(`SELECT write_page_section($1::uuid, 'raced', 'RACED-126 body', 'generated', NULL, '{}'::jsonb, $2::uuid[], NULL, 'fg125-op')`, [page, [O]]);
  await db.query(`UPDATE page_sections SET evidence_thought_ids = $2::uuid[] WHERE page_id = $1::uuid AND section_key = 'raced'`, [page, [T]]);
  const raceChild = await thought("a summary that raced the forget");
  await db.query(`UPDATE thoughts SET derived_from = $2::jsonb WHERE id = $1::uuid`, [raceChild, JSON.stringify([T])]);
  const sweep = await forget(T);
  const sweepLeft = await one<{ n: number }>(`SELECT
      (SELECT count(*)::int FROM priority_assertions WHERE item_key = $1) + (SELECT count(*)::int FROM open_item_events WHERE item_id = $2::uuid)
    + (SELECT count(*)::int FROM open_item_close_proposals WHERE evidence_thought_id = $1::uuid) + (SELECT count(*)::int FROM page_sections WHERE body_md LIKE '%RACED-126%')
    + (SELECT count(*)::int FROM thoughts WHERE derived_from @> jsonb_build_array($1::text)) AS n`, [T, item]);
  const sr = sweep.removed as Record<string, number>;
  // An entity a racing extraction left with no mention (bare) goes with the next call; one carrying a priority
  // statement is kept (the maintainer, review pass 3: bare orphans alone).
  const bareOrphan = (await one<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('topic', 'Raced Entity 126', 'raced entity 126') RETURNING id`)).id;
  const keptOrphan = (await one<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('topic', 'Kept Entity 126', 'kept entity 126') RETURNING id`)).id;
  await db.query(`SELECT assert_priority('entity', $1, 2, NULL, NULL, NULL, NULL, 'kept', false, $2::jsonb)`, [keptOrphan, ACT]);
  const third = await forget(T);
  const orphansLeft = await one<{ bare: number; kept: number }>(`SELECT (SELECT count(*)::int FROM ob1_entities WHERE id = $1::uuid) AS bare,
    (SELECT count(*)::int FROM ob1_entities WHERE id = $2::uuid) AS kept`, [bareOrphan, keptOrphan]);
  assert(sweep.ok === true && sweep.gone === true && sr.priority_statements === 1 && sr.item_events === 1 && sr.item_proposals === 1
      && sr.page_sections === 1 && sr.derived_refs === 1 && sweepLeft.n === 0 && third.error === "FORGOTTEN"
      && (third.orphan_entities as number) >= 1 && orphansLeft.bare === 0 && orphansLeft.kept === 1
      && (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_forgotten WHERE thought_id = $1::uuid`, [T])).n === 2,
    `a second forget sweeps what a racing write left — the statement, the orphan event on the item it took, the proposal, the section, the child — and writes a second ledger row; a third is FORGOTTEN, pruning a bare orphan on the way and keeping one that carries a statement (${JSON.stringify(sr)}; ${sweepLeft.n}; ${third.error}; ${JSON.stringify(orphansLeft)})`);

  // Reinstated once, a text a standing thought holds is no forgotten text: a later write of it passes (review pass 4:
  // an ingest's INSERT … ON CONFLICT over a reinstated row was refused).
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.reinstate_forgotten', 'on', true)`);
    await tx.query(`INSERT INTO thoughts (content, content_fingerprint) VALUES ($1, content_fingerprint_of($1))`, [`deleted first: ${SECRET}-G`]);
  });
  const afterReinstate = await code(`INSERT INTO thoughts (content) VALUES ($1)`, [`deleted first: ${SECRET}-G`]);
  assert(afterReinstate === "taken", `a text reinstated and standing is taken again without reinstating (${afterReinstate})`);

  // delete_thought is unchanged: a deleted thought's events keep their text, and nothing enters the ledger.
  const plain = await thought("deleted, not forgotten, 125");
  const del = (await one<{ r: J }>(`SELECT delete_thought($1::uuid, $2::jsonb) AS r`, [plain, ACT])).r;
  const plainLog = await one<{ n: number; l: number }>(`SELECT count(*) FILTER (WHERE diff::text LIKE '%deleted, not forgotten, 125%')::int AS n,
    (SELECT count(*)::int FROM thought_forgotten WHERE thought_id = $1::uuid) AS l FROM thought_audit WHERE thought_id = $1::uuid`, [plain]);
  assert(del.ok === true && plainLog.n === 2 && plainLog.l === 0,
    `delete_thought keeps its events' text and writes no ledger row (${JSON.stringify(plainLog)})`);

  // A re-apply is a no-op: the ledger kept, the refusal still standing.
  await reapply(file.slice(0, 4));
  const ledAfter = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_forgotten`)).n;
  assert(ledAfter === 6 && await code(`INSERT INTO thoughts (content) VALUES ($1)`, [`note: ${SECRET}`]) === "OB005",
    `a re-apply keeps the ledger and the refusal (${ledAfter})`);
}

console.log("\n[130] Migration 143: the work-claims listing pages — list_work_claims redefined with a keyset after-cursor on (issue, piece_key, claimed_at, id), the only one of the name (115's four-argument form dropped), STABLE and not SECURITY DEFINER, its page_key and remaining columns; the walk pages each claim once to the end in that order, piece_key breaking a tie within a ticket and '' (a whole-ticket claim) sorting first, remaining counting down; a cursor at the last row an empty page; a partial cursor refused by name; a re-apply a no-op (SMD-3606)");
{
  const file = readdirSync(MIGRATIONS).find((m) => /^\d{3}_work_claims_cursor\.sql$/.test(m))!;
  assert((await functionsNamed("list_work_claims")) === 1,
    `list_work_claims is the only one of the name (${await functionsNamed("list_work_claims")}; its last definer ${lastDefinerOf("list_work_claims")})`);
  const meta = (await db.query<{ provolatile: string; prosecdef: boolean; args: string; out: string }>(
    `SELECT provolatile, prosecdef, pg_get_function_identity_arguments(oid) AS args, pg_get_function_result(oid) AS out FROM pg_proc WHERE proname = 'list_work_claims'`)).rows[0];
  assert(meta.provolatile === "s" && meta.prosecdef === false && /p_after_issue text/.test(meta.args) && /p_after_claimed_at timestamp with time zone/.test(meta.args) && /p_after_id uuid/.test(meta.args) && /page_key text/.test(meta.out) && /remaining bigint/.test(meta.out),
    `list_work_claims is STABLE, not SECURITY DEFINER, takes the four cursor arguments and returns page_key and remaining (${meta.provolatile}, ${meta.prosecdef})`);

  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('cur-h', 'agent')`);
  const hid = String((await db.query<{ id: string }>(`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'cur-h'`)).rows[0].id);
  const H = JSON.stringify({ name: "cur-h", agent_id: hid });
  const claim = (issue: string, piece: string | null) => db.query(`SELECT claim_work($1, $2, NULL, 14400, NULL, $3::jsonb)`, [issue, piece, H]);
  // Two pieces of one ticket are different work; a whole-ticket claim and a piece are the same, so a ticket here is whole or pieced, never both.
  await claim("SMD-8201", "PR 1");
  await claim("SMD-8201", "PR 2");
  await claim("SMD-8202", null);
  await claim("SMD-8203", "PR 1");
  await claim("SMD-8203", "PR 2");

  type Row = { issue: string; piece: string | null; page_key: string; remaining: number | string };
  const page = async (after: string[] | null): Promise<Row[]> =>
    (await db.query<Row>(`SELECT issue, piece, page_key, remaining FROM list_work_claims(NULL, 'cur-h', false, 2, $1, $2, $3::timestamptz, $4::uuid)`,
      [after?.[0] ?? null, after?.[1] ?? null, after?.[2] ?? null, after?.[3] ?? null])).rows;
  const label = (r: Row) => `${r.issue}/${r.piece ?? ""}`;
  const seen: string[] = [];
  const remainders: number[] = [];
  let after: string[] | null = null;
  let more = true;
  let lastKey: string[] = [];
  for (let i = 0; i < 12 && more; i++) {
    const rows = await page(after);
    if (rows.length === 0) break;
    for (const r of rows) seen.push(label(r));
    remainders.push(Number(rows[rows.length - 1].remaining));
    lastKey = JSON.parse(String(rows[rows.length - 1].page_key)) as string[];
    const left = Number(rows[rows.length - 1].remaining) - rows.length;
    more = left > 0;
    after = more ? lastKey : null;
  }
  assert(JSON.stringify(seen) === JSON.stringify(["SMD-8201/PR 1", "SMD-8201/PR 2", "SMD-8202/", "SMD-8203/PR 1", "SMD-8203/PR 2"]) && JSON.stringify(remainders) === JSON.stringify([5, 3, 1]),
    `the walk pages each claim once to the end, piece_key breaking a tie within a ticket and '' first, remaining 5,3,1 (${seen.join(",")} | ${remainders.join(",")})`);

  // A cursor at the last row is an empty next page — the walk's end, not an error.
  const beyond = await page(lastKey);
  assert(beyond.length === 0, `a cursor at the last row pages to nothing (${beyond.length})`);

  // A partial cursor — some of the four values set, not all — is refused by name (22023).
  const partial = await db.query(`SELECT * FROM list_work_claims(NULL, NULL, false, 2, 'SMD-8201', NULL, NULL, NULL)`).then(() => "listed", (e: Error) => `${String((e as { code?: string }).code ?? "?")} ${e.message.split("\n")[0]}`);
  assert(/^22023 /.test(partial) && /the after-cursor is four values/.test(partial), `a partial after-cursor is refused by name 22023 (${partial.slice(0, 90)})`);

  // A re-apply is a no-op: one function of the name, the walk still pages.
  await reapply(file.slice(0, 4));
  assert((await functionsNamed("list_work_claims")) === 1 && (await page(null)).length === 2,
    `143 applied again is a no-op: one list_work_claims, the walk still pages (${await functionsNamed("list_work_claims")})`);

  await db.exec(`UPDATE work_claims SET released_at = now(), released_by = 'cleanup', release_reason = 'test' WHERE released_at IS NULL`);
  await db.exec(`DELETE FROM ob1_agents WHERE label = 'cur-h'`);
}

console.log("\n[131] Migration 144: forget_thought runs as its owner — a SECURITY DEFINER wrapper over 139's body, its search_path pinned with pg_temp last, every ob1.* setting the migrations read but ob1.actor emptied for the call, EXECUTE not PUBLIC's but carried from 139's function's grantees, not a mere deleter's; a role holding EXECUTE alone forgets, one without is refused; a caller's temporary table shadows nothing, and its settings come back after the call; ob1_text_forgotten_at answers as the refusal trigger does; ob1_forget_leftovers names what a raced write left, until a second forget; a re-apply a no-op (SMD-1723)");
{
  const file = files.find((f) => /^\d{3}_forget_thought_definer\.sql$/.test(f)) ?? "no NNN_forget_thought_definer.sql";
  type J = Record<string, unknown>;
  const q = async <T = J>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
  const one = async <T = J>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];
  const code = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return "taken"; } catch (e) { return String((e as { code?: string }).code ?? "?"); } };
  // Roles made before the file is applied: one granted EXECUTE on 139's function (as the server group grants it),
  // which the apply carries to the wrapper; one that may delete a thought, which it does not (a delete can be undone
  // from the log, a forget cannot: review pass 1); one that may only read; one given EXECUTE by hand after.
  await db.exec(`CREATE ROLE ob1_fg130_granted NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_fg130_granted;
                 CREATE ROLE ob1_fg130_deleter NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_fg130_deleter; GRANT SELECT, DELETE ON thoughts TO ob1_fg130_deleter;
                 CREATE ROLE ob1_fg130_reader NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_fg130_reader; GRANT SELECT ON thoughts TO ob1_fg130_reader;
                 CREATE ROLE ob1_fg130_exec NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_fg130_exec`);
  // [129] re-applied 139, which put back a function running as its caller, the wrapper's grants on it: 144 now, as
  // the shipped tree has it, taking that function as the body and carrying its grantees to the wrapper.
  await db.exec(`GRANT EXECUTE ON FUNCTION forget_thought(uuid, jsonb, boolean) TO ob1_fg130_granted`);
  await reapply(file.slice(0, 4));
  await db.exec(`GRANT EXECUTE ON FUNCTION forget_thought(uuid, jsonb, boolean) TO ob1_fg130_exec`);
  const SIG = "forget_thought(uuid, jsonb, boolean)";

  // The shape: a definer; its search_path ends with pg_temp; each runtime ob1.* setting a migration reads is pinned
  // empty but ob1.actor (who forgot) — the acl_* settings are read at migration time alone. A setting a later file
  // reads and this list lacks fails here.
  const fn = await one<{ def: boolean; cfg: string[] | null; acl: string | null; c: string | null; src: string; body: string | null; bodyDef: boolean | null }>(
    `SELECT p.prosecdef AS def, p.proconfig AS cfg, p.proacl::text AS acl, obj_description(p.oid, 'pg_proc') AS c, p.prosrc AS src,
            to_regprocedure('ob1_forget_thought_body(uuid, jsonb, boolean)')::text AS body,
            (SELECT b.prosecdef FROM pg_proc b WHERE b.oid = to_regprocedure('ob1_forget_thought_body(uuid, jsonb, boolean)')) AS "bodyDef"
       FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]);
  const cfg = fn.cfg ?? [];
  const read = new Set<string>();
  for (const f of files) for (const m of readFileSync(join(MIGRATIONS, f), "utf8").matchAll(/current_setting\('(ob1\.[a-z_]+)'/g)) read.add(m[1]);
  const wanted = [...read].filter((s) => s !== "ob1.actor" && !s.startsWith("ob1.acl_")).sort();
  // The wrapper's list, as its source spells it.
  const emptied = [...(fn.src.match(/c_emptied CONSTANT text\[\] := ARRAY\[([^\]]*)\]/)?.[1] ?? "").matchAll(/'(ob1\.[a-z_]+)'/g)].map((m) => m[1]);
  const unpinned = wanted.filter((s) => !emptied.includes(s));
  const path = cfg.find((c) => c.startsWith("search_path=")) ?? "";
  assert(fn.def === true && unpinned.length === 0 && wanted.length >= 13 && !emptied.includes("ob1.actor") && /ob1_forget_thought_body\(p_id, p_actor, p_detach\)/.test(fn.src)
      && fn.body !== null && fn.bodyDef === false && /^search_path=.*\bpublic\b.*, pg_temp$/.test(path) && /migration 144/i.test(fn.c ?? ""),
    `forget_thought a SECURITY DEFINER wrapper over 139's body, its search_path ending in pg_temp, each of the ${wanted.length} runtime ob1.* settings emptied for the call but ob1.actor, its comment naming 144 (${path}; not emptied: ${unpinned.join(", ") || "none"})`);
  const may = async (role: string) => (await one<{ y: boolean }>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS y`, [role, SIG])).y;
  const leftoversFn = await one<{ def: boolean; granted: boolean; pub: boolean }>(`SELECT p.prosecdef AS def,
      has_function_privilege('ob1_fg130_granted', p.oid, 'EXECUTE') AS granted,
      EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS pub
    FROM pg_proc p WHERE p.oid = to_regprocedure('ob1_forget_leftovers()')`);
  assert(!/(^|[{,])=X/.test(fn.acl ?? "") && await may("ob1_fg130_granted") && !(await may("ob1_fg130_deleter")) && !(await may("ob1_fg130_reader")) && !(await may("public"))
      && leftoversFn.def === true && leftoversFn.granted === true && leftoversFn.pub === false,
    `EXECUTE is not PUBLIC's; the apply carried 139's function's grantee to the wrapper, and not a role that may only delete or read; ob1_forget_leftovers its owner's, granted alike (${fn.acl}; ${JSON.stringify(leftoversFn)})`);

  const ACT = JSON.stringify({ name: "fg130-op", scope: "write" });
  const thought = async (content: string) => (await one<{ id: string }>(
    `INSERT INTO thoughts (content, content_fingerprint) VALUES ($1, content_fingerprint_of($1)) RETURNING id`, [content])).id;
  /** forget_thought as `role`, in a transaction that first runs `before` (as that role). */
  const forgetAs = async (role: string, id: string, before: string[] = []) => {
    let r: J | null = null;
    let err: string | null = null;
    let after: Record<string, string> = {};
    try {
      await db.transaction(async (tx) => {
        await tx.query(`SET LOCAL ROLE ${role}`);
        for (const s of before) await tx.query(s);
        r = (await tx.query<{ r: J }>(`SELECT forget_thought($1::uuid, $2::jsonb) AS r`, [id, ACT])).rows[0].r;
        after = (await tx.query<{ a: string; f: string }>(`SELECT current_setting('ob1.audit_amend', true) AS a, current_setting('ob1.forgetting', true) AS f`)).rows[0];
      });
    } catch (e) { err = String((e as { code?: string }).code ?? (e as Error).message); }
    return { r: r as J | null, err, after };
  };

  // A role holding EXECUTE and nothing on the stores forgets: the row gone, its events redacted, the ledger written —
  // as the owner, since the role could do none of it. One without EXECUTE is refused before anything moves.
  const A = await thought("fg130: the thought a role with EXECUTE alone forgets");
  const denied = await forgetAs("ob1_fg130_reader", A);
  const stillThere = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thoughts WHERE id = $1::uuid`, [A])).n;
  const byExec = await forgetAs("ob1_fg130_exec", A);
  const aLeft = await one<{ row: number; open: number; led: number }>(`SELECT
    (SELECT count(*)::int FROM thoughts WHERE id = $1::uuid) AS row,
    (SELECT count(*)::int FROM thought_audit WHERE thought_id = $1::uuid AND redacted_at IS NULL) AS open,
    (SELECT count(*)::int FROM thought_forgotten WHERE thought_id = $1::uuid AND actor_name = 'fg130-op') AS led`, [A]);
  assert(denied.err === "42501" && stillThere === 1 && byExec.err === null && byExec.r?.ok === true && aLeft.row === 0 && aLeft.open === 0 && aLeft.led === 1,
    `a role without EXECUTE is refused (${denied.err}), the thought standing; one holding EXECUTE alone forgets it, the events redacted and the ledger naming the actor (${byExec.err}; ${JSON.stringify(aLeft)})`);

  // A caller's temporary ledger, first on its search_path, takes nothing: the pinned path reads public first. Its
  // settings, set before the call, are its own again after it: the call's ended with it.
  const B = await thought("fg130: the thought forgotten past a caller's temporary ledger");
  const shadowed = await forgetAs("ob1_fg130_exec", B, [
    `SET LOCAL search_path = pg_temp, public`,
    `CREATE TEMP TABLE thought_forgotten (id uuid DEFAULT gen_random_uuid(), thought_id uuid, forgotten_at timestamptz DEFAULT now(), actor_name text,
       actor_agent_id uuid, fingerprints text[] DEFAULT '{}', evidence jsonb) ON COMMIT DROP`,
    `SELECT set_config('ob1.audit_amend', 'backfill', true), set_config('ob1.forgetting', '00000000-0000-4000-8000-000000000130', true)`,
  ]);
  const bLed = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM public.thought_forgotten WHERE thought_id = $1::uuid`, [B])).n;
  assert(shadowed.err === null && shadowed.r?.ok === true && bLed === 1
      && shadowed.after.a === "backfill" && shadowed.after.f === "00000000-0000-4000-8000-000000000130",
    `a caller's temporary thought_forgotten first on its path takes no row (the brain's ledger has it); its ob1.audit_amend and ob1.forgetting are its own after the call (${shadowed.err}; ${bLed}; ${JSON.stringify(shadowed.after)})`);

  // Every emptied setting, set by the caller first: none is seen inside the call (a probe on the ledger's insert, the
  // body's last write, reads them; the forget's own setting is its id there), and each is the caller's after. The body
  // restores two of them itself, so only a probe of all of them tells the wrapper's work (review pass 1).
  await db.exec(`CREATE TABLE zz_fg130_seen (name text, value text);
    CREATE FUNCTION zz_fg130_probe() RETURNS trigger LANGUAGE plpgsql AS $p$
    BEGIN
      INSERT INTO zz_fg130_seen SELECT n, current_setting(n, true) FROM unnest(${"$"}${"$"}{${wanted.map((w) => `"${w}"`).join(",")}}${"$"}${"$"}::text[]) n;
      RETURN NULL;
    END $p$;
    CREATE TRIGGER zz_fg130_probe AFTER INSERT ON thought_forgotten FOR EACH ROW EXECUTE FUNCTION zz_fg130_probe()`);
  const S = await thought("fg130: the thought forgotten by a caller who set every setting first");
  let afterAll: Record<string, string> = {};
  let settingsErr: string | null = null;
  try {
    await db.transaction(async (tx) => {
      await tx.query(`SET LOCAL ROLE ob1_fg130_exec`);
      for (const w of wanted) await tx.query(`SELECT set_config($1, 'carried', true)`, [w]);
      await tx.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [S, ACT]);
      afterAll = Object.fromEntries((await tx.query<{ n: string; v: string }>(`SELECT n, current_setting(n, true) AS v FROM unnest($1::text[]) n`, [wanted])).rows.map((r) => [r.n, r.v]));
    });
  } catch (e) { settingsErr = String((e as { code?: string }).code ?? (e as Error).message); }
  const seen = await q<{ name: string; value: string }>(`SELECT name, value FROM zz_fg130_seen`);
  const carriedIn = seen.filter((r) => r.value === "carried").map((r) => r.name);
  const notBack = wanted.filter((w) => afterAll[w] !== "carried");
  await db.exec(`DROP TRIGGER zz_fg130_probe ON thought_forgotten; DROP FUNCTION zz_fg130_probe(); DROP TABLE zz_fg130_seen`);
  assert(settingsErr === null && seen.length === wanted.length && carriedIn.length === 0 && notBack.length === 0,
    `each of the ${wanted.length} settings the caller set is unseen inside the call and its own again after (${settingsErr ?? "ok"}; carried in: ${carriedIn.join(", ") || "none"}; not given back: ${notBack.join(", ") || "none"})`);

  // ob1_forgetting reads a setting that is no uuid as none, never raising: '' (what a forget's own set_config leaves
  // in a session, and the wrapper's) and a word; 139's raised 22P02 in every guard asking it.
  const reads: string[] = [];
  for (const v of ["", "not-a-uuid"]) {
    try {
      await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('ob1.forgetting', $1, true)`, [v]);
        reads.push(String((await tx.query<{ f: string | null }>(`SELECT ob1_forgetting()::text AS f`)).rows[0].f));
      });
    } catch (e) { reads.push(String((e as { code?: string }).code)); }
  }
  assert(reads.join(",") === "null,null", `ob1_forgetting reads '' and a word as none, raising nothing (${reads.join(",")})`);

  // ob1_text_forgotten_at answers as 139's refusal trigger decides, case by case: a forgotten text; one never
  // forgotten; a forgotten text under ob1.reinstate_forgotten; a forgotten text reinstated since, a thought standing
  // with it (the trigger lets it by, and the fingerprint index refuses the copy: 23505, not OB005).
  const CT = "fg130: a text forgotten, then asked after";
  const RT = "fg130: a text forgotten, then reinstated";
  const C = await thought(CT);
  const R = await thought(RT);
  for (const id of [C, R]) await one(`SELECT forget_thought($1::uuid, $2::jsonb) AS r`, [id, ACT]);
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.reinstate_forgotten', 'on', true)`);
    await tx.query(`INSERT INTO thoughts (content, content_fingerprint) VALUES ($1, content_fingerprint_of($1))`, [RT]);
  });
  const cases: { label: string; text: string; reinstate?: boolean; at: boolean; trig: string }[] = [
    { label: "forgotten", text: CT, at: true, trig: "OB005" },
    { label: "never", text: "fg130: a text never forgotten", at: false, trig: "taken" },
    { label: "reinstating", text: CT, reinstate: true, at: false, trig: "taken" },
    { label: "reinstated", text: RT, at: false, trig: "23505" },
  ];
  const rows: string[] = [];
  let agree = true;
  for (const c of cases) {
    let at: string | null = null;
    let trig = "";
    await db.transaction(async (tx) => {
      if (c.reinstate) await tx.query(`SELECT set_config('ob1.reinstate_forgotten', 'on', true)`);
      at = (await tx.query<{ at: string | null }>(`SELECT ob1_text_forgotten_at($1)::text AS at`, [c.text])).rows[0].at;
      await tx.query(`SAVEPOINT s`);
      try { await tx.query(`INSERT INTO thoughts (content, content_fingerprint) VALUES ($1, content_fingerprint_of($1))`, [c.text]); trig = "taken"; }
      catch (e) { trig = String((e as { code?: string }).code); }
      await tx.query(`ROLLBACK TO SAVEPOINT s`);
    });
    rows.push(`${c.label}: ${at === null ? "null" : "at"}/${trig}`);
    if ((at !== null) !== c.at || trig !== c.trig || (at !== null) !== (trig === "OB005")) agree = false;
  }
  const ledgered = (await one<{ at: string | null }>(`SELECT ob1_text_forgotten_at($1)::text AS at`, [CT])).at;
  const ledgerAt = (await one<{ at: string }>(`SELECT max(forgotten_at)::text AS at FROM thought_forgotten WHERE thought_id = $1::uuid`, [C])).at;
  assert(agree && ledgered === ledgerAt,
    `ob1_text_forgotten_at agrees with the refusal trigger on each case (${rows.join("; ")}), and answers the ledger's time for a forgotten text (${ledgered})`);

  // ob1_forget_leftovers: nothing for a thought forgotten whole; then a search logged with a stale result list and an
  // action on it (a write that raced the forget) are named, store by store, until a second forget sweeps them.
  const left = async (id: string) => (await q<{ store: string; n: number }>(`SELECT store, n::int AS n FROM ob1_forget_leftovers() WHERE thought_id = $1::uuid`, [id]))
    .map((r) => `${r.store}:${r.n}`).join(",");
  const before = await left(C);
  await db.query(`INSERT INTO query_log (kind, tool, query, result_ids) VALUES ('search', 'search_thoughts', 'fg130', ARRAY[$1::uuid, gen_random_uuid()])`, [C]);
  await db.query(`INSERT INTO query_log (kind, tool, target_id) VALUES ('action', 'fetch', $1::uuid)`, [C]);
  // …and an event of it not redacted, and a vector at its text's fingerprint (review pass 1: one store alone was raced).
  await db.query(`INSERT INTO thought_audit (thought_id, action, diff) VALUES ($1::uuid, 'update', '{}'::jsonb)`, [C]);
  const cFp = (await one<{ f: string }>(`SELECT fingerprints[1] AS f FROM thought_forgotten WHERE thought_id = $1::uuid`, [C])).f;
  await db.query(`INSERT INTO ob1_embedding_snapshot (content_fingerprint, embedding_model, embedding, dims) VALUES ($1, 'fg130', $2::vector, $3)`,
    [cFp, `[${new Array(EMBEDDING_DIM).fill(0).join(",")}]`, EMBEDDING_DIM]);
  const raced = await left(C);
  const again = (await one<{ r: J }>(`SELECT forget_thought($1::uuid, $2::jsonb) AS r`, [C, ACT])).r;
  const after = await left(C);
  assert(before === "" && raced === "query_log:2,snapshot_vectors:1,thought_audit:1" && again.ok === true && after === "",
    `ob1_forget_leftovers names nothing for a thought forgotten whole, the query log's two rows, the event and the vector once raced writes left them, and nothing once a second forget swept them (${before}; ${raced}; ${again.ok}; ${after})`);
  // A thought standing again under its id (reinstated) is the operator's: skipped whole.
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.reinstate_forgotten', 'on', true)`);
    await tx.query(`INSERT INTO thoughts (id, content, content_fingerprint) VALUES ($1::uuid, $2, content_fingerprint_of($2))`, [C, CT]);
  });
  await db.query(`INSERT INTO query_log (kind, tool, target_id) VALUES ('action', 'fetch', $1::uuid)`, [C]);
  assert(await left(C) === "", `a thought standing again under its id is skipped (${await left(C)})`);

  // A re-apply is a no-op: still a definer, the grant kept, PUBLIC still without EXECUTE — and a grant revoked from the
  // wrapper by hand stays revoked, the body holding none to carry back (review pass 2).
  await db.exec(`REVOKE EXECUTE ON FUNCTION forget_thought(uuid, jsonb, boolean) FROM ob1_fg130_granted`);
  await reapply(file.slice(0, 4));
  const handRevoke = await may("ob1_fg130_granted");
  const re = await one<{ def: boolean; acl: string | null }>(`SELECT prosecdef AS def, proacl::text AS acl FROM pg_proc WHERE oid = $1::regprocedure`, [SIG]);
  assert(re.def === true && !/(^|[{,])=X/.test(re.acl ?? "") && await may("ob1_fg130_exec") && !handRevoke && await code(`SELECT 1`) === "taken",
    `a re-apply keeps the definer and the grants, and restores none revoked by hand (${re.acl})`);
  await db.exec(`REVOKE ALL ON FUNCTION forget_thought(uuid, jsonb, boolean) FROM ob1_fg130_exec, ob1_fg130_granted;
                 REVOKE ALL ON FUNCTION ob1_forget_thought_body(uuid, jsonb, boolean) FROM ob1_fg130_granted;
                 REVOKE ALL ON FUNCTION ob1_forget_leftovers() FROM ob1_fg130_exec, ob1_fg130_granted;
                 REVOKE ALL ON thoughts FROM ob1_fg130_deleter, ob1_fg130_reader;
                 REVOKE ALL ON SCHEMA public FROM ob1_fg130_deleter, ob1_fg130_reader, ob1_fg130_exec, ob1_fg130_granted;
                 DROP ROLE ob1_fg130_deleter; DROP ROLE ob1_fg130_reader; DROP ROLE ob1_fg130_granted`);
}

console.log("\n[132] Migration 145: release every live claim one holder holds — release_holder_claims an operator key's alone, by its agent id (an agent key, a name alone, an unclassified key refused NOT_OPERATOR; no envelope raises); a blank holder NO_HOLDER, a blank reason NO_REASON; it ends the holder's live claims (unreleased and unexpired) with the operator and reason on each, in issue order with the piece, leaving its lapsed and self-released claims and every other holder's; an unknown holder releases 0, a second call 0; SECURITY INVOKER not DEFINER, VOLATILE; a re-apply a no-op (SMD-3606)");
{
  const file = files.find((f) => /^\d{3}_release_holder_claims\.sql$/.test(f)) ?? "no NNN_release_holder_claims.sql";
  // [103] re-applies 115's claim_work; [126] restores the last definer's, 152's (SMD-4540). Re-affirm it here: this section makes claims with claim_work and ends them with 145's release_holder_claims.
  await restoreShipped("claim_work");
  type ClaimAns = { outcome: string; claim: { id: string } | null; token: string | null };
  type HolderOut = { ok: boolean; error?: string; kind?: string | null; message?: string; holder?: string; released?: number; claims?: { id: string; issue: string; piece: string | null }[] };
  const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
  const failure = async (sql: string, params: unknown[] = []) => {
    try { await db.query(sql, params); return "taken"; } catch (e) { return `${String((e as { code?: string }).code ?? "?")} ${String((e as Error).message).split("\n")[0]}`; }
  };
  const ansClaim = async (sql: string, params: unknown[]): Promise<ClaimAns> => {
    try { return (await db.query<{ r: ClaimAns }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, claim: null, token: null }; }
  };
  const claim = (issue: string, piece: string | null, actor: object) =>
    ansClaim(`SELECT claim_work($1, $2, NULL, 14500, NULL, $3::jsonb) AS r`, [issue, piece, JSON.stringify(actor)]);
  const selfRelease = (id: string, token: string, actor: object) =>
    db.query(`SELECT release_work_claim($1::uuid, $2, 'self-done', false, $3::jsonb)`, [id, token, JSON.stringify(actor)]);
  const age = (id: string) =>
    db.query(`UPDATE work_claims SET claimed_at = claimed_at - interval '5 hours', expires_at = expires_at - interval '5 hours' WHERE id = $1::uuid`, [id]);
  const releaseHolder = async (holder: string | null, reason: string | null, actor: unknown): Promise<HolderOut> =>
    (await one<{ r: HolderOut }>(`SELECT release_holder_claims($1, $2, $3::jsonb) AS r`, [holder, reason, actor === null ? null : JSON.stringify(actor)])).r;
  const rowOf = (id: string) =>
    one<{ released_at: string | null; released_by: string | null; agent: string | null; kind: string | null; reason: string | null }>(
      `SELECT released_at::text, released_by, released_by_agent_id::text AS agent, released_by_kind AS kind, release_reason AS reason FROM work_claims WHERE id = $1::uuid`, [id]);
  const liveFor = async (name: string) => Number((await one<{ n: number }>(`SELECT count(*)::int AS n FROM work_claims WHERE holder_name = $1 AND released_at IS NULL AND expires_at > now()`, [name])).n);

  await db.exec(`SELECT set_agent_kind('[132] op', 'operator'); SELECT set_agent_kind('[132] h', 'agent'); SELECT set_agent_kind('[132] h2', 'agent'); INSERT INTO ob1_agents (label) VALUES ('[132] plain') ON CONFLICT DO NOTHING`);
  const idOf = async (label: string) => (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).id;
  const OP = { name: "[132] op", agent_id: await idOf("[132] op") };
  const H = { name: "[132] h", agent_id: await idOf("[132] h") };
  const H2 = { name: "[132] h2", agent_id: await idOf("[132] h2") };
  const PLAIN = { name: "[132] plain", agent_id: await idOf("[132] plain") };
  // Clear any cap a prior section (140's [126]) left standing — even a stored bad one, which set_work_claim_cap ends without reading — so claim_work takes every claim here.
  await db.query(`SELECT set_work_claim_cap(NULL, $1::jsonb)`, [JSON.stringify(OP)]);

  // H holds five: three live, one aged to lapsed, one it released itself. H2 holds one. (piece "PR 2" rides one, so the reply carries it.)
  const live1 = await claim("SMD-5101", null, H);
  const live2 = await claim("SMD-5102", "PR 2", H);
  const live3 = await claim("SMD-5103", null, H);
  const lapsed = await claim("SMD-5104", null, H);
  const selfGone = await claim("SMD-5105", null, H);
  const otherLive = await claim("SMD-5200", null, H2);
  await age(lapsed.claim!.id);
  await selfRelease(selfGone.claim!.id, selfGone.token!, H);

  // The function: one of the name, SECURITY INVOKER (not DEFINER), VOLATILE, 145's comment.
  const meta = await one<{ d: boolean; v: string; c: string | null }>(
    `SELECT p.prosecdef AS d, p.provolatile AS v, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = 'release_holder_claims(text, text, jsonb)'::regprocedure`);
  assert(meta.d === false && meta.v === "v" && /[Mm]igration 145 \/ SMD-3606/.test(meta.c ?? "") && (await functionsNamed("release_holder_claims")) === 1,
    `release_holder_claims: SECURITY INVOKER, VOLATILE, 145's comment, the only one of the name (${meta.d}/${meta.v}/${await functionsNamed("release_holder_claims")}; its last definer ${lastDefinerOf("release_holder_claims")})`);

  // Who may: an operator key by its agent id; an agent's key, a name alone, an unclassified key refused NOT_OPERATOR saying what it is; no envelope raises; a blank holder NO_HOLDER, a blank reason NO_REASON. Nothing released.
  const byAgent = await releaseHolder("[132] h2", "nope", H);
  const byName = await releaseHolder("[132] h2", "nope", { name: "[132] op" });
  const byPlain = await releaseHolder("[132] h2", "nope", PLAIN);
  const noEnvelope = await failure(`SELECT release_holder_claims('[132] h2', 'x', NULL)`);
  const noHolder = await releaseHolder("   ", "a reason", OP);
  const noReason = await releaseHolder("[132] h2", "   ", OP);
  assert(byAgent.ok === false && byAgent.error === "NOT_OPERATOR" && byAgent.kind === "agent"
         && byName.ok === false && byName.error === "NOT_OPERATOR" && byName.kind === null && /named by its name alone$/.test(String(byName.message))
         && byPlain.ok === false && byPlain.error === "NOT_OPERATOR" && byPlain.kind === null && /is unclassified$/.test(String(byPlain.message))
         && /needs a holder: no actor envelope names one/.test(noEnvelope)
         && noHolder.ok === false && noHolder.error === "NO_HOLDER" && noReason.ok === false && noReason.error === "NO_REASON"
         && (await liveFor("[132] h")) === 3 && (await liveFor("[132] h2")) === 1,
    `an agent key, a name alone and an unclassified key answer NOT_OPERATOR, no envelope raises, a blank holder NO_HOLDER and a blank reason NO_REASON, nothing released (${byAgent.error}:${byAgent.kind}, ${byName.kind}, ${byPlain.kind}, ${noHolder.error}, ${noReason.error}, ${noEnvelope.slice(0, 40)})`);

  // The operator ends H's three live claims, each with the reason and the operator on it, in issue order with the piece; its lapsed and self-released claims and H2's stand.
  const out = await releaseHolder("[132] h", "SMD-3606 cleanup", OP);
  const cl = out.claims ?? [];
  const [r1, r2, r3, rLapsed, rSelf, rOther] = await Promise.all([live1, live2, live3, lapsed, selfGone, otherLive].map((c) => rowOf(c.claim!.id)));
  assert(out.ok === true && out.holder === "[132] h" && out.released === 3 && cl.length === 3
         && cl[0].issue === "SMD-5101" && cl[0].piece === null && cl[1].issue === "SMD-5102" && cl[1].piece === "PR 2" && cl[2].issue === "SMD-5103" && cl[2].piece === null
         && [r1, r2, r3].every((r) => r.released_at !== null && r.released_by === "[132] op" && r.agent === OP.agent_id && r.kind === "operator" && r.reason === "SMD-3606 cleanup")
         && rLapsed.released_at === null
         && rSelf.released_by === "[132] h" && rSelf.reason === "self-done"
         && rOther.released_at === null && (await liveFor("[132] h")) === 0 && (await liveFor("[132] h2")) === 1,
    `the operator ends H's three live claims with the reason, in issue order with the piece, leaving its lapsed, its self-released and H2's (released ${out.released}: ${cl.map((c) => `${c.issue}/${c.piece ?? "-"}`).join(", ")})`);

  // An unknown holder releases 0; H2's one claim releases, a second call 0 (idempotent — nothing left live).
  const unknown = await releaseHolder("nobody-holds-this", "a reason", OP);
  const h2out = await releaseHolder("[132] h2", "clear h2", OP);
  const h2again = await releaseHolder("[132] h2", "clear h2", OP);
  assert(unknown.ok === true && unknown.released === 0 && (unknown.claims ?? []).length === 0 && h2out.released === 1 && h2again.released === 0 && (await liveFor("[132] h2")) === 0,
    `an unknown holder releases 0; H2's one claim releases, a second call 0 (${unknown.released}, ${h2out.released}, ${h2again.released})`);

  // A re-apply is a no-op: one release_holder_claims.
  await reapply(file);
  assert((await functionsNamed("release_holder_claims")) === 1,
    `145 applied again is a no-op: one release_holder_claims (${await functionsNamed("release_holder_claims")})`);

  await db.exec(`UPDATE work_claims SET released_at = now(), released_by = 'cleanup', release_reason = 'test' WHERE released_at IS NULL AND holder_name IN ('[132] h', '[132] h2')`);
  await db.exec(`DELETE FROM ob1_agents WHERE label IN ('[132] op', '[132] h', '[132] h2', '[132] plain')`);
}

console.log("\n[133] Migration 148: a re-tag that came out the same settles the tags' row — update_thought records the tags' lineage when the envelope names their recipe and the row the call would leave is not the row standing: none, marked stale, at another fingerprint or under another recipe; no event and no updated_at moved by it; a re-send under the row's own recipe on its text records nothing, nor a call with no recipe; a patch that moves the tags records them with its event, as before; 099's DDL otherwise verbatim; 099 re-applied puts the old rule back and the shipped file restores it; a re-apply a no-op (SMD-2298)");
{
  // The new file first: an older section's re-apply may have left an earlier body (the SMD-3778 rule).
  await reapply("148");
  await db.exec(`DELETE FROM thoughts`);

  // The shape: one form, the new sentinel beside 099's, the comment naming the ticket.
  const body = async () => String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [UPDATE_THOUGHT_SIGNATURE])).s);
  const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [UPDATE_THOUGHT_SIGNATURE])).c ?? "";
  assert((await functionsNamed("update_thought")) === 1 && /ob1:tags-row-settled-by-its-recipe/.test(await body())
      && /ob1:pointer-write-takes-review-lock/.test(await body()) && /148 \(SMD-2298\)/.test(comment) && /099 \(SMD-3045\)/.test(comment),
    `148's one update_thought: the settling's sentinel beside 099's gate, its comment naming 148 (SMD-2298) beside 099 (SMD-3045) (${lastDefinerOf("update_thought")})`);

  // Nothing else moves: 148's DDL from the ACL capture on is 099's, less the rule's comment and condition and the
  // comment's one sentence and ticket.
  const ddl = (f: string) => { const x = readFileSync(join(MIGRATIONS, files.find((y) => y.startsWith(f))!), "utf8"); return x.slice(x.indexOf("SELECT set_config('ob1.acl_update_thought',")); };
  const as099 = ddl("148")
    .replace(/  -- third review pass\)\. A patch no extractor produced records nothing\n  -- \(SMD-1731\)\.\n(?:  -- [^\n]*\n)*  IF p_lineage \? 'metadata' AND jsonb_typeof\(p_lineage->'metadata'\) = 'object'\n[\s\S]*?\)\) THEN\n/,
      "  -- third review pass). A patch that changed nothing on standing text, or\n  -- one no extractor produced, records nothing (SMD-1731).\n  IF p_lineage ? 'metadata' AND jsonb_typeof(p_lineage->'metadata') = 'object' AND (v_diff ? 'metadata' OR NOT v_same_text) THEN\n")
    .replace(/ Since 148 \(SMD-2298\)[^.]*\./, "")
    .replace(" / 148 (SMD-2298).';", ".';");
  assert(as099 === ddl("099"), `148's update_thought DDL is 099's verbatim but for the rule and the comment's sentence (${as099.length} vs ${ddl("099").length} chars)`);

  // Behaviour. A thought captured with tags and no recipe: no tags row (a capture from before 061, or a writer's).
  const t = (await one<{ r: { id: string } }>(`SELECT upsert_thought('[133] a tagged thought about the release', '{"metadata":{"type":"note","topics":["alpha"]}}'::jsonb) AS r`)).r.id;
  const R1 = { deterministic: false, model: "m1", prompt_version: 1, prompt_hash: "h1", temperature: 0 };
  const R2 = { ...R1, model: "m2" };
  const SAME = { type: "note", topics: ["alpha"] };
  const call = (patch: unknown, lineage: unknown) => one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, p_metadata_patch => $2::jsonb, p_lineage => $3::jsonb) AS r`,
    [t, patch === null ? null : JSON.stringify(patch), lineage === null ? null : JSON.stringify(lineage)]);
  type TagsRow = { recipe: Record<string, unknown>; fp: string; stale: string | null; reason: string | null; at: string };
  const tagsRow = async () => (await q<TagsRow>(`SELECT recipe, input_fingerprints[1] AS fp, stale_since::text AS stale, stale_reason AS reason, produced_at::text || '#' || xmin::text AS at
                                                    FROM derivations WHERE artifact_kind = 'metadata' AND artifact_id = $1::uuid AND produced_by = 'metadata'`, [t]))[0];
  const fpNow = async () => String((await one<{ f: string }>(`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = $1::uuid`, [t])).f);
  const state = async () => JSON.stringify(await one(`SELECT (SELECT count(*)::int FROM thought_audit WHERE thought_id = $1::uuid) AS events, updated_at::text AS at, metadata FROM thoughts WHERE id = $1::uuid`, [t]));
  const mark = () => db.query(`UPDATE derivations SET stale_since = now(), stale_reason = 'test: the text moved' WHERE artifact_kind = 'metadata' AND artifact_id = $1::uuid`, [t]);
  const before = await state();
  const missing0 = await tagsRow();
  const r1 = await call(SAME, { metadata: R1 });
  const missing1 = await tagsRow();
  assert(missing0 === undefined && r1.r.ok && missing1?.recipe.model === "m1" && missing1.fp === (await fpNow()) && missing1.stale === null && (await state()) === before,
    `a thought with no tags row, re-tagged the same under a recipe: the row recorded at its text under that recipe; no event and no updated_at moved (${JSON.stringify(missing1)})`);
  // The same call again: the row already says so, so nothing is recorded (board-sync's re-send on every pass: no churn).
  const r2 = await call(SAME, { metadata: R1 });
  const again = await tagsRow();
  assert(r2.r.ok && again !== undefined && again.at === missing1?.at && (await state()) === before, `…a re-send under the row's own recipe on its text records nothing: produced_at unmoved (${again?.at} vs ${missing1?.at})`);
  // Marked stale (rebuild_derived's mark): the same tags under the same recipe clear it.
  await mark();
  const marked = await tagsRow();
  await call(SAME, { metadata: R1 });
  const cleared = await tagsRow();
  assert(marked?.stale !== null && cleared?.stale === null && cleared.reason === null && (await state()) === before,
    `…a row marked stale is settled by a re-tag that came out the same: stale_since and stale_reason cleared, no event (${marked?.stale} → ${cleared?.stale})`);
  // Another recipe: the row names the new one; another fingerprint: the row moves to the text.
  await call(SAME, { metadata: R2 });
  const recipe2 = await tagsRow();
  await db.query(`UPDATE derivations SET input_fingerprints = ARRAY['not-this-text'] WHERE artifact_kind = 'metadata' AND artifact_id = $1::uuid`, [t]);
  await call(SAME, { metadata: R2 });
  const refp = await tagsRow();
  assert(recipe2?.recipe.model === "m2" && refp?.fp === (await fpNow()) && (await state()) === before,
    `…a row under another recipe takes the call's, one at another fingerprint moves to the text (${recipe2?.recipe.model}, ${refp?.fp === (await fpNow())})`);
  // No recipe: a marked row stays marked, whatever the patch.
  await mark();
  await call(SAME, null);
  await call(SAME, { chunks: { deterministic: true } });
  const noRecipe = await tagsRow();
  assert(noRecipe?.stale !== null, `…a call naming no tags' recipe settles nothing: the mark stays (${noRecipe?.stale})`);
  // A patch that moves the tags records them under the recipe with its event, as 061 did.
  const moved = await call({ topics: ["beta"] }, { metadata: R1 });
  const movedRow = await tagsRow();
  const events = JSON.parse(await state()).events as number;
  assert(moved.r.ok && movedRow?.stale === null && movedRow.recipe.model === "m1" && events === JSON.parse(before).events + 1,
    `…a patch that moves the tags records the row with its event, as before (${events} events)`);

  // Review pass 1: a row whose metadata is SQL NULL (a raw writer's) takes no patch, so nothing is settled there;
  // a row in 018's state (content_fingerprint NULL) compares at its text's fingerprint, so a re-send records nothing.
  const nul = (await one<{ r: { id: string } }>(`SELECT upsert_thought('[133] a raw writer''s row with no metadata', '{"metadata":{}}'::jsonb) AS r`)).r.id;
  await db.query(`UPDATE thoughts SET metadata = NULL WHERE id = $1::uuid`, [nul]);
  const nulReply = (await one<{ r: { ok: boolean; patch_dropped?: boolean } }>(`SELECT update_thought($1::uuid, p_metadata_patch => $2::jsonb, p_lineage => $3::jsonb) AS r`,
    [nul, JSON.stringify(SAME), JSON.stringify({ metadata: R1 })])).r;
  const nulRow = (await q(`SELECT 1 FROM derivations WHERE artifact_kind = 'metadata' AND artifact_id = $1::uuid`, [nul])).length;
  // 018's state: a row moved raw onto text another row holds, its fingerprint NULL (the unique key is the other's).
  await one(`SELECT upsert_thought('[133] the twins'' text', '{"metadata":{}}'::jsonb) AS r`);
  const twin = (await one<{ r: { id: string } }>(`SELECT upsert_thought('[133] a twin row before its move', '{"metadata":{"type":"note","topics":["alpha"]}}'::jsonb) AS r`)).r.id;
  const twinCall = () => db.query(`SELECT update_thought($1::uuid, p_metadata_patch => $2::jsonb, p_lineage => $3::jsonb)`, [twin, JSON.stringify(SAME), JSON.stringify({ metadata: R1 })]);
  await db.query(`UPDATE thoughts SET content = '[133] the twins'' text', content_fingerprint = NULL WHERE id = $1::uuid`, [twin]);
  const twinFp = (await one<{ f: string | null }>(`SELECT content_fingerprint AS f FROM thoughts WHERE id = $1::uuid`, [twin])).f;
  await twinCall();
  const twinAt = (await one<{ at: string }>(`SELECT produced_at::text || '#' || xmin::text AS at FROM derivations WHERE artifact_kind = 'metadata' AND artifact_id = $1::uuid`, [twin]))?.at;
  await twinCall();
  const twinAgain = (await one<{ at: string }>(`SELECT produced_at::text || '#' || xmin::text AS at FROM derivations WHERE artifact_kind = 'metadata' AND artifact_id = $1::uuid`, [twin]))?.at;
  assert(nulReply.ok && nulReply.patch_dropped === true && nulRow === 0 && twinFp === null && twinAt !== undefined && twinAgain === twinAt,
    `…a row whose metadata is SQL NULL takes no patch and is not settled (${nulRow} row(s)); a twin row with no fingerprint is recorded once at its text's fingerprint, a re-send moving nothing (${twinAt} vs ${twinAgain})`);

  // 099 re-applied puts the old rule back: a marked row a same-tags re-tag leaves marked; the shipped file restores it.
  await mark();
  await reapply("099");
  await call({ topics: ["beta"] }, { metadata: R1 });
  const under099 = await tagsRow();
  const body099 = await body();
  await restoreShipped("update_thought");
  await call({ topics: ["beta"] }, { metadata: R1 });
  const restored = await tagsRow();
  assert(under099?.stale !== null && !/ob1:tags-row-settled-by-its-recipe/.test(body099)
      && restored?.stale === null && /ob1:tags-row-settled-by-its-recipe/.test(await body()),
    `099 re-applied: a same-tags re-tag leaves the mark (${under099?.stale !== null}); the shipped file restored, it settles it (${restored?.stale})`);

  // A re-apply is a no-op: one form, no row and no event moved.
  const rowsBefore = JSON.stringify(await q(`SELECT id, metadata, updated_at FROM thoughts ORDER BY id`));
  const derivBefore = JSON.stringify(await q(`SELECT artifact_id, recipe, input_fingerprints, stale_since, produced_at FROM derivations ORDER BY artifact_id, artifact_kind`));
  const eventsBefore = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit`)).n;
  await reapply("148");
  assert((await functionsNamed("update_thought")) === 1 && JSON.stringify(await q(`SELECT id, metadata, updated_at FROM thoughts ORDER BY id`)) === rowsBefore
      && JSON.stringify(await q(`SELECT artifact_id, recipe, input_fingerprints, stale_since, produced_at FROM derivations ORDER BY artifact_id, artifact_kind`)) === derivBefore
      && (await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit`)).n === eventsBefore,
    "148 applied again is a no-op: one update_thought, no row, lineage row or event moved");
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM derivations WHERE artifact_kind = 'metadata'`);
}

console.log("\n[134] Migration 149: thought_validity — a thought's state on three axes read from the records that exist (SMD-3887's claim-validity record): NULL NO_IDS, over 100 distinct ids TOO_MANY whole, a repeat answered once, in the order given, an unknown id found false and a forgotten one forgotten; validity unchallenged with no record (never supported), superseded by a pointer set (its writer named) and back when cleared, contested by a pending proposal on the falling side, unresolved once its text moves or the row goes stale, superseded on an accept and back on a reject (the review decided, the reviewer named), supported by a citation whose source stands and not once the source is superseded or deleted, contested and unresolved by a corrected verification by the checkpoint rule (current, earlier, unmatched) and back on a later verified; review pending, decided, checked, unchecked, none; freshness stale on a moved input, requested on a rebuild's request or a stale proposal, current once re-derived, none with no lineage; one thought unchallenged, pending and stale at once; an unread table unknown on the axes resting on it, named in unread, a role without the ledger or the verifications answered under a generic plan too, and a role without thoughts NOT_READABLE; a checkpoint compared case-blind, one at a stale stored key earlier; a source: extraction kept on a moved text, a relation's judge number, a pass-settled rejection read, an orphaned row listed; STABLE, SECURITY INVOKER; 149 applied again makes no second function (SMD-3887)");
{
  const file = files.find((f) => /^\d{3}_thought_validity\.sql$/.test(f)) ?? "no NNN_thought_validity.sql";
  type Rec = Record<string, unknown>;
  type Axis = { state: string; found?: string; records: Rec[]; kinds?: { kind: string; state: string }[] };
  type T = { id: string; found: boolean; forgotten?: boolean; forgotten_at?: string; version?: { fingerprint: string; seq: number | null }; validity: Axis; review: Axis; freshness: Axis; unread: string[] };
  type Out = { ok: boolean; error?: string; cap?: number; given?: number; thoughts?: T[] };
  const one = async <X extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<X>(sql, params)).rows[0];
  const W = { name: "[134] writer", scope: "write", agent_id: "3887a000-0000-4000-8000-000000000001" };
  const R2 = { name: "[134] reviewer", scope: "write", agent_id: "3887a000-0000-4000-8000-000000000002" };
  const V2 = { name: "[134] verifier", scope: "write", agent_id: "3887a000-0000-4000-8000-000000000003" };
  const read = async (ids: (string | null)[] | null) => (await one<{ r: Out }>(`SELECT thought_validity($1::uuid[]) AS r`, [ids])).r;
  const v = async (id: string) => (await read([id])).thoughts![0];
  const thought = async (content: string) => (await one<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, '{}'::jsonb) RETURNING id::text AS id`, [content])).id;
  const fp = async (id: string) => (await one<{ f: string }>(`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = $1::uuid`, [id])).f;
  const edit = (id: string, content: string) => db.query(`SELECT update_thought($1::uuid, $2, p_actor => $3::jsonb)`, [id, content, JSON.stringify(W)]);
  const point = (from: string, to: string | null, actor: unknown = W) =>
    db.query(`SELECT update_thought($1::uuid, p_actor => $2::jsonb, p_provenance => $3::jsonb)`, [from, JSON.stringify(actor), JSON.stringify({ supersedes: to })]);
  const propose = async (older: string, newer: string, verdict = "newer_supersedes_older") =>
    (await one<{ id: string }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, $3, 0.83, '[134]', 0.9, 'consolidate:[134]@p1', NULL, NULL, NULL, NULL)::text AS id`, [older, newer, verdict])).id;
  const review = async (id: string, decision: string, force = false) =>
    (await one<{ r: Rec }>(`SELECT review_supersession_proposal($1::uuid, $2, NULL, NULL, $3::jsonb, $4) AS r`, [id, decision, JSON.stringify(R2), force])).r;
  const lineage = (kind: string, artifact: string, inputs: string[], fps: string[], by: string) =>
    db.query(`SELECT ob1_record_derivation($1, $2::uuid, $3::uuid[], $4::text[], $5, '{"deterministic": true}'::jsonb)`, [kind, artifact, inputs, fps, by]);
  const kindState = (t: T, kind: string) => t.freshness.kinds?.find((k) => k.kind === kind)?.state ?? "absent";

  // The shape: one function, STABLE, SECURITY INVOKER, 149's comment. The partly settled file carries the stale parts'
  // file's body whole with the partly settled mark beside the validity state ([150] holds the mark and that nothing
  // else moved), as that file carries 149's with an arm for a settled part's lineage row ([139] holds the arm; both
  // SMD-4446): every row of this section reads the shipped body.
  const meta = await one<{ d: boolean; v: string; c: string | null }>(
    `SELECT p.prosecdef AS d, p.provolatile AS v, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = 'thought_validity(uuid[])'::regprocedure`);
  assert(meta.d === false && meta.v === "s" && /Migration 149 \/ SMD-3887\./.test(meta.c ?? "") && (await functionsNamed("thought_validity")) === 1,
    `thought_validity: STABLE, SECURITY INVOKER, 149's comment, the only one of the name (${meta.d}/${meta.v}; its last definer ${lastDefinerOf("thought_validity")})`);

  // The call: NULL NO_IDS; 101 distinct TOO_MANY whole; 100 distinct and a repeat answered (the cap counts distinct ids); the order given, a repeat once; an unknown id found false; 1001 ids TOO_MANY before de-duplication.
  const A = await thought("[134] A: the deploy runs at noon"), B = await thought("[134] B: the deploy runs at nine");
  const ghost = "3887f000-0000-4000-8000-0000000000ff";
  const nulls = await read(null);
  const many = await read(Array.from({ length: 101 }, (_, i) => `3887e000-0000-4000-8000-${String(i).padStart(12, "0")}`));
  const hundred = await read([...Array.from({ length: 100 }, (_, i) => `3887e000-0000-4000-8000-${String(i).padStart(12, "0")}`), "3887e000-0000-4000-8000-000000000000"]);
  const ordered = await read([B, A, B, null, ghost]);
  const flood = await read(Array.from({ length: 1001 }, () => A));
  assert(nulls.ok === false && nulls.error === "NO_IDS" && many.ok === false && many.error === "TOO_MANY" && many.cap === 100 && many.given === 101
         && hundred.ok === true && hundred.thoughts!.length === 100
         && ordered.ok === true && ordered.thoughts!.map((t) => t.id).join() === [B, A, ghost].join() && ordered.thoughts![2].found === false
         && ordered.thoughts![2].forgotten === false && Array.isArray(ordered.thoughts![2].unread) && ordered.thoughts![2].unread.length === 0
         && flood.ok === false && flood.error === "TOO_MANY" && flood.given === 1001,
    `NULL NO_IDS, 101 distinct ids TOO_MANY (given 101), 100 distinct and a repeat answered, the order given with a repeat once and a NULL skipped, an unknown id found false, 1001 ids TOO_MANY before de-duplication (${nulls.error}, ${many.error}/${many.given}, ${hundred.thoughts?.length}, ${ordered.thoughts?.map((t) => t.found).join()})`);

  // No record: unchallenged, never supported; review none; freshness none; the version is the fingerprint now and the newest event's seq.
  const plain = await v(A);
  const seqA = (await one<{ s: number }>(`SELECT max(seq)::int AS s FROM thought_audit WHERE thought_id = $1::uuid`, [A])).s;
  assert(plain.found && plain.validity.state === "unchallenged" && plain.validity.records.length === 0 && plain.review.state === "none" && plain.freshness.state === "none"
         && plain.version!.fingerprint === await fp(A) && Number(plain.version!.seq) === seqA && plain.unread.length === 0,
    `no record reads unchallenged (never supported), review none, freshness none, the version the fingerprint now and seq ${seqA} (${plain.validity.state}/${plain.review.state}/${plain.freshness.state}/${plain.version?.seq})`);

  // The pointer: set, A reads superseded by B, the writer named; cleared, A unchallenged again.
  await point(B, A);
  const pointed = await v(A);
  const pRec = pointed.validity.records.find((r) => r.kind === "pointer") as { superseded_by: string; written_by: { name: string } | null; proposal: string | null } | undefined;
  await point(B, null);
  const cleared = await v(A);
  assert(pointed.validity.state === "superseded" && pRec?.superseded_by === B && pRec?.written_by?.name === W.name && pRec?.proposal === null && cleared.validity.state === "unchallenged",
    `a pointer set reads superseded, naming the superseder and the key that wrote it; cleared, unchallenged again (${pointed.validity.state}, ${pRec?.written_by?.name}, ${cleared.validity.state})`);

  // A pending proposal: the falling side (older) contested, the other unchallenged, both review pending; the judge's number uncalibrated.
  const C = await thought("[134] C: the cache holds an hour"), D = await thought("[134] D: the cache holds a day");
  const prop = await propose(C, D);
  const [cP, dP] = (await read([C, D])).thoughts!;
  const judge = (cP.validity.records[0] as { judge?: { confidence: number; calibrated: boolean } }).judge;
  assert(cP.validity.state === "contested" && dP.validity.state === "unchallenged" && cP.review.state === "pending" && dP.review.state === "pending"
         && Number(judge?.confidence) === 0.83 && judge?.calibrated === false,
    `a pending proposal: the falling side contested, the other unchallenged, both review pending, the judge's 0.83 uncalibrated (${cP.validity.state}/${dP.validity.state}, ${cP.review.state}/${dP.review.state}, ${JSON.stringify(judge)})`);

  // Its text moved since judged: unresolved, still pending (the row is untouched).
  await edit(C, "[134] C: the cache holds an hour, or two");
  const cEdited = await v(C);
  const status = (await one<{ s: string }>(`SELECT status AS s FROM supersession_proposals WHERE id = $1::uuid`, [prop])).s;
  assert(cEdited.validity.state === "unresolved" && status === "pending" && (cEdited.validity.records[0] as { edited: { older: boolean } }).edited.older === true,
    `a side's text moved since judged reads unresolved while the row stays pending (${cEdited.validity.state}, ${status})`);

  // A forced rebuild on unmoved texts marks a proposal stale: unresolved, and the proposal kind's freshness requested.
  const E = await thought("[134] E: the queue drains nightly"), F = await thought("[134] F: the queue drains hourly");
  await propose(E, F);
  await db.query(`SELECT rebuild_derived($1::uuid, 'operator: force', false, NULL, true)`, [F]);
  const [eS, fS] = (await read([E, F])).thoughts!;
  assert(eS.validity.state === "unresolved" && kindState(fS, "proposal") === "requested" && eS.review.state === "pending",
    `a forced rebuild's stale row: the falling side unresolved, review pending, the proposal kind requested (${eS.validity.state}, ${kindState(fS, "proposal")}, ${eS.review.state})`);

  // Accepted: the older superseded, the pointer written by the proposal, the review decided by the reviewer; rejected after, the pointer cleared, unchallenged, still decided.
  const G = await thought("[134] G: the port is 8010"), H = await thought("[134] H: the port is 8011");
  const gh = await propose(G, H);
  const acc = await review(gh, "accept");
  const gAcc = await v(G);
  const gRec = gAcc.validity.records.find((r) => r.kind === "pointer") as { proposal: string | null } | undefined;
  const gRev = gAcc.review.records.find((r) => r.kind === "proposal") as { by: { name: string; pass: boolean } | null } | undefined;
  await review(gh, "reject");
  const gRej = await v(G);
  assert(acc.ok === true && gAcc.validity.state === "superseded" && gRec?.proposal === gh && gAcc.review.state === "decided" && gRev?.by?.name === R2.name && gRev?.by?.pass === false
         && gRej.validity.state === "unchallenged" && gRej.review.state === "decided",
    `accepted: superseded through the proposal, review decided by the reviewer; rejected after: unchallenged, still decided (${gAcc.validity.state}, ${gRec?.proposal === gh}, ${gRev?.by?.name}, ${gRej.validity.state})`);

  // A citation: supported while its source stands; not once the source is superseded; not once the source is deleted (detached).
  const N = await thought("[134] N: the runbook says restart twice"), S = await thought("[134] S: restart twice, the runbook"), S2 = await thought("[134] S2: restart once now");
  await db.query(`SELECT record_citation($1::uuid, $2::uuid, 'restart twice', 'stated')`, [N, S]);
  const cited = await v(N);
  await point(S2, S);
  const srcSuperseded = await v(N);
  await point(S2, null);
  await db.query(`SELECT delete_thought($1::uuid, $2::jsonb, true)`, [S, JSON.stringify(W)]);
  const srcGone = await v(N);
  assert(cited.validity.state === "supported" && srcSuperseded.validity.state === "unchallenged"
         && (srcSuperseded.validity.records[0] as { source_reads: string }).source_reads === "superseded" && srcGone.validity.state === "unchallenged",
    `a citation supports while its source stands, not once the source is superseded, not once it is deleted (${cited.validity.state}, ${srcSuperseded.validity.state}, ${srcGone.validity.state})`);

  // A deliverable: unverified reads review unchecked; corrected at the current text contested, at an earlier text unresolved, at a commit unmatched and contested; a later verified lifts it, review checked.
  const spec = await thought("[134] the spec"), out = await thought("[134] the output, first draft");
  const fp0 = await fp(out);
  await db.query(`SELECT record_deliverable($1, $2, $3, $4::jsonb)`, [out, spec, fp0, JSON.stringify(W)]);
  const unchecked = await v(out);
  await db.query(`SELECT verify_deliverable($1, 'corrected', 'review', 'the totals are wrong', $2::jsonb)`, [out, JSON.stringify(V2)]);
  const corrNow = await v(out);
  await edit(out, "[134] the output, second draft");
  const corrEarlier = await v(out);
  const out2 = await thought("[134] another output");
  await db.query(`SELECT record_deliverable($1, $2, 'c0ffee1', $3::jsonb)`, [out2, spec, JSON.stringify(W)]);
  await db.query(`SELECT verify_deliverable($1, 'corrected', 'review', 'wanting', $2::jsonb)`, [out2, JSON.stringify(V2)]);
  const corrCommit = await v(out2);
  await db.query(`SELECT verify_deliverable($1, 'verified', 'review', 'fixed now', $2::jsonb)`, [out2, JSON.stringify(V2)]);
  const lifted = await v(out2);
  const reads = (t: T) => (t.validity.records.find((r) => r.kind === "verification") as { checkpoint_reads?: string } | undefined)?.checkpoint_reads;
  const checks = (t: T) => t.review.records.filter((r) => r.kind === "verification").map((r) => String(r.status)).join();
  assert(unchecked.review.state === "unchecked" && unchecked.validity.state === "unchallenged"
         && corrNow.validity.state === "contested" && reads(corrNow) === "current" && corrNow.review.state === "checked"
         && corrEarlier.validity.state === "unresolved" && reads(corrEarlier) === "earlier"
         && corrCommit.validity.state === "contested" && reads(corrCommit) === "unmatched"
         && lifted.validity.state === "unchallenged" && lifted.review.state === "checked" && checks(lifted) === "verified,corrected",
    `a deliverable: unverified unchecked; corrected at the current text contested, at an earlier one unresolved, at a commit unmatched and contested; a later verified lifts it, every check listed newest first (${unchecked.review.state}, ${corrNow.validity.state}/${reads(corrNow)}, ${corrEarlier.validity.state}/${reads(corrEarlier)}, ${corrCommit.validity.state}/${reads(corrCommit)}, ${lifted.validity.state}, ${checks(lifted)})`);

  // Freshness: tags derived from M's text current; M edited, stale with M among the moved; a rebuild's request, requested; the producer writes again, current.
  const M = await thought("[134] M: tags come from this text");
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"type": "observation"}'::jsonb WHERE id = $1::uuid`, [M]);
  await lineage("metadata", M, [M], [await fp(M)], "[134] tags");
  const fresh = await v(M);
  await edit(M, "[134] M: tags come from this text, edited");
  const moved = await v(M);
  const movedRec = moved.freshness.records.find((r) => r.kind === "metadata") as { moved: string[]; no_pool: boolean } | undefined;
  await db.query(`SELECT rebuild_derived($1::uuid, 'operator: edit')`, [M]);
  const asked = await v(M);
  const askedRec = asked.freshness.records.find((r) => r.kind === "metadata") as { no_pool: boolean } | undefined;
  const askedKind = asked.freshness.kinds?.find((k) => k.kind === "metadata") as { no_pool?: boolean } | undefined;
  await lineage("metadata", M, [M], [await fp(M)], "[134] tags");
  const again = await v(M);
  assert(kindState(fresh, "metadata") === "current" && kindState(moved, "metadata") === "stale" && movedRec?.moved.join() === M && movedRec?.no_pool === true
         && kindState(asked, "metadata") === "requested" && askedRec?.no_pool === true && askedKind?.no_pool === true && kindState(again, "metadata") === "current",
    `freshness: current, stale once the text moves (M named moved, no pool re-runs tags), requested on a rebuild's request (no pool, on the row and the kind), current once re-derived (${kindState(fresh, "metadata")}, ${kindState(moved, "metadata")}, ${kindState(asked, "metadata")}/${askedRec?.no_pool}/${askedKind?.no_pool}, ${kindState(again, "metadata")})`);

  // A kind carries its producers and what moved under it (the record's shape).
  const movedKind = moved.freshness.kinds?.find((k) => k.kind === "metadata") as { produced_by?: string[]; moved?: string[] } | undefined;
  assert(movedKind?.produced_by?.join() === "[134] tags" && movedKind?.moved?.join() === M,
    `a kind carries its producers and what moved under it (${JSON.stringify(movedKind)})`);

  // A structured source pass (source:<system>) reads the source's record, not the text: 067 keeps it on a moved text, and so does the read.
  const SE = await thought("[134] SE: a synced ticket's text");
  const ent = (await one<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('tool', '[134] board', '[134] board') RETURNING id::text AS id`)).id;
  await db.query(`INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key) VALUES ($1::uuid, $2::uuid, 1, 'source:[134]')`, [SE, ent]);
  await lineage("entities", SE, [SE], [await fp(SE)], "source:[134]");
  await edit(SE, "[134] SE: a synced ticket's text, re-synced");
  const sourced = await v(SE);
  const sourcedKind = sourced.freshness.kinds?.find((k) => k.kind === "entities") as { moved?: string[] } | undefined;
  assert(kindState(sourced, "entities") === "current" && (sourcedKind?.moved ?? ["absent"]).length === 0,
    `a source: pass's extraction is kept on a moved text, as rebuild_derived keeps it, and its current kind names nothing moved (${kindState(sourced, "entities")}, ${JSON.stringify(sourcedKind?.moved)})`);

  // A relation carries its judge's number, uncalibrated.
  const RN = await thought("[134] RN: the newer of a related pair"), RO = await thought("[134] RO: the older of a related pair");
  await db.query(`SELECT record_thought_relation($1::uuid, $2::uuid, 'related', 0.91, 'consolidate:[134]@p1', NULL, $3, $4, '{"deterministic": false}'::jsonb)`, [RN, RO, await fp(RO), await fp(RN)]);
  const related = await v(RN);
  const relJudge = (related.freshness.records.find((r) => r.kind === "relation") as { judge?: { confidence: number; calibrated: boolean } } | undefined)?.judge;
  assert(Number(relJudge?.confidence) === 0.91 && relJudge?.calibrated === false,
    `a relation's freshness row carries its judge's 0.91, uncalibrated (${JSON.stringify(relJudge)})`);

  // A rejection the pass itself settled is standing (067 reopens it on a moved text): its proposal kind reads stale once a side moves; a key's rejection is history.
  const PS1 = await thought("[134] PS1: the older of a settled pair"), PS2 = await thought("[134] PS2: the newer of a settled pair");
  const ps = await propose(PS1, PS2);
  await db.query(`SELECT rebuild_derived($1::uuid, 'operator: force', false, NULL, true)`, [PS2]);
  await db.query(`SELECT settle_supersession_proposal($1::uuid, 'settled by the pass: no conflict found again', $2::jsonb, 'consolidate:[134]@p1', $3, $4, '{"deterministic": false}'::jsonb)`,
    [ps, JSON.stringify(W), await fp(PS1), await fp(PS2)]);
  await edit(PS1, "[134] PS1: the older of a settled pair, edited");
  const settled = await v(PS2);
  const settledStatus = (await one<{ s: string }>(`SELECT status AS s FROM supersession_proposals WHERE id = $1::uuid`, [ps])).s;
  assert(settledStatus === "rejected" && kindState(settled, "proposal") === "stale" && kindState(gRej, "proposal") === "absent",
    `a pass-settled rejection is read (stale once a side moves); a key's rejection is history (${settledStatus}, ${kindState(settled, "proposal")}, ${kindState(gRej, "proposal")})`);

  // A checkpoint is compared case-blind: the key in upper case reads current.
  const out3 = await thought("[134] an output keyed in upper case");
  await db.query(`SELECT record_deliverable($1, $2, $3, $4::jsonb)`, [out3, spec, (await fp(out3)).toUpperCase(), JSON.stringify(W)]);
  await db.query(`SELECT verify_deliverable($1, 'corrected', 'review', 'wanting', $2::jsonb)`, [out3, JSON.stringify(V2)]);
  const upper = await v(out3);
  assert(upper.validity.state === "contested" && reads(upper) === "current",
    `a checkpoint in upper case reads current (${upper.validity.state}/${reads(upper)})`);

  // A raw update of the text leaves the stored key stale (018): a checkpoint at that key reads earlier, unresolved, not current.
  const out4 = await thought("[134] an output edited by a raw update");
  await db.query(`UPDATE thoughts SET content_fingerprint = content_fingerprint_of(content) WHERE id = $1::uuid`, [out4]);
  const k0 = (await one<{ k: string }>(`SELECT content_fingerprint AS k FROM thoughts WHERE id = $1::uuid`, [out4])).k;
  await db.query(`SELECT record_deliverable($1, $2, $3, $4::jsonb)`, [out4, spec, k0, JSON.stringify(W)]);
  await db.query(`SELECT verify_deliverable($1, 'corrected', 'review', 'wanting', $2::jsonb)`, [out4, JSON.stringify(V2)]);
  await db.query(`UPDATE thoughts SET content = '[134] an output edited by a raw update, now different' WHERE id = $1::uuid`, [out4]);
  const rawEdited = await v(out4);
  const keyAfter = (await one<{ k: string }>(`SELECT content_fingerprint AS k FROM thoughts WHERE id = $1::uuid`, [out4])).k;
  assert(keyAfter === k0 && rawEdited.validity.state === "unresolved" && reads(rawEdited) === "earlier",
    `a raw text update leaves the stored key stale, and a checkpoint at it reads earlier, unresolved (${keyAfter === k0}, ${rawEdited.validity.state}/${reads(rawEdited)})`);

  // The key now is the stored one, as rebuild_derived reads it (061, 067): a stored key that is not the text's own, lineage made on it, reads current.
  const K = await thought("[134] K: a stored key that differs");
  const storedKey = "3887" + "ab".repeat(30);
  await db.query(`UPDATE thoughts SET content_fingerprint = $2, metadata = metadata || '{"type": "observation"}'::jsonb WHERE id = $1::uuid`, [K, storedKey]);
  await lineage("metadata", K, [K], [storedKey], "[134] tags");
  const keyed = await v(K);
  assert(keyed.version!.fingerprint === storedKey && kindState(keyed, "metadata") === "current",
    `a stored key that is not the text's own is the version, and lineage made on it reads current, as rebuild_derived reads it (${keyed.version?.fingerprint === storedKey}, ${kindState(keyed, "metadata")})`);

  // An orphaned row (its tags stripped): listed as orphaned, not read — freshness none.
  const O = await thought("[134] O: its tags will go");
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"type": "observation"}'::jsonb WHERE id = $1::uuid`, [O]);
  await lineage("metadata", O, [O], [await fp(O)], "[134] tags");
  await db.query(`UPDATE thoughts SET metadata = metadata - 'type' WHERE id = $1::uuid`, [O]);
  const orphan = await v(O);
  assert(orphan.freshness.state === "none" && orphan.freshness.records.length === 1 && orphan.freshness.records[0].state === "orphaned" && (orphan.freshness.kinds ?? []).length === 0,
    `an orphaned lineage row is listed as orphaned and not read: freshness none (${orphan.freshness.state}, ${orphan.freshness.records.map((r) => r.state).join()})`);

  // The three axes apart: X unchallenged (the challenger side), review pending, freshness stale, all at once.
  const X = await thought("[134] X: the newer claim"), Y = await thought("[134] Y: the older claim");
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"type": "observation"}'::jsonb WHERE id = $1::uuid`, [X]);
  await lineage("metadata", X, [X], [await fp(X)], "[134] tags");
  await propose(Y, X);
  await db.query(`UPDATE thoughts SET content = '[134] X: the newer claim, moved' WHERE id = $1::uuid`, [X]);
  const apart = await v(X);
  assert(apart.validity.state === "unchallenged" && apart.review.state === "pending" && apart.freshness.state === "stale",
    `one thought reads its three axes apart: unchallenged, pending, stale (${apart.validity.state}, ${apart.review.state}, ${apart.freshness.state})`);

  // An unread table: a role with no SELECT on 068's projection reads validity unknown (what was found could be superseded), names pointer in unread, and review stands; without derivations, freshness unknown.
  await db.exec(`DROP ROLE IF EXISTS ob1_134_reader; CREATE ROLE ob1_134_reader;
    GRANT SELECT ON thoughts, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten, settled_parts TO ob1_134_reader`);
  const asRole = async (ids: string[]) => {
    await db.exec(`SET ROLE ob1_134_reader`);
    try { return (await read(ids)).thoughts!; } finally { await db.exec(`RESET ROLE`); }
  };
  const [cNoPointer] = await asRole([D]);
  const [eNoPointer] = await asRole([E]);
  await db.exec(`REVOKE SELECT ON derivations FROM ob1_134_reader`);
  const [mNoLineage] = await asRole([M]);
  // Without the log, everything else readable: a corrected checkpoint that is neither the text's key nor the stored key cannot be placed — unknown, unresolved found, audit in unread.
  await db.exec(`GRANT SELECT ON derivations, ob1_superseded_by TO ob1_134_reader; REVOKE SELECT ON thought_audit FROM ob1_134_reader`);
  const [outNoAudit] = await asRole([out]);
  // Without the forget ledger and the verifications, under custom and generic plans: an unknown id answers forgotten null and an output reads review unknown — each read behind an IF, never a raised permission error (a guard inside one expression is still privilege-checked).
  await db.exec(`GRANT SELECT ON thought_audit TO ob1_134_reader; REVOKE SELECT ON thought_forgotten, deliverable_events FROM ob1_134_reader`);
  const asRoleSafe = async (ids: string[], plan: string) => {
    await db.exec(`SET ROLE ob1_134_reader; SET plan_cache_mode = ${plan}`);
    try { return (await read(ids)).thoughts!; }
    catch (e) { return [{ id: "raised", found: false, unread: [`raised ${String((e as { code?: string }).code ?? "?")}`] } as unknown as T]; }
    finally { await db.exec(`RESET plan_cache_mode; RESET ROLE`); }
  };
  const ledgerCustom = await asRoleSafe([ghost, out], "force_custom_plan");
  const ledgerGeneric = await asRoleSafe([ghost, out], "force_generic_plan");
  await db.exec(`GRANT SELECT ON thought_forgotten, deliverable_events TO ob1_134_reader`);
  const guarded = (r: T[]) => r.length === 2 && r[0].found === false && r[0].forgotten === null && r[0].unread.join() === "verification,forgotten"
    && r[1].review.state === "unknown" && r[1].validity.state === "unknown";
  assert(guarded(ledgerCustom) && guarded(ledgerGeneric),
    `without the forget ledger and the verifications, custom and generic plans alike: an unknown id forgotten null, the output's review and validity unknown, no permission error (${JSON.stringify(ledgerCustom[0])} | ${JSON.stringify(ledgerGeneric[0])})`);

  // Without thoughts itself: NOT_READABLE, naming it, not a raised permission error.
  await db.exec(`REVOKE SELECT ON thoughts FROM ob1_134_reader`);
  await db.exec(`SET ROLE ob1_134_reader`);
  let noThoughts: Out;
  try { noThoughts = await read([A]); }
  catch (e) { noThoughts = { ok: false, error: `raised ${String((e as { code?: string }).code ?? "?")}` }; }
  finally { await db.exec(`RESET ROLE`); }
  await db.exec(`REVOKE ALL ON thoughts, supersession_proposals, deliverable_events, thought_facets, derivations, ob1_superseded_by, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten, settled_parts FROM ob1_134_reader; DROP ROLE ob1_134_reader`);
  assert(cNoPointer.validity.state === "unknown" && cNoPointer.validity.found === "unchallenged" && cNoPointer.unread.join() === "pointer" && cNoPointer.review.state === "pending"
         && eNoPointer.validity.state === "unknown" && eNoPointer.validity.found === "unresolved"
         && mNoLineage.freshness.state === "unknown" && mNoLineage.unread.join() === "pointer,lineage"
         && outNoAudit.validity.state === "unknown" && outNoAudit.validity.found === "unresolved" && reads(outNoAudit) === "unknown" && outNoAudit.unread.join() === "audit"
         && noThoughts!.ok === false && noThoughts!.error === "NOT_READABLE",
    `an unread table: validity unknown with what was found named, pointer in unread, review standing; freshness unknown without lineage; without the log a corrected checkpoint reads unknown, validity unknown; without thoughts NOT_READABLE (${cNoPointer.validity.state}/${cNoPointer.validity.found}, ${eNoPointer.validity.found}, ${mNoLineage.freshness.state}, ${mNoLineage.unread.join()}, ${outNoAudit.validity.state}/${reads(outNoAudit)}/${outNoAudit.unread.join()})`);

  // Forgotten: found false, forgotten true with its time, no text.
  const gone = await thought("[134] forget me");
  await db.query(`SELECT forget_thought($1::uuid, $2::jsonb)`, [gone, JSON.stringify(W)]);
  const forgot = await v(gone);
  assert(forgot.found === false && forgot.forgotten === true && typeof forgot.forgotten_at === "string" && forgot.version === undefined,
    `a forgotten thought answers found false, forgotten, with its time and no version (${forgot.found}/${forgot.forgotten})`);

  // 149 applied again makes no second function. It puts its own body back, without the part's arm and without the
  // partly settled mark, so the shipped file is restored for the sections after ([139] and [150] hold what the
  // bodies read differently).
  const validitySrc = async () => String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'thought_validity(uuid[])'::regprocedure`)).s);
  const shippedValidity = await validitySrc();
  await reapply(file);
  const afterReapply = await functionsNamed("thought_validity"), reappliedValidity = await validitySrc();
  const restoredRead = await restoreShipped("thought_validity");
  assert(afterReapply === 1 && reappliedValidity !== shippedValidity && (await validitySrc()) === shippedValidity && (await functionsNamed("thought_validity")) === 1,
    `149 applied again makes no second thought_validity and puts its own body back, and the restore puts the shipped body back after it (${afterReapply}; restored ${restoredRead})`);
}

console.log("\n[135] Migration 150: rebuild_derived hands a stale tags row to the re-tag pool — the metadata arm marks the row and, with ob1_config.retag_key recorded, requeues the thought under it (enqueued, the key in pools), a live claim revoked as every arm's is; with none recorded, marked alone, unqueued; 067's function otherwise verbatim; 067 re-applied marks alone again and the shipped file restores the requeue; a re-apply a no-op (SMD-2298)");
{
  // The new file first: an older section's re-apply may have left an earlier body (the SMD-3778 rule).
  const file = await reapply("150");
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_config WHERE key = 'retag_key'`);
  const SIG = "rebuild_derived(uuid, text, boolean, text[], boolean, boolean)";
  const body = async () => String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
  const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
  // Since SMD-4446 the settled parts' file is the function's last definer, carrying this file's body: the file re-applied
  // above is 150's all the same, and its sentinel and comment are read here.
  assert((await functionsNamed("rebuild_derived")) === 1 && definedIn(file).includes("rebuild_derived") && /ob1:tags-requeued-under-retag-key/.test(await body())
      && /ob1:rebuild-acts-on-a-held-frontier/.test(await body()) && /150 \(SMD-2298\)/.test(comment),
    `150's one rebuild_derived: the tags' sentinel beside 063's, its comment naming 150 (SMD-2298) (its last definer now ${lastDefinerOf("rebuild_derived")})`);

  // Nothing else moves: 150's function is 067's, less the retag key's read and the tags' arm.
  const fn = (f: string) => { const x = readFileSync(join(MIGRATIONS, files.find((y) => y.startsWith(f))!), "utf8"); const i = x.indexOf("CREATE OR REPLACE FUNCTION rebuild_derived("); return x.slice(i, x.indexOf("\n$$;\n", i)); };
  const as067 = fn("150")
    .replace("  v_cfg_retag    text;               -- 150: db/retag.ts's recorded key, the tags' pool; NULL where unset\n", "")
    .replace("  SELECT NULLIF(value, '') INTO v_cfg_retag FROM ob1_config WHERE key = 'retag_key';\n", "")
    .replace("        -- were before 150. Before 067 the row fell to the kept arm below, unmarked", "        -- are. Before this file the row fell to the kept arm below, unmarked")
    .replace(/      WHEN 'metadata' THEN\n        -- ob1:tags-requeued-under-retag-key[\s\S]*?        END IF;\n      ELSE\n/,
      "      WHEN 'metadata' THEN\n        -- No pool re-tags a thought: marked for the operator, nothing more.\n        UPDATE derivations SET stale_since = COALESCE(stale_since, now()), stale_reason = COALESCE(stale_reason, p_reason) WHERE id = v_row.derivation_id;\n        v_marked   := v_marked + 1;\n        v_unqueued := v_unqueued + 1;\n      ELSE\n");
  assert(as067 === fn("067"), `150's rebuild_derived is 067's verbatim but for the retag key's read and the tags' arm (${as067.length} vs ${fn("067").length} chars)`);

  // Behaviour. A thought tagged under the extractor's recipe (148 records its tags row), its text moved raw.
  const R = JSON.stringify({ metadata: { deterministic: false, model: "m1", prompt_version: 1, prompt_hash: "h1", temperature: 0 } });
  const tagged = async (text: string) => {
    const id = (await one<{ r: { id: string } }>(`SELECT upsert_thought($1, '{"metadata":{"type":"note","topics":["alpha"]}}'::jsonb) AS r`, [text])).r.id;
    await db.query(`SELECT update_thought($1::uuid, p_metadata_patch => '{"type":"note","topics":["alpha"]}'::jsonb, p_lineage => $2::jsonb)`, [id, R]);
    return id;
  };
  const move = (id: string, text: string) => db.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [id, text]);
  type Rb = { ok: boolean; marked: number; unqueued: number; enqueued: number; pools: string[] };
  const rebuild = async (id: string) => (await one<{ r: Rb }>(`SELECT rebuild_derived($1::uuid, 'test: moved') AS r`, [id])).r;
  const KEY = "retag:m1@p1";
  const claim = async (id: string) => await one<{ status: string; worker_id: string | null }>(`SELECT status, worker_id FROM thought_work_claims WHERE work_type = $1 AND thought_id = $2::uuid`, [KEY, id]);
  const marked = async (id: string) => (await one<{ m: boolean }>(`SELECT stale_since IS NOT NULL AS m FROM derivations WHERE artifact_kind = 'metadata' AND artifact_id = $1::uuid`, [id]))?.m;

  // No key recorded: marked alone, unqueued, nothing pooled.
  const t1 = await tagged("[135] the first note, before its move");
  await move(t1, "[135] the first note, after its move");
  const r1 = await rebuild(t1);
  assert(r1.ok && r1.marked === 1 && r1.unqueued === 1 && r1.enqueued === 0 && (await marked(t1)) === true && (await claim(t1)) === undefined,
    `with no retag key recorded, a stale tags row is marked alone and counted unqueued, nothing pooled (${JSON.stringify(r1)})`);

  // A key recorded: marked, and the thought requeued under it, the key in pools.
  await db.query(`INSERT INTO ob1_config (key, value) VALUES ('retag_key', $1)`, [KEY]);
  const t2 = await tagged("[135] the second note, before its move");
  await move(t2, "[135] the second note, after its move");
  const r2 = await rebuild(t2);
  const c2 = await claim(t2);
  assert(r2.ok && r2.marked === 1 && r2.unqueued === 0 && r2.enqueued === 1 && r2.pools.includes(KEY) && (await marked(t2)) === true && c2?.status === "pending",
    `with ${KEY} recorded, the stale tags row is marked and the thought requeued under the key, which pools names (${JSON.stringify(r2)}; ${JSON.stringify(c2)})`);

  // A live claim on it is revoked, as every arm's requeue does: pending again, no holder.
  await db.query(`UPDATE thought_work_claims SET status = 'claimed', worker_id = 'retag-test-1', claimed_at = now(), ttl_expires_at = now() + interval '15 minutes', attempt_count = 1 WHERE work_type = $1 AND thought_id = $2::uuid`, [KEY, t2]);
  await move(t2, "[135] the second note, moved again");
  await rebuild(t2);
  const c2b = await claim(t2);
  assert(c2b?.status === "pending" && c2b.worker_id === null, `…a live claim on it is revoked, pending again with no holder (${JSON.stringify(c2b)})`);

  // An empty key is unset, as the extraction key's is.
  await db.query(`UPDATE ob1_config SET value = '' WHERE key = 'retag_key'`);
  const t4 = await tagged("[135] the fourth note, before its move");
  await move(t4, "[135] the fourth note, after its move");
  const r4 = await rebuild(t4);
  await db.query(`UPDATE ob1_config SET value = $1 WHERE key = 'retag_key'`, [KEY]);
  assert(r4.unqueued === 1 && r4.enqueued === 0 && (await claim(t4)) === undefined, `…an empty retag key is unset: marked alone (${JSON.stringify(r4)})`);

  // 067 re-applied puts the old arm back (marked alone, the key recorded or not); the shipped last definer restores the
  // requeue. That is the settled parts' file since SMD-4446, which carries 150's arm: this row holds that it does.
  const t3 = await tagged("[135] the third note, before its move");
  await move(t3, "[135] the third note, after its move");
  await reapply("067");
  const r3old = await rebuild(t3);
  const body067 = await body();
  await restoreShipped("rebuild_derived");
  await move(t3, "[135] the third note, moved again");
  const r3 = await rebuild(t3);
  assert(r3old.unqueued === 1 && r3old.enqueued === 0 && !/ob1:tags-requeued-under-retag-key/.test(body067) && r3.enqueued === 1 && (await claim(t3))?.status === "pending",
    `067 re-applied: the tags row marked alone though the key is recorded (${JSON.stringify(r3old)}); the shipped last definer restored, requeued again (${JSON.stringify(r3)})`);

  // A re-apply is a no-op: one form, no claim and no lineage row moved.
  const claimsBefore = JSON.stringify(await q(`SELECT thought_id, work_type, status FROM thought_work_claims ORDER BY thought_id, work_type`));
  const derivBefore = JSON.stringify(await q(`SELECT artifact_id, artifact_kind, stale_since FROM derivations ORDER BY artifact_id, artifact_kind`));
  await reapply("150");
  assert((await functionsNamed("rebuild_derived")) === 1 && JSON.stringify(await q(`SELECT thought_id, work_type, status FROM thought_work_claims ORDER BY thought_id, work_type`)) === claimsBefore
      && JSON.stringify(await q(`SELECT artifact_id, artifact_kind, stale_since FROM derivations ORDER BY artifact_id, artifact_kind`)) === derivBefore,
    "150 applied again is a no-op: one rebuild_derived, no claim or lineage row moved");
  await db.exec(`DELETE FROM thought_work_claims WHERE work_type = '${KEY}'`);
  await db.exec(`DELETE FROM ob1_config WHERE key = 'retag_key'`);
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM derivations WHERE artifact_kind = 'metadata'`);
}

console.log("\n[136] Migration 151: settled parts — a statement in one thought that the other of a pair settles, recorded by the pass with a quote from each, the word and its group and both fingerprints, several a pair and one statement once as the fingerprint reads it; decided by a reviewer, an accept writing no thought, a repeat refused, a reversal allowed and a decision on a row in another status than the one read refused; a row one judgement and never changed, an undecided one that is stale or at other texts deleted when its statement is judged again and the judgement a new row; a thought that is gone answered as a value; a moved text refuses the write and, unless forced, the accept, stales a pending part and queues its newer thought, a decided part standing; a deleted or forgotten thought takes its parts and their lineage; no statistics kept on its words; the proposals' grants carried; a re-apply a no-op (SMD-4446)");
{
  // A refusal's code, message and DETAIL: a constraint's own error carries the failing row there.
  const refused = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message} ${String((e as { detail?: string }).detail ?? "")}`; } };
  const count = async (sql: string, params: unknown[] = []) => (await one<{ c: number }>(sql, params)).c;
  const file = files.find((f) => f.endsWith("_settled_parts.sql")) ?? "no _settled_parts.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const src = readFileSync(join(MIGRATIONS, file), "utf8");
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await restoreShipped("record_settled_part", "review_settled_part", "rebuild_derived", "ob1_record_derivation", "derivation_descendants", "update_thought", "delete_thought", "forget_thought");

  try {
    // The shape: the table with its comment, two indexes beside the key's, three triggers (the reviewer's is 114's function),
    // the four functions and the three carried bodies, the sentinels, the kind in a validated CHECK.
    const REC = "record_settled_part(uuid, uuid, text, text, text, text, text, text, text, text, jsonb, uuid)", REV = "review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz)";  // the form the decision's later file leaves ([155])
    const WALK = "derivation_descendants(uuid, int, int)";
    const named = new RegExp(`Migration ${NUM} / SMD-4446`);
    const tableComment = (await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["settled_parts"])).c ?? "";
    const idx = await q<{ n: string; d: string }>(`SELECT indexname AS n, indexdef AS d FROM pg_indexes WHERE tablename = 'settled_parts' ORDER BY 1`);
    const idxOf = (n: string) => idx.find((i) => i.n === n)?.d ?? "";
    const trg = (await q<{ n: string; f: string }>(`SELECT t.tgname AS n, p.proname AS f FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE t.tgrelid = 'settled_parts'::regclass AND NOT t.tgisinternal ORDER BY 1`)).map((r) => `${r.n}=${r.f}`).join();
    const kindCheck = (await q<{ n: string; d: string }>(`SELECT conname AS n, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'derivations'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%artifact_kind = ANY%'`));
    const cols = (await q<{ a: string }>(`SELECT attname AS a FROM pg_attribute WHERE attrelid = 'settled_parts'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`)).map((r) => r.a).join();
    // The listing's index is the parts' listing file's, a later one ([148]), and the accepted parts' by holder the
    // read's ([149]); this file's two stand beside the key's.
    assert(named.test(tableComment) && idx.map((i) => i.n).join() === "settled_parts_accepted_holder_idx,settled_parts_listing_idx,settled_parts_newer_idx,settled_parts_one_statement,settled_parts_pkey"
        && cols === "id,older_id,newer_id,holder,holder_id,statement,shown_by,word,word_group,reason,older_fingerprint,newer_fingerprint,judge_key,judged_at,canonical_agent_id,status,reviewed_at,review_note,reviewed_by,reviewed_by_agent_id,reviewed_by_kind,accepted_forced,accepted_older_fingerprint,accepted_newer_fingerprint"
        && trg === "settled_parts_clear_accept_record=ob1_clear_part_accept_record,settled_parts_drop_derivation=ob1_drop_part_derivation,settled_parts_keep_judgement=ob1_keep_part_judgement,settled_parts_stamp_reviewer=ob1_stamp_proposal_reviewer",
      `the table, commented, its twenty-one columns, then the three an accept records, which the decision's later file adds ([155]), and no other; its two indexes beside the key's, and the listing's and the read's, which later files add; three triggers, the reviewer's running 114's function, and the one that later file adds to clear an accept's record (${idx.map((i) => i.n).join()}; ${trg}; ${cols.split(",").length} columns)`);
    // Each index by what it is, not by its name: the identity unique over the statement's fingerprint, and the newer side.
    assert(/^CREATE UNIQUE INDEX settled_parts_one_statement ON public\.settled_parts USING btree \(older_id, newer_id, holder, content_fingerprint_of\(statement\)\)$/.test(idxOf("settled_parts_one_statement"))
        && /USING btree \(newer_id\)$/.test(idxOf("settled_parts_newer_idx")),
      `the identity is unique over the pair, the holder and the statement's fingerprint, and the newer side is indexed for the cascade (${idxOf("settled_parts_one_statement").slice(-90)})`);
    for (const fn of ["record_settled_part", "review_settled_part", "ob1_drop_part_derivation", "ob1_keep_part_judgement", "rebuild_derived", "ob1_record_derivation", "derivation_descendants"])
      assert((await functionsNamed(fn)) === 1, `one ${fn} (its last definer ${lastDefinerOf(fn)})`);
    // Nothing else of rebuild_derived moves: this file's is the tags' file's (067's with the arm that feeds the re-tag
    // pool, SMD-2298), verbatim but for the part's lines. A body carried from 067 would take that arm back out.
    const rebuildIn = (f: string) => { const x = readFileSync(join(MIGRATIONS, f), "utf8"); const i = x.indexOf("CREATE OR REPLACE FUNCTION rebuild_derived("); return i < 0 ? `no rebuild_derived in ${f}` : x.slice(i, x.indexOf("\n$$;\n", i)); };
    const tagsFile = files.find((f) => f.endsWith("_rebuild_requeues_tags.sql")) ?? "no _rebuild_requeues_tags.sql";
    const asTags = rebuildIn(file)
      .replace(`  v_s            record;             -- the part, per row (${NUM})\n`, "")
      .replace("  v_stale_parts  int := 0;\n", "")
      .replace("  v_casc_part    int := 0;\n", "")
      .replace("AND v_row.artifact_kind NOT IN ('proposal', 'part');", "AND v_row.artifact_kind <> 'proposal';")
      .replace(new RegExp(`    -- ${NUM}: a part's row, tested in a statement of its own\\.[\\s\\S]*?    END IF;\\n(?=    IF v_orphan THEN\\n)`), "")
      .replace(/    IF p_input_gone AND v_row\.artifact_kind = 'part' THEN\n[\s\S]*?    END IF;\n/, "")
      .replace(/      WHEN 'part' THEN\n[\s\S]*?(?=      WHEN 'section' THEN\n)/, "")
      .replace("'stale_proposals', v_stale_props, 'stale_parts', v_stale_parts, 'kept', v_kept,", "'stale_proposals', v_stale_props, 'kept', v_kept,")
      .replace("jsonb_build_object('proposals', v_casc_prop, 'parts', v_casc_part, 'lineage_rows', v_casc_rows)", "jsonb_build_object('proposals', v_casc_prop, 'lineage_rows', v_casc_rows)");
    assert(asTags === rebuildIn(tagsFile) && /ob1:tags-requeued-under-retag-key/.test(asTags),
      `this file's rebuild_derived is ${tagsFile.slice(0, 3)}'s verbatim but for the part's lines, the arm that requeues a stale tags row with it (${asTags.length} vs ${rebuildIn(tagsFile).length} chars)`);
    for (const sig of [REC, REV, "ob1_drop_part_derivation()", "ob1_keep_part_judgement()", "rebuild_derived(uuid, text, boolean, text[], boolean, boolean)", "ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)", WALK])
      assert(new RegExp(`\\b${NUM}\\b`).test((await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [sig])).c ?? ""), `${sig}'s comment names ${NUM}`);
    const lineageComment = (await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["derivations"])).c ?? "";
    const stampComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, ["ob1_stamp_proposal_reviewer()"])).c ?? "";
    assert(new RegExp(`since ${NUM} part \\(a settled part`).test(lineageComment) && /the part''?s id for a part/.test(lineageComment) && /settled_parts_drop_derivation/.test(lineageComment)
        && /Migration 114 \/ SMD-2608/.test(stampComment) && /stamps settled_parts \(settled_parts_stamp_reviewer\)/.test(stampComment),
      "the lineage table's comment, issued again, names the ninth kind, its id and its drop trigger; 114's trigger function's names the second table it stamps");
    const walkSrc = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [WALK])).s);
    assert(/ob1:part-recorded-with-its-lineage/.test(src) && /ob1:a-part-never-writes-supersedes/.test(src) && /ob1:a-moved-text-stales-its-parts/.test(src) && /ob1:a-part-keeps-its-judgement/.test(src) && /ob1:a-decision-is-on-the-row-as-read/.test(src)
        && /ob1:a-part-is-of-the-texts-as-they-stand/.test(src) && /ob1:a-judgement-is-a-row/.test(src) && kindCheck.length === 1 && /'part'/.test(kindCheck[0].d) && !/NOT VALID/.test(kindCheck[0].d) && /'proposal', 'part', 'metadata'/.test(walkSrc) && /ob1:derivation-walk-bounded/.test(walkSrc),
      `the seven sentinels; one CHECK on the lineage kind, validated, admitting part; the walk, 026's sentinel kept, orders a part beside the proposal (${kindCheck.map((c) => c.n).join()})`);
    // No planner statistics on a thought's words: the four columns and the identity index's fingerprint, and no other column.
    const unsampled = (await q<{ a: string }>(`SELECT attname AS a FROM pg_attribute WHERE attrelid = 'settled_parts'::regclass AND attnum > 0 AND NOT attisdropped AND attstattarget = 0 ORDER BY 1`)).map((r) => r.a).join();
    const idxTarget = (await one<{ t: number | null }>(`SELECT attstattarget AS t FROM pg_attribute WHERE attrelid = 'settled_parts_one_statement'::regclass AND attnum = 4`)).t;
    assert(unsampled === "reason,review_note,shown_by,statement" && idxTarget !== null && Number(idxTarget) === 0,
      `the planner is told to keep no statistics on a part's words: the statement, the showing words, the reason and the note, and the identity index's fingerprint (${unsampled}; index ${idxTarget})`);

    // A pair, a third thought, and two classified keys.
    const JUDGE = "consolidate:stub+writer@p4d6", JUDGE2 = "consolidate:stub+writer@p4d7";
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer", prompt_version: 6 });
    type T = { id: string; fingerprint: string };
    const cap = async (content: string, at: number) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, embedding_model: EMBEDDING_MODEL }), unit(at)])).r;
    const edit = async (id: string, content: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [id, content])).r;
    const fpOf = async (id: string) => (await one<{ f: string }>(`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = $1::uuid`, [id])).f;
    const O = await cap("[136] the plan: ship the importer by Friday; the count stands at 40; the review is open", 60);
    const N = await cap("[136] the importer shipped on Thursday; the count is 52 now; the review closed", 61);
    const X = await cap("[136] a third thought, of neither", 64);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '3 days' WHERE id = $1::uuid`, [O.id]);
    const opId = (await one<{ id: string }>(`INSERT INTO ob1_agents (label, kind) VALUES ('[136] operator key', 'operator') RETURNING canonical_agent_id::text AS id`)).id;
    const agId = (await one<{ id: string }>(`INSERT INTO ob1_agents (label, kind) VALUES ('[136] agent key', 'agent') RETURNING canonical_agent_id::text AS id`)).id;
    const OP = { name: "[136] operator key", via: "consolidate", agent_id: opId };
    const AG = { name: "[136] agent key", via: "open-brain-api", agent_id: agId };

    type Part = { older: string; newer: string; holder: string; holder_id: string; statement: string; shown_by: string; word: string; grp: string; reason: string; ofp: string; nfp: string; key: string; judge_agent: string | null; judged: string; status: string; reviewed_at: string | null; note: string | null; by: string | null; agent: string | null; kind: string | null };
    const part = async (id: string) => one<Part>(`SELECT older_id::text AS older, newer_id::text AS newer, holder, holder_id::text AS holder_id, statement, shown_by, word, word_group AS grp, reason,
        older_fingerprint AS ofp, newer_fingerprint AS nfp, judge_key AS key, canonical_agent_id::text AS judge_agent, judged_at::text AS judged, status, reviewed_at::text AS reviewed_at, review_note AS note, reviewed_by AS by, reviewed_by_agent_id::text AS agent, reviewed_by_kind AS kind
      FROM settled_parts WHERE id = $1::uuid`, [id]);
    // The eleven arguments of a good part on the pair; a case replaces one.
    const base = (): unknown[] => [O.id, N.id, "older", "ship the importer by Friday", "the importer shipped on Thursday", "implements", "the later note reports the plan carried out", JUDGE, O.fingerprint, N.fingerprint, RECIPE];
    const args = (over: Record<number, unknown>) => base().map((v, i) => (i in over ? over[i] : v));
    const RECORD_SQL = `SELECT record_settled_part($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb) AS r`;
    // …and the twelfth, the judging agent, for the calls that name one.
    const RECORD_AS_SQL = `SELECT record_settled_part($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::uuid) AS r`;
    // What the write answers: {ok, action, id, status}, with `replaced` when it recorded (the id of the row the judgement
    // took the place of, or null), or a refusal as a value: {ok: false, error, older_edited, newer_edited} for a text
    // that has moved, {ok: false, error, older_gone, newer_gone} for a thought that is not there.
    type Rec = { ok: boolean; action: string; id: string; status: string; replaced?: string | null; error?: string; older_edited?: boolean; newer_edited?: boolean; older_gone?: boolean; newer_gone?: boolean };
    const record = async (over: Record<number, unknown> = {}) => (await one<{ r: Rec }>(RECORD_SQL, args(over))).r;
    const recordAs = async (agent: string, over: Record<number, unknown> = {}) => (await one<{ r: Rec }>(RECORD_AS_SQL, [...args(over), agent])).r;
    // A part that must be written: its id, or a throw naming what the write answered.
    const made = async (over: Record<number, unknown> = {}) => { const r = await record(over); if (r.action !== "recorded") throw new Error(`not recorded: ${JSON.stringify(r)}`); return r.id; };
    const lineage = async (id: string) => q<{ kind: string; inputs: string[]; fps: string[]; by: string; agent: string | null; recipe: { model?: string; deterministic?: boolean } }>(
      `SELECT artifact_kind AS kind, input_ids::text[] AS inputs, input_fingerprints AS fps, produced_by AS by, canonical_agent_id::text AS agent, recipe FROM derivations WHERE artifact_id = $1::uuid`, [id]);
    const onPair = async () => count(`SELECT count(*)::int AS c FROM settled_parts WHERE older_id = $1::uuid AND newer_id = $2::uuid`, [O.id, N.id]);
    const partRows = async () => count(`SELECT count(*)::int AS c FROM derivations WHERE artifact_kind = 'part'`);
    // What an acceptance must not move: each thought's pointer, its updated_at and its audit rows, and who is superseded.
    const untouched = async () => JSON.stringify(await q(`SELECT t.id::text AS id, t.supersedes::text AS s, t.updated_at::text AS u,
        (SELECT count(*)::int FROM thought_audit a WHERE a.thought_id = t.id) AS n, (SELECT count(*)::int FROM thoughts x WHERE x.supersedes = t.id) AS sup
      FROM thoughts t WHERE t.id = ANY($1::uuid[]) ORDER BY t.id`, [[O.id, N.id]]));

    // The word's group, for each of the eight: four say the statement no longer holds, four that it is done or settled.
    // On the pair the other way round, and deleted after, so the counts below are the pair's own.
    const groups: string[] = [];
    for (const w of ["corrects", "reverses", "revises", "withdraws", "implements", "resolves", "updates", "prioritizes"]) {
      const id = await made({ 0: N.id, 1: O.id, 3: `a statement for ${w}`, 5: w, 8: N.fingerprint, 9: O.fingerprint });
      groups.push(`${w}=${(await part(id)).grp}`);
    }
    await db.query(`DELETE FROM settled_parts WHERE older_id = $1::uuid AND newer_id = $2::uuid`, [N.id, O.id]);
    assert(groups.join() === "corrects=no_longer_holds,reverses=no_longer_holds,revises=no_longer_holds,withdraws=no_longer_holds,implements=done_or_settled,resolves=done_or_settled,updates=done_or_settled,prioritizes=done_or_settled"
        && (await partRows()) === 0,
      `each of the eight words has its group, four and four (${groups.join()})`);
    // …and a word with no group is no part. With the word's CHECK away (in a transaction rolled back), a ninth word
    // finds neither group and the row is refused by the group's own CHECK: an ELSE would have filed it under one.
    let ninth = "written";
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`ALTER TABLE settled_parts DROP CONSTRAINT settled_parts_word`);
        await tx.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key)
                        VALUES ($1::uuid, $2::uuid, 'older', 'a statement under a ninth word', 'words', 'evolves', 'a reason', 'fo', 'fn', 'raw:key')`, [O.id, N.id]);
        throw new Error("the row was written; rolled back");
      });
    } catch (e) { ninth = `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; }
    const wordCheck = await count(`SELECT count(*)::int AS c FROM pg_constraint WHERE conrelid = 'settled_parts'::regclass AND conname = 'settled_parts_word'`);
    assert(/^23514: .*"settled_parts_word_group"/.test(ninth) && wordCheck === 1 && (await onPair()) === 0 && (await partRows()) === 0,
      `a word with no group is no part: with the word's CHECK away, a ninth word is refused by the group's own, nothing written and the word's CHECK back (${ninth.slice(0, 110)})`);

    // Recorded: pending, the holder's thought and the word's group worked out, the lineage row beside it. The write
    // moves neither thought: no pointer, no updated_at, no audit row.
    const beforeWrite = await untouched();
    const rec1 = await record();
    const p1 = rec1.id;
    const r1 = await part(p1), l1 = await lineage(p1);
    assert(rec1.ok === true && rec1.action === "recorded" && rec1.status === "pending" && rec1.replaced === null && Object.keys(rec1).sort().join() === "action,id,ok,replaced,status" && r1.status === "pending" && r1.reviewed_at === null && r1.holder_id === O.id && r1.word === "implements" && r1.grp === "done_or_settled"
        && r1.ofp === O.fingerprint && r1.nfp === N.fingerprint && r1.key === JUDGE && (await untouched()) === beforeWrite,
      `a part is recorded pending, and the write says so with its id and that it took no row's place: its holder's thought, its word's group, both fingerprints as judged and the judge's key, neither thought written (${JSON.stringify(rec1).slice(0, 90)})`);
    assert(l1.length === 1 && l1[0].kind === "part" && l1[0].inputs.join() === `${O.id},${N.id}` && l1[0].fps.join() === `${O.fingerprint},${N.fingerprint}` && l1[0].by === JUDGE && l1[0].recipe.model === "stub-writer" && l1[0].recipe.deterministic === false,
      `…and its lineage row commits with it: kind part, both thoughts at the fingerprints judged, the key and the recipe (${l1.map((l) => l.kind).join()})`);

    // Several a pair. A statement is a part's identity with its holder, read as the fingerprint reads a text: the same
    // one again, or in other capitals and spacing, writes nothing and names the row that stands; the same words held by
    // the other thought are another part.
    const p2 = await made({ 3: "the count stands at 40", 4: "the count is 52 now", 5: "updates" });
    const p3 = (await recordAs(agId, { 2: "newer", 3: "the count is 52 now", 4: "the count stands at 40", 5: "corrects" })).id;
    const l3first = await lineage(p3);
    const again = await record({ 4: "other words that show it", 5: "resolves" });
    const folded = await record({ 3: "  SHIP the importer\n\tby   Friday ", 4: "other words again", 5: "resolves" });
    const otherHolder = await record({ 2: "newer", 4: "said of the newer thought", 5: "resolves" });
    const eachHolder = [await record({ 4: "words once more", 5: "resolves" }), await record({ 2: "newer", 4: "words once more", 5: "resolves" })];
    const r3 = await part(p3), r1again = await part(p1), rowsWithOther = await onPair();
    await db.query(`DELETE FROM settled_parts WHERE id = $1::uuid`, [otherHolder.id]);
    assert(again.action === "stands" && again.id === p1 && again.status === "pending" && Object.keys(again).sort().join() === "action,id,ok,status" && folded.action === "stands" && folded.id === p1 && otherHolder.action === "recorded" && otherHolder.id !== p1 && rowsWithOther === 4 && eachHolder.map((r) => `${r.action}:${r.id}`).join() === `stands:${p1},stands:${otherHolder.id}`
        && (await onPair()) === 3 && (await partRows()) === 3 && r3.holder_id === N.id && r3.grp === "no_longer_holds"
        && r3.judge_agent === agId && l3first.length === 1 && l3first[0].agent === agId && r1again.judge_agent === null
        && r1again.statement === "ship the importer by Friday" && r1again.shown_by === "the importer shipped on Thursday" && r1again.word === "implements",
      `a pair holds several parts; one statement of one thought once, in any capitals or spacing, the first standing as written and named in the answer; the other thought may hold the same words, and each holder's is then answered with its own row; a part judged by a named agent carries it, and so does its lineage row (${again.action}, ${folded.action}, ${otherHolder.action}; ${rowsWithOther} rows; agent ${r3.judge_agent === agId})`);

    // Refused, each by name and with no row: the shape of a part. A refusal says a length, never an argument, in its
    // message or its DETAIL: the function refuses each shape the table's CHECKs hold before the row is built.
    const MARK = "QUOTED-WORDS-4446";
    const cases: [string, Record<number, unknown>, RegExp][] = [
      ["a holder that is neither", { 2: `${MARK} both` }, /^22023: record_settled_part: p_holder must be older or newer, got \d+ characters/],
      ["no holder", { 2: null }, /^22023: record_settled_part: p_holder must be older or newer, got none/],
      ["a word outside the eight", { 5: `${MARK} evolves` }, /^22023: record_settled_part: p_word must be corrects, reverses, revises, withdraws, implements, resolves, updates or prioritizes, got \d+ characters/],
      ["no word", { 5: null }, /^22023: record_settled_part: p_word must be .* or prioritizes, got none/],
      ["an empty statement", { 3: "" }, /^22023: record_settled_part: the statement and the words that show it must each hold 1 to 2000 characters and not white space alone, got 0 and \d+/],
      ["a statement of white space alone", { 3: " \n\t " }, /^22023: .*not white space alone, got 4 and \d+/],
      ["no statement", { 3: null }, /^22023: .*not white space alone, got none and \d+/],
      ["a statement of 2001 characters", { 3: "x".repeat(2001) }, /^22023: .*got 2001 and \d+/],
      ["no showing words", { 4: null }, /^22023: .*got \d+ and none/],
      ["showing words of white space alone", { 4: "\n" }, /^22023: .*got \d+ and 1 /],
      ["showing words of 2001 characters", { 4: "y".repeat(2001) }, /^22023: .*got \d+ and 2001 /],
      ["an empty reason", { 6: "" }, /^22023: record_settled_part: p_reason must hold 1 to 1000 characters and not white space alone, got 0/],
      ["a reason of white space alone", { 6: "\t\n" }, /^22023: record_settled_part: p_reason .*got 2 /],
      ["no reason", { 6: null }, /^22023: record_settled_part: p_reason .*got none/],
      ["a reason of 1001 characters", { 6: "r".repeat(1001) }, /^22023: record_settled_part: p_reason .*got 1001 /],
      ["an empty judge key", { 7: "" }, /^22023: record_settled_part: p_judge_key must name the pass/],
      ["no judge key", { 7: null }, /^22023: record_settled_part: p_judge_key must name the pass/],
      ["no older fingerprint", { 8: null }, /^22023: record_settled_part: both fingerprints/],
      ["an empty older fingerprint", { 8: "" }, /^22023: record_settled_part: both fingerprints/],
      ["no newer fingerprint", { 9: null }, /^22023: record_settled_part: both fingerprints/],
      ["an empty newer fingerprint", { 9: "" }, /^22023: record_settled_part: both fingerprints/],
      ["no recipe", { 10: null }, /^22023: record_settled_part: p_recipe must be a JSON object/],
      ["a recipe without deterministic", { 10: JSON.stringify({ model: "m" }) }, /^22023: record_settled_part: p_recipe must be a JSON object/],
      ["a recipe that is no object", { 10: JSON.stringify([{ deterministic: false }]) }, /^22023: record_settled_part: p_recipe must be a JSON object/],
      ["one thought twice", { 1: O.id }, /^22023: record_settled_part: a part is of two different thoughts/],
      ["no older thought", { 0: null }, /^22023: record_settled_part: a part is of two different thoughts/],
      ["no newer thought", { 1: null }, /^22023: record_settled_part: a part is of two different thoughts/],
    ];
    const refusals: string[] = [];
    for (const [what, over, want] of cases) {
      // Each refused part carries the mark in both quotes and its reason, unless the case replaces one: no refusal may echo it.
      const got = await refused(RECORD_SQL, args({ 3: `${MARK} a statement of its own`, 4: `${MARK} the words that show it`, 6: `${MARK} a reason`, ...over }));
      if (!want.test(got) || got.includes(MARK)) refusals.push(`${what}: ${got.slice(0, 110)}`);
    }
    assert(refusals.length === 0 && (await onPair()) === 3 && (await partRows()) === 3,
      `the write refuses ${cases.length} wrong shapes by name, a missing argument and each length one past its bound among them, none leaving a row or echoing an argument (${refusals.join(" | ") || "all refused"})`);
    // A thought that is not there is no shape to refuse: the judge is out for seconds, and a delete or a forget
    // meanwhile is the pass's to step over. The write answers it as a value, with the side, before a fingerprint is
    // compared (a gone thought beside a fingerprint that is no text's is NOT_FOUND, not EDITED_SINCE), and writes nothing.
    const GONE = "00000000-0000-4000-8000-000000000133", GONE_TOO = "00000000-0000-4000-8000-000000000134";
    const goneAnswers = [await record({ 1: GONE }), await record({ 0: GONE }), await record({ 0: GONE, 1: GONE_TOO }), await record({ 1: GONE, 8: "a fingerprint that is no text" }), await record({ 0: GONE, 9: "a fingerprint that is no text" })];
    const goneSaid = goneAnswers.map((r) => `${r.ok ? r.action : r.error}:${r.older_gone}/${r.newer_gone}`).join();
    assert(goneSaid === "NOT_FOUND:false/true,NOT_FOUND:true/false,NOT_FOUND:true/true,NOT_FOUND:false/true,NOT_FOUND:true/false"
        && goneAnswers.every((r) => Object.keys(r).sort().join() === "error,newer_gone,ok,older_gone") && (await onPair()) === 3 && (await partRows()) === 3,
      `a thought that is not there is answered as a value, NOT_FOUND with the side, before a fingerprint is compared, and nothing is written (${goneSaid})`);
    // …and at each bound itself the part is written: 2,000 characters of statement and of showing words, 1,000 of reason.
    // On the pair the other way round, and deleted after.
    const atBound = [await record({ 0: N.id, 1: O.id, 3: "s".repeat(2000), 8: N.fingerprint, 9: O.fingerprint }),
                     await record({ 0: N.id, 1: O.id, 3: "a statement with long showing words", 4: "w".repeat(2000), 8: N.fingerprint, 9: O.fingerprint }),
                     await record({ 0: N.id, 1: O.id, 3: "a statement with a long reason", 6: "r".repeat(1000), 8: N.fingerprint, 9: O.fingerprint })];
    await db.query(`DELETE FROM settled_parts WHERE older_id = $1::uuid AND newer_id = $2::uuid`, [N.id, O.id]);
    assert(atBound.every((r) => r.action === "recorded") && (await partRows()) === 3,
      `a statement and showing words of exactly 2,000 characters and a reason of exactly 1,000 are recorded (${atBound.map((r) => r.action).join()})`);

    // The table holds the same shapes against a raw write: each CHECK by its name, and the identity by its index. The two
    // rules for the reviewer columns are read with the stamping trigger off, since it rewrites those columns before a CHECK sees them.
    const RAW_SQL = `INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, status, reviewed_at, reviewed_by, reviewed_by_agent_id, reviewed_by_kind)
                     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13, $14::uuid, $15)`;
    const rawBase = (): unknown[] => [O.id, N.id, "older", "a raw statement", "raw words", "implements", "a raw reason", "fo", "fn", "raw:key", "pending", null, null, null, null];
    const rawArgs = (over: Record<number, unknown>) => rawBase().map((v, i) => (i in over ? over[i] : v));
    const raws: [string, Record<number, unknown>, boolean][] = [
      ["settled_parts_pair", { 1: O.id }, false],
      ["settled_parts_holder", { 2: "both" }, false],
      ["settled_parts_statement", { 3: "\n \t" }, false],
      ["settled_parts_statement", { 3: "x".repeat(2001) }, false],
      ["settled_parts_shown_by", { 4: "\t" }, false],
      ["settled_parts_shown_by", { 4: "x".repeat(2001) }, false],
      ["settled_parts_word", { 5: "evolves" }, false],
      ["settled_parts_reason", { 6: "\n" }, false],
      ["settled_parts_reason", { 6: "x".repeat(1001) }, false],
      ["settled_parts_fingerprints", { 7: "" }, false],
      ["settled_parts_fingerprints", { 8: "" }, false],
      ["settled_parts_judge_key", { 9: "" }, false],
      ["settled_parts_status_check", { 10: "open" }, false],
      ["settled_parts_unreviewed_check", { 10: "accepted" }, false],
      ["settled_parts_unreviewed_check", { 11: "2026-01-01T00:00:00Z" }, false],
      ["settled_parts_reviewed_by_kind", { 10: "accepted", 11: "2026-01-01T00:00:00Z", 14: "operator" }, true],
      ["settled_parts_reviewed_by_kind", { 10: "accepted", 11: "2026-01-01T00:00:00Z", 13: opId, 14: "owner" }, true],
      ["settled_parts_reviewer_decided", { 12: "somebody" }, true],
      ["settled_parts_one_statement", { 3: "SHIP  the importer by friday" }, false],
    ];
    const rawMisses: string[] = [];
    for (const [name, over, unstamped] of raws) {
      if (unstamped) await db.exec(`ALTER TABLE settled_parts DISABLE TRIGGER settled_parts_stamp_reviewer`);
      let got: string;
      try { got = await refused(RAW_SQL, rawArgs(over)); } finally { if (unstamped) await db.exec(`ALTER TABLE settled_parts ENABLE TRIGGER settled_parts_stamp_reviewer`); }
      if (!new RegExp(`^235(14|05): .*"${name}"`).test(got)) rawMisses.push(`${name}: ${got.slice(0, 90)}`);
    }
    assert(rawMisses.length === 0 && (await onPair()) === 3 && new Set(raws.map((r) => r[0])).size === 13,
      `a raw write is held to the same shapes: twelve CHECKs refuse by name, ten as the table stands and the two on the reviewer columns with the stamping trigger off, which otherwise rewrites those columns before a CHECK sees them (the thirteenth, the group's, is held above), white space alone and a length among them, and the identity index refuses a statement the fingerprint reads as one that stands (${rawMisses.join(" | ") || `${raws.length} refused`})`);

    // The reviewer columns are the stamping trigger's alone: a raw INSERT of a decided row that names a reviewer, and a
    // raw UPDATE that names one, each end with what the envelope says (here nothing: no actor is set), never the name written.
    await db.query(RAW_SQL, rawArgs({ 3: "a raw statement decided by hand", 10: "accepted", 11: "2026-01-01T00:00:00Z", 12: "a forged name" }));
    const forgedInsert = await one<{ id: string; by: string | null }>(`SELECT id::text AS id, reviewed_by AS by FROM settled_parts WHERE statement = 'a raw statement decided by hand'`);
    await db.query(`UPDATE settled_parts SET reviewed_by = 'a forged name' WHERE id = $1::uuid`, [forgedInsert.id]);
    const forgedUpdate = (await one<{ by: string | null }>(`SELECT reviewed_by AS by FROM settled_parts WHERE id = $1::uuid`, [forgedInsert.id])).by;
    // …and so with each of the other columns the trigger names. The agent and the kind written alone are stamped away
    // too (the kind's would otherwise fail its CHECK, no agent beside it); and a note written by hand on a row a named
    // reviewer decided leaves it naming nobody: who wrote the review columns last is the envelope's to say.
    const stampOf = async () => { const r = await part(forgedInsert.id); return `${r.by}/${r.agent}/${r.kind}`; };
    const forgedAgent = await refused(`UPDATE settled_parts SET reviewed_by_agent_id = $2::uuid WHERE id = $1::uuid`, [forgedInsert.id, opId]);
    const afterAgent = await stampOf();
    const forgedKind = await refused(`UPDATE settled_parts SET reviewed_by_kind = 'operator' WHERE id = $1::uuid`, [forgedInsert.id]);
    const afterForged = `${afterAgent}, ${await stampOf()}`;
    await db.query(`SELECT review_settled_part($1::uuid, 'reject', 'decided by a named reviewer', $2::jsonb)`, [forgedInsert.id, JSON.stringify(OP)]);
    const namedBy = await stampOf();
    await db.query(`UPDATE settled_parts SET review_note = 'a note written by hand' WHERE id = $1::uuid`, [forgedInsert.id]);
    const afterNote = await stampOf();
    await db.query(`DELETE FROM settled_parts WHERE id = $1::uuid`, [forgedInsert.id]);
    assert(forgedInsert.by === null && forgedUpdate === null && forgedAgent === "" && forgedKind === "" && afterForged === "null/null/null, null/null/null"
        && namedBy === `${OP.name}/${opId}/operator` && afterNote === "null/null/null" && (await onPair()) === 3,
      `a raw write cannot name a reviewer: an INSERT of a decided row, and an UPDATE of the name, the agent or the kind alone, are stamped from the envelope, which names nobody here; and a note written by hand on a row a reviewer decided leaves it naming nobody (${forgedInsert.by}, ${forgedUpdate}; ${forgedAgent || "agent written"}, ${forgedKind || "kind written"}: ${afterForged}; ${namedBy} then ${afterNote})`);

    // A part keeps its judgement against a raw UPDATE, in any status: its id, its pair, its holder, its statement, its
    // showing words, word, reason, fingerprints, judge and time. One message, and no refusal carries a value.
    // Anchored at both ends: the helper gives the code, the message, a space and the DETAIL, so a message that went on
    // to carry the row's own words, or a DETAIL holding the row, does not match.
    const GUARD = /^23514: settled_parts: a part's pair, holder, quotes, word, reason, fingerprints and judge never change; another judgement is another row $/;
    const beforeMoves = JSON.stringify(await part(p2));
    const moves: [string, string, unknown[]][] = [
      ["the id", `id = gen_random_uuid()`, []],
      ["the older thought", `older_id = $2::uuid`, [X.id]],
      ["the newer thought", `newer_id = $2::uuid`, [X.id]],
      ["the holder", `holder = 'newer'`, []],
      ["the statement", `statement = $2`, [`${MARK} another statement`]],
      ["the statement's spelling", `statement = upper(statement)`, []],
      ["the showing words", `shown_by = $2`, [`${MARK} other words`]],
      ["the word", `word = 'corrects'`, []],
      ["the reason", `reason = $2`, [`${MARK} another reason`]],
      ["the older fingerprint", `older_fingerprint = 'moved'`, []],
      ["the newer fingerprint", `newer_fingerprint = 'moved'`, []],
      ["the judge", `judge_key = 'another:key'`, []],
      ["the time judged", `judged_at = judged_at + interval '1 day'`, []],
      ["the judging agent", `canonical_agent_id = gen_random_uuid()`, []],
      ["the word under a change of status", `status = 'stale', word = 'corrects'`, []],
    ];
    const moveMisses: string[] = [];
    for (const [what, set, params] of moves) {
      const got = await refused(`UPDATE settled_parts SET ${set} WHERE id = $1::uuid`, [p2, ...params]);
      if (!GUARD.test(got) || got.includes(MARK)) moveMisses.push(`${what}: ${got.slice(0, 90)}`);
    }
    assert(moveMisses.length === 0 && JSON.stringify(await part(p2)) === beforeMoves,
      `a raw UPDATE moves nothing of a part's judgement: ${moves.length} tried, each refused without a value, the row as it was (${moveMisses.join(" | ") || "all refused"})`);

    // Accepted: the reviewer stamped from the envelope, and no thought written — no pointer, no edit, no audit row, nothing superseded.
    type Rev = { ok: boolean; error?: string; id?: string; status?: string; was?: string; older_edited?: boolean; newer_edited?: boolean };
    // The sixth argument is the status the caller read (p_was), or none. Since the decision's later file ([155]) a
    // decided status comes with the time of the decision read (p_was_at): the row's own as it stands when the case
    // is made, which is a caller that has just read it, or a time long past where the row has no decision.
    const review = async (id: string, decision: string, actor: unknown, force: boolean | null = false, note: string | null = "note", was: string | null = null) => {
      const wasAt = was === "accepted" || was === "rejected" ? ((await part(id)).reviewed_at ?? "2000-01-01 00:00:00+00") : null;
      return (await one<{ r: Rev }>(`SELECT review_settled_part($1::uuid, $2, $3, $4::jsonb, $5, $6, $7::timestamptz) AS r`, [id, decision, note, actor === null ? null : JSON.stringify(actor), force, was, wasAt])).r;
    };
    const before = await untouched();
    const a1 = await review(p1, "accept", OP);
    const ra = await part(p1);
    assert(a1.ok === true && a1.status === "accepted" && a1.was === "pending" && Object.keys(a1).sort().join() === "forced,id,ok,reviewed_at,status,was,was_at"
        && ra.status === "accepted" && ra.reviewed_at !== null && ra.note === "note" && ra.by === OP.name && ra.agent === opId && ra.kind === "operator",
      `an accept decides the part and records who decided: the key's name, agent and the registry's kind (${JSON.stringify({ status: ra.status, by: ra.by, kind: ra.kind })}; ${Object.keys(a1).sort().join()})`);
    assert((await untouched()) === before, `…and writes no thought: neither thought's supersedes, updated_at nor audit rows moved, and nothing is superseded (${(await untouched()) === before})`);

    // A repeat is refused and restamps nothing; the other way round is a reversal, which a reviewer may make.
    const twice = await review(p1, "accept", AG);
    const afterTwice = (await part(p1)).by;
    const beforeReject = await untouched();
    const reversed = await review(p1, "reject", AG, false, "wrong after all");
    const afterReject = await untouched();
    const rejectedTwice = await review(p1, "reject", OP);
    const afterRejects = await part(p1);
    const back = await review(p1, "accept", OP, false, "right after all");
    const afterBack = await part(p1);
    // A decision made with no note leaves none: the row keeps the last decision alone, its note with it. Then accepted
    // once more, as the rows below read it.
    const rejectNoNote = await review(p1, "reject", OP, false, null);
    const afterNoNote = (await part(p1)).note;
    const acceptAgain = await review(p1, "accept", OP);
    assert(twice.ok === false && twice.error === "ALREADY_ACCEPTED" && afterTwice === OP.name && reversed.ok === true && reversed.status === "rejected" && reversed.was === "accepted"
        && rejectedTwice.ok === false && rejectedTwice.error === "ALREADY_REJECTED" && afterRejects.by === AG.name && afterRejects.note === "wrong after all" && back.ok === true && back.was === "rejected"
        && afterBack.by === OP.name && afterBack.note === "right after all" && rejectNoNote.ok === true && afterNoNote === null && acceptAgain.ok === true && (await part(p1)).note === "note" && afterReject === beforeReject,
      `a decision that repeats the row's status is refused and leaves the reviewer as it was; a reversal is made and restamped, the row keeping the last decision alone, its note or none with it, and the answer saying what it replaced; a reject writes no thought either (${twice.error}, ${rejectedTwice.error}, ${afterRejects.by}; note ${afterBack.note}, then ${afterNoNote})`);
    const notFound = await review("00000000-0000-4000-8000-000000000133", "accept", OP);
    const badDecision = await refused(`SELECT review_settled_part($1::uuid, $2)`, [p2, `${MARK} maybe`]);
    const noDecision = await refused(`SELECT review_settled_part($1::uuid, NULL)`, [p2]);
    assert(notFound.ok === false && notFound.error === "NOT_FOUND" && /^22023: review_settled_part: p_decision must be accept or reject/.test(badDecision) && !badDecision.includes(MARK)
        && /^22023: review_settled_part: p_decision must be accept or reject/.test(noDecision) && (await part(p2)).status === "pending",
      `an unknown part is NOT_FOUND; a decision that is neither, or missing, is refused without being echoed (${notFound.error}; ${badDecision.slice(0, 70)})`);

    // READ COMMITTED alone: above it an accept that waited on the lock would read the texts as they were before the wait.
    const underIso = async (iso: string, sqlText: string) => {
      let out = "ok";
      try { await db.transaction(async (tx) => { await tx.exec(`SET TRANSACTION ISOLATION LEVEL ${iso}`); await tx.exec(sqlText); }); }
      catch (e) { out = (e as Error).message.split("\n")[0]; }
      return out;
    };
    const rr = await underIso("REPEATABLE READ", `SELECT review_settled_part('${p2}'::uuid, 'accept')`);
    const ser = await underIso("SERIALIZABLE", `SELECT review_settled_part('${p2}'::uuid, 'reject')`);
    const rc = await underIso("READ COMMITTED", `SELECT review_settled_part('00000000-0000-4000-8000-000000000133'::uuid, 'accept')`);
    // The whole message, to its end: a refusal that went on to carry an argument would not be this one.
    assert(rr === "review_settled_part must run under READ COMMITTED; this transaction is REPEATABLE READ" && ser === "review_settled_part must run under READ COMMITTED; this transaction is SERIALIZABLE" && rc === "ok" && (await part(p2)).status === "pending",
      `the decision is refused above READ COMMITTED, naming the level and nothing else, and the part is left as it was (${rr.slice(0, 90)}; ${rc})`);
    // …and so is the write: above it, its read of the two texts would predate its lock.
    const ISO_WRITE = `SELECT record_settled_part('${O.id}'::uuid, '${N.id}'::uuid, 'older', 'a statement written above read committed', 'words that show it', 'updates', 'a reason', '${JUDGE}', '${O.fingerprint}', '${N.fingerprint}', '{"deterministic": false}'::jsonb)`;
    const rrWrite = await underIso("REPEATABLE READ", ISO_WRITE);
    const serWrite = await underIso("SERIALIZABLE", ISO_WRITE);
    // The level is refused before a text is read: a judgement of a text that is no thought's is refused the same way
    // there, not answered EDITED_SINCE. And READ UNCOMMITTED is READ COMMITTED to Postgres: each function runs under
    // it, the write answering that judgement as a value and the decision an id no part has.
    const ISO_MOVED = ISO_WRITE.replace(`'${O.fingerprint}'`, `'a fingerprint that is no text'`);
    const rrMoved = await underIso("REPEATABLE READ", ISO_MOVED);
    const ruWrite = await underIso("READ UNCOMMITTED", ISO_MOVED);
    const ruReview = await underIso("READ UNCOMMITTED", `SELECT review_settled_part('00000000-0000-4000-8000-000000000133'::uuid, 'accept')`);
    // The whole message again: the call carries a statement, showing words and a reason, and the refusal none of them.
    const ISO_REFUSED = "record_settled_part must run under READ COMMITTED; this transaction is ";
    assert(rrWrite === `${ISO_REFUSED}REPEATABLE READ` && serWrite === `${ISO_REFUSED}SERIALIZABLE`
        && ISO_MOVED !== ISO_WRITE && rrMoved === `${ISO_REFUSED}REPEATABLE READ` && ruWrite === "ok" && ruReview === "ok"
        && (await onPair()) === 3 && (await partRows()) === 3,
      `the write is refused above READ COMMITTED too, naming the level and none of its arguments, before it reads a text, and writes nothing; under READ UNCOMMITTED, which Postgres runs as READ COMMITTED, both functions run (${rrWrite.slice(0, 90)}; a moved text there: ${rrMoved.slice(0, 40)}; ${ruWrite}, ${ruReview})`);

    // A decision names the row as its caller read it. The id names the judgement (a row a later judgement replaces is
    // gone, that judgement another row), so what can move under a reader is the status: a caller that says the status it read is refused when the
    // row's is another, an accept and a reject alike, and is told the row's. A second reviewer neither undoes nor
    // repeats a first unseen; one who reads again may reverse it; and a caller that says no status decides the row
    // as it stands.
    const px = await made({ 3: "by Friday", 4: "on Thursday", 5: "implements" });
    const misread = await review(px, "accept", OP, false, "note", "stale");
    const misreadReject = await review(px, "reject", OP, false, "note", "accepted");
    const pendingStill = (await part(px)).status;
    const first = await review(px, "reject", AG, false, "the first reviewer's", "pending");
    const second = await review(px, "accept", OP, false, "the second reviewer's", "pending");
    const secondSame = await review(px, "reject", OP, false, "the second reviewer's", "pending");
    const afterSecond = await part(px);
    const fresh = await review(px, "accept", OP, false, "read again", "rejected");
    const unsaid = await review(px, "reject", OP, false, "no status said");
    const badWas = await refused(`SELECT review_settled_part($1::uuid, 'accept', NULL, NULL, false, $2)`, [px, `${MARK} decided`]);
    const afterBadWas = (await part(px)).status;
    await db.query(`DELETE FROM settled_parts WHERE id = $1::uuid`, [px]);
    assert(misread.ok === false && misread.error === "STALE_READ" && misread.status === "pending" && Object.keys(misread).sort().join() === "error,id,ok,reviewed_at,status" && pendingStill === "pending"
        && misreadReject.ok === false && misreadReject.error === "STALE_READ" && misreadReject.status === "pending"
        && first.ok === true && first.was === "pending" && second.ok === false && second.error === "STALE_READ" && second.status === "rejected"
        && secondSame.ok === false && secondSame.error === "STALE_READ" && secondSame.status === "rejected"
        && afterSecond.status === "rejected" && afterSecond.by === AG.name && afterSecond.note === "the first reviewer's" && fresh.ok === true && fresh.was === "rejected"
        && unsaid.ok === true && unsaid.was === "accepted"
        && /^22023: review_settled_part: p_was must be a status a part can have/.test(badWas) && !badWas.includes(MARK) && afterBadWas === "rejected",
      `a decision that says the status its caller read is refused when the row's is another, an accept and a reject alike, and told the row's: a second reviewer neither undoes nor repeats a first unseen, one who reads again may reverse it, one that says no status decides the row as it stands, and a status no part can have is refused without being echoed (${misread.error}, ${misreadReject.error}, ${first.status}, ${second.error} on ${second.status}, ${secondSame.error}, ${fresh.status}, ${unsaid.status}; ${badWas.slice(0, 60)})`);

    // A key the registry classes ingested may decide a part, and the row says so: the kind's CHECK admits all three.
    const ingId = (await one<{ id: string }>(`INSERT INTO ob1_agents (label, kind) VALUES ('[136] ingested key', 'ingested') RETURNING canonical_agent_id::text AS id`)).id;
    const pi = await made({ 3: "the count", 4: "is 52 now", 5: "updates" });
    const byIngested = await review(pi, "reject", { name: "[136] ingested key", via: "open-brain-api", agent_id: ingId });
    const ri = await part(pi);
    await db.query(`DELETE FROM settled_parts WHERE id = $1::uuid`, [pi]);
    assert(byIngested.ok === true && ri.status === "rejected" && ri.by === "[136] ingested key" && ri.agent === ingId && ri.kind === "ingested" && (await onPair()) === 3 && (await partRows()) === 3,
      `a key of the ingested kind decides a part and is recorded as that kind (${byIngested.error ?? ri.status}; ${ri.kind})`);

    // Two more parts, decided before a text moves: one rejected by a person, one in the words the pass uses to settle a proposal.
    const p4 = await made({ 3: "the review is open", 4: "the review closed", 5: "resolves" });
    const p5 = await made({ 3: "ship the importer", 4: "shipped on Thursday", 5: "implements" });
    await review(p4, "reject", OP, false, "not a statement of the plan");
    await review(p5, "reject", { name: "consolidate", via: "consolidate" }, false, "settled by the pass: the writer no longer names it");

    // The newer text moves. An accept of a part that quotes the old one is refused, the side named, unless forced.
    const moved = await edit(N.id, "[136] the importer shipped on Thursday; the count is 53 now; the review closed");
    const edited = await review(p2, "accept", OP);
    const nullForce = await review(p2, "accept", OP, null);
    const stillPending = (await part(p2)).status;
    const forced = await review(p2, "accept", OP, true);
    assert(moved.ok === true && edited.ok === false && edited.error === "EDITED_SINCE" && edited.older_edited === false && edited.newer_edited === true && nullForce.ok === false && nullForce.error === "EDITED_SINCE"
        && stillPending === "pending" && forced.ok === true && (await part(p2)).status === "accepted",
      `an accept is refused when a text has moved since it was judged, naming the side, and the row is left pending, a NULL force being no force; forced, it is accepted (${edited.error}, older ${edited.older_edited}, newer ${edited.newer_edited}; NULL ${nullForce.error})`);

    // rebuild_derived on the moved thought: the pending part goes stale and the newer thought is queued under the part's
    // key. Every decided part stands, a rejection in the pass's own words included: nothing settles a part yet, so
    // nothing reopens one.
    type Report = { ok: boolean; walked: number; at_cap: boolean; stale_parts: number; stale_proposals: number; kept: number; enqueued: number; deleted: number; pools: string[]; cascading: { proposals: number; parts: number; lineage_rows: number } };
    const rebuild = async (id: string, reason: string, gone = false, orphansOnly = false) =>
      (await one<{ r: Report }>(`SELECT rebuild_derived($1::uuid, $2::text, $3::boolean, NULL::text[], false, $4::boolean) AS r`, [id, reason, gone, orphansOnly])).r;
    const queuedFor = async (id: string) => count(`SELECT count(*)::int AS c FROM thought_work_claims WHERE thought_id = $1::uuid AND work_type = $2`, [id, JUDGE]);
    await db.query(`DELETE FROM thought_work_claims WHERE thought_id = $1::uuid`, [N.id]);
    // A thought with the same rows of its own and no part, its text moved the same way: what a rebuild counts without one.
    await edit(X.id, "[136] a third thought, of neither, since edited");
    const rbPlain = await rebuild(X.id, "edit");
    const beforeRb = await untouched();
    const rb = await rebuild(N.id, "edit");
    const afterRb = await untouched();
    const st = { p1: await part(p1), p2: await part(p2), p3: await part(p3), p4: await part(p4), p5: await part(p5) };
    assert(rb.ok === true && rb.stale_parts === 1 && rb.stale_proposals === 0 && rb.pools.includes(JUDGE) && (await queuedFor(N.id)) === 1 && st.p3.status === "stale" && st.p3.reviewed_at === null
        && rbPlain.ok === true && rbPlain.stale_parts === 0 && rb.enqueued === rbPlain.enqueued + 1 && rb.kept === rbPlain.kept + 4 && afterRb === beforeRb,
      `a moved text sets the pending part stale and queues the newer thought under the part's key, counted once in enqueued, and the four decided parts are counted kept; the rebuild writes neither thought's pointer, updated_at nor audit rows (stale_parts ${rb.stale_parts}, queued ${await queuedFor(N.id)}, ${st.p3.status}; enqueued ${rb.enqueued} against ${rbPlain.enqueued}, kept ${rb.kept} against ${rbPlain.kept})`);
    // A part already stale is queued again by the next rebuild, and not counted stale again.
    await db.query(`DELETE FROM thought_work_claims WHERE thought_id = $1::uuid`, [N.id]);
    const rbAgain = await rebuild(N.id, "edit again");
    const queuedAgain = await queuedFor(N.id);
    assert(st.p1.status === "accepted" && st.p2.status === "accepted" && st.p4.status === "rejected" && st.p4.by === OP.name
        && st.p5.status === "rejected" && st.p5.note === "settled by the pass: the writer no longer names it" && st.p5.by === "consolidate"
        && rbAgain.stale_parts === 0 && queuedAgain === 1 && rbAgain.pools.includes(JUDGE) && (await part(p3)).status === "stale",
      `…and a decided part stands, accept or reject, whoever rejected it and in whatever words; a second rebuild sets nothing more stale and queues the stale part's thought again (${st.p1.status}, ${st.p2.status}, ${st.p4.status}, ${st.p5.status}; queued again ${queuedAgain})`);
    // The rebuild's stale mark is a change of the row's status: a decision on the row as read while it was pending is refused.
    const behindRebuild = await review(p3, "reject", OP, false, "decided on the pending row", "pending");
    assert(behindRebuild.ok === false && behindRebuild.error === "STALE_READ" && behindRebuild.status === "stale" && (await part(p3)).status === "stale",
      `…and a decision on the row as read while it was pending is refused once a rebuild has set it stale, and told so (${behindRebuild.error} on ${behindRebuild.status})`);

    // No status carries another judgement. A stale row taken back to pending by hand may not bring another word, other
    // showing words, another statement, another thought, the other holder, other fingerprints or another judge with
    // it; nor may a stale row left stale, or a decided row taken back to pending. (The pass's way is another row: below.)
    const staleMoves: [string, string, string, unknown[]][] = [
      ["a stale row taken back to pending with another word", p3, `status = 'pending', word = 'withdraws'`, []],
      ["…with other showing words", p3, `status = 'pending', shown_by = $2`, [`${MARK} words written by hand`]],
      ["…with another statement", p3, `status = 'pending', statement = $2`, [`${MARK} another statement entirely`]],
      ["…with another thought", p3, `status = 'pending', older_id = $2::uuid`, [X.id]],
      ["…with the other holder", p3, `status = 'pending', holder = 'older'`, []],
      ["…with other fingerprints", p3, `status = 'pending', older_fingerprint = 'moved', newer_fingerprint = 'moved'`, []],
      ["…with another judge and time", p3, `status = 'pending', judge_key = 'another:key', judged_at = now()`, []],
      ["a stale row's word, the row left stale", p3, `word = 'withdraws'`, []],
      ["an accepted row taken back to pending with another word", p1, `status = 'pending', reviewed_at = NULL, word = 'corrects'`, []],
      ["a rejected row taken back to pending with other showing words", p4, `status = 'pending', reviewed_at = NULL, shown_by = 'other words'`, []],
    ];
    const staleMisses: string[] = [];
    for (const [what, id, set, params] of staleMoves) {
      const got = await refused(`UPDATE settled_parts SET ${set} WHERE id = $1::uuid`, [id, ...params]);
      if (!GUARD.test(got) || got.includes(MARK)) staleMisses.push(`${what}: ${got.slice(0, 90)}`);
    }
    assert(staleMisses.length === 0 && (await part(p3)).status === "stale" && (await part(p3)).holder === "newer" && (await part(p3)).word === "corrects" && (await part(p1)).status === "accepted" && (await part(p4)).status === "rejected",
      `no change of status carries another judgement: a stale row taken back to pending by hand, one left stale and a decided one taken back are each refused another word, statement, thought, holder, fingerprints or judge, and stand as they were (${staleMisses.join(" | ") || `${staleMoves.length} refused`})`);

    // The write is of the texts as they stand. The newer text has moved: a judgement of it as it was is refused by its
    // side and writes nothing, whether it names a new statement or the stale one, which stays stale for a judgement of
    // the text as it is. Then the older text moves too: a judgement of both as they were names both sides, and one of
    // the newer as it is and the older as it was names the older alone.
    const beforeLate = `${await onPair()} parts, ${await partRows()} lineage rows`;
    const lateNew = await record({ 3: "a statement judged before the edit", 4: "words of the text as it was" });
    const lateStale = await record({ 2: "newer", 3: "the count is 52 now", 4: "the count stands at 40", 5: "corrects" });
    const staleStill = await part(p3);
    const movedO = await edit(O.id, "[136] the plan: ship the importer by Friday; the count stands at 41; the review is open");
    const ofp2 = await fpOf(O.id), nfp2 = await fpOf(N.id);
    const lateBoth = await record({ 3: "a statement judged before both edits", 4: "words of the text as it was" });
    const lateOlder = await record({ 3: "a statement judged before the older edit", 4: "words of the text as it was", 9: nfp2 });
    const sides = (r: Rec) => `${r.ok ? "written" : r.error}:${r.older_edited}/${r.newer_edited}`;
    assert(movedO.ok === true && ofp2 !== O.fingerprint && nfp2 !== N.fingerprint
        && sides(lateNew) === "EDITED_SINCE:false/true" && Object.keys(lateNew).sort().join() === "error,newer_edited,ok,older_edited"
        && sides(lateStale) === "EDITED_SINCE:false/true" && staleStill.status === "stale" && staleStill.word === "corrects"
        && sides(lateBoth) === "EDITED_SINCE:true/true" && sides(lateOlder) === "EDITED_SINCE:true/false"
        && `${await onPair()} parts, ${await partRows()} lineage rows` === beforeLate,
      `the write is of the texts as they stand: a judgement of a text that has moved since is refused as a value, the side named, a new statement and a stale one alike, and nothing is written (${[lateNew, lateStale, lateBoth, lateOlder].map(sides).join(", ")}; ${beforeLate})`);

    // The pass names the stale statement again, in other capitals, at the texts as they stand. The stale row goes, its
    // lineage row and a note left on it with it, and the judgement is another row: a new id, pending, whole — the
    // statement as now quoted, the showing words, the word and its group, the reason, both fingerprints, the key and
    // the agent — with one lineage row of its own. The answer names the row that went.
    await db.query(`UPDATE settled_parts SET review_note = 'a note left on the stale row' WHERE id = $1::uuid`, [p3]);
    const replaced = await recordAs(opId, { 2: "newer", 3: "The count is 52 NOW", 4: "the count stood at 40 then", 5: "resolves", 6: "judged again on the moved text", 7: JUDGE2, 8: ofp2, 9: nfp2 });
    const p3b = replaced.id;
    const r3b = await part(p3b), l3 = await lineage(p3b), l3old = await lineage(p3);
    const p3left = await count(`SELECT count(*)::int AS c FROM settled_parts WHERE id = $1::uuid`, [p3]);
    assert(replaced.ok === true && replaced.action === "recorded" && replaced.status === "pending" && p3b !== p3 && replaced.replaced === p3 && p3left === 0 && l3old.length === 0 && (await onPair()) === 5 && (await partRows()) === 5
        && r3b.status === "pending" && r3b.statement === "The count is 52 NOW" && r3b.shown_by === "the count stood at 40 then"
        && r3b.word === "resolves" && r3b.grp === "done_or_settled" && r3.grp === "no_longer_holds" && r3b.reason === "judged again on the moved text" && r3b.ofp === ofp2 && r3.ofp === O.fingerprint && r3b.nfp === nfp2 && r3.nfp === N.fingerprint && r3b.key === JUDGE2
        && r3b.judge_agent === opId && r3b.note === null && l3.length === 1 && l3[0].by === JUDGE2 && l3[0].agent === opId && l3[0].fps.join() === `${ofp2},${nfp2}`,
      `a stale statement named again is another row: the stale one deleted with its lineage row and named in the answer, the judgement recorded whole under a new id, pending, with one lineage row at its key and fingerprints (${replaced.action}, replaced ${replaced.replaced === p3}; ${r3b.status}, ${r3b.word}/${r3b.grp}, ${l3.map((l) => l.by).join()}; ${p3left} of the old row, ${l3old.length} of its lineage)`);
    // …so a decision on the id read before finds nothing, forced or not and whatever status it says it read: no
    // decision lands on words its reviewer did not read.
    const behind = await review(p3, "accept", OP, true, "decided on the first judgement");
    const behindSaid = await review(p3, "reject", OP, false, "decided on the first judgement", "stale");
    assert(behind.ok === false && behind.error === "NOT_FOUND" && behindSaid.ok === false && behindSaid.error === "NOT_FOUND" && (await part(p3b)).status === "pending" && (await part(p3b)).by === null,
      `…and a decision on the id of the judgement read before finds nothing, forced or not: the new judgement stands undecided (${behind.error}, ${behindSaid.error})`);

    // A statement that stands is not written again, and the answer says how it stands: pending at these texts, or
    // decided, whatever its texts have done since. Each row is left as it was.
    const standsPending = await record({ 2: "newer", 3: "the count is 52 now", 4: "words another judgement would bring", 5: "withdraws", 8: ofp2, 9: nfp2 });
    const standsAccepted = await record({ 4: "words another judgement would bring", 5: "withdraws", 8: ofp2, 9: nfp2 });
    const standsRejected = await record({ 3: "the review is open", 4: "words another judgement would bring", 5: "withdraws", 8: ofp2, 9: nfp2 });
    const stands = [standsPending, standsAccepted, standsRejected];
    const stood = [await part(p3b), await part(p1), await part(p4)];
    assert(stands.map((r) => `${r.action}:${r.status}`).join() === "stands:pending,stands:accepted,stands:rejected" && stands.map((r) => r.id).join() === [p3b, p1, p4].join()
        && Object.keys(standsAccepted).sort().join() === "action,id,ok,status" && stood.every((r) => r.shown_by !== "words another judgement would bring" && r.word !== "withdraws")
        && stood[1].ofp === O.fingerprint && stood[1].ofp !== ofp2 && stood[2].nfp === N.fingerprint && stood[2].nfp !== nfp2 && (await onPair()) === 5 && (await partRows()) === 5,
      `a statement that stands is not written again and the write says how: pending at these texts, or accepted or rejected at the texts as they were, each row left as it was (${stands.map((r) => `${r.action}:${r.status}`).join()})`);

    // A pending row is replaced the same way once a text has moved under it, rebuild or none: no server path runs a
    // rebuild after an edit, so such a row is the usual one. A judgement of the text as it was is refused first, and
    // only the statement named goes: the pair's other parts stand until the pass names them or a rebuild sets them
    // stale. The older text moving is read as the newer's is: the accept names the side, the rebuild from the older
    // thought stales the parts still at the old text, and it is the newer thought that is queued. A stale row may be
    // rejected, and is then not replaced.
    const O2 = await cap("[136] the launch is planned for March", 65);
    const N2 = await cap("[136] the launch moved to April", 66);
    const onPair2 = (over: Record<number, unknown>) => ({ 0: O2.id, 1: N2.id, 3: "planned for March", 4: "moved to April", 5: "revises", 8: O2.fingerprint, 9: N2.fingerprint, ...over });
    const q1 = await made(onPair2({}));
    const q2 = await made(onPair2({ 3: "the launch", 4: "to April", 5: "updates" }));
    const q3 = await made(onPair2({ 3: "for March", 4: "to April", 5: "updates" }));
    // The same statement held three other ways: by the pair's other thought, on a pair with another newer thought and
    // on a pair with another older one. A judgement of it on this pair, for this holder, takes the place of none.
    const O3 = await cap("[136] the launch date is in the plan", 71);
    const N3 = await cap("[136] the launch slipped a month", 72);
    const qh = await made(onPair2({ 2: "newer", 3: "the launch", 4: "planned for March", 5: "updates" }));
    const qx = await made({ 0: O2.id, 1: N3.id, 3: "the launch", 4: "slipped a month", 5: "updates", 8: O2.fingerprint, 9: N3.fingerprint });
    const qy = await made({ 0: O3.id, 1: N2.id, 3: "the launch", 4: "to April", 5: "updates", 8: O3.fingerprint, 9: N2.fingerprint });
    const movedOlder = await edit(O2.id, "[136] the launch is planned for the spring");
    const ofpB = await fpOf(O2.id);
    const editedOlder = await review(q1, "accept", OP);
    const lateQ2 = await record(onPair2({ 3: "the launch", 4: "to April, it says", 5: "revises" }));
    const q2Still = (await part(q2)).status;
    const again2 = await record(onPair2({ 3: "the launch", 4: "to April, it says", 5: "revises", 8: ofpB }));
    const q2b = again2.id;
    const r2b = await part(q2b), q1Before = await part(q1);
    const q2left = await count(`SELECT count(*)::int AS c FROM settled_parts WHERE id = $1::uuid`, [q2]);
    const beside = (await q<{ status: string }>(`SELECT status FROM settled_parts WHERE id = ANY($1::uuid[])`, [[qh, qx, qy]])).map((r) => r.status).join();
    await db.query(`DELETE FROM settled_parts WHERE id = ANY($1::uuid[])`, [[qh, qx, qy]]);
    assert(movedOlder.ok === true && ofpB !== O2.fingerprint && sides(lateQ2) === "EDITED_SINCE:true/false" && q2Still === "pending"
        && again2.action === "recorded" && again2.replaced === q2 && q2b !== q2 && q2left === 0 && (await lineage(q2)).length === 0 && (await lineage(q2b)).length === 1
        && r2b.status === "pending" && r2b.ofp === ofpB && r2b.nfp === N2.fingerprint && r2b.shown_by === "to April, it says" && r2b.word === "revises"
        && q1Before.status === "pending" && q1Before.ofp === O2.fingerprint && beside === "pending,pending,pending",
      `a pending part whose text has moved with no rebuild since is replaced when the pass names its statement at the texts as they stand: a judgement of the old text refused first, then the row at the old text deleted and named and the judgement a new row; the pair's other pending part is left, and so is the same statement held by the pair's other thought, on a pair with another newer thought and on one with another older (${sides(lateQ2)}; ${again2.action}, replaced ${again2.replaced === q2}; ${r2b.status} at the new text ${r2b.ofp === ofpB}; the other ${q1Before.status}; beside it ${beside})`);
    await db.query(`DELETE FROM thought_work_claims WHERE thought_id = ANY($1::uuid[])`, [[O2.id, N2.id]]);
    // A thought with the same rows of its own and no part, its text moved the same way: what its rebuild queues is the
    // older thought's count without its parts.
    const X2 = await cap("[136] a fourth thought, of neither", 75);
    await edit(X2.id, "[136] a fourth thought, of neither, since edited");
    const rbPlain2 = await rebuild(X2.id, "edit");
    const rbOlder = await rebuild(O2.id, "edit");
    const q1Stale = (await part(q1)).status;
    const staleRejected = await review(q1, "reject", OP, false, "not a part");
    const staleUnforced = await review(q3, "accept", OP);
    const staleForced = await review(q3, "accept", OP, true, "seen both texts");
    const notReplaced = await record(onPair2({ 8: ofpB }));
    assert(editedOlder.ok === false && editedOlder.error === "EDITED_SINCE" && editedOlder.older_edited === true && editedOlder.newer_edited === false
        && rbOlder.stale_parts === 2 && q1Stale === "stale" && (await part(q2b)).status === "pending" && (await queuedFor(N2.id)) === 1 && (await queuedFor(O2.id)) === 0
        && rbPlain2.ok === true && rbPlain2.stale_parts === 0 && rbOlder.enqueued === rbPlain2.enqueued + 1
        && staleRejected.ok === true && staleRejected.was === "stale" && notReplaced.action === "stands" && notReplaced.status === "rejected" && notReplaced.id === q1
        && staleUnforced.ok === false && staleUnforced.error === "EDITED_SINCE" && staleForced.ok === true && staleForced.was === "stale" && (await part(q3)).status === "accepted",
      `the older text moving refuses the accept by its side; the rebuild stales the two parts still at the old text, leaves the one judged at the new and queues the newer thought once for the two, by the report's own count; a stale row may be decided as a stale proposal may: rejected, and then not replaced, or accepted, which the moved text refuses unless forced (${editedOlder.error}, older ${editedOlder.older_edited}; stale_parts ${rbOlder.stale_parts}, ${q1Stale}; enqueued ${rbOlder.enqueued} against ${rbPlain2.enqueued}; ${notReplaced.status}; ${staleUnforced.error}, forced ${staleForced.status})`);
    // The newer text alone moving is read the same way; and a row set stale with its texts where they were (a forced
    // rebuild) is replaced at the very fingerprints it holds: stale is enough.
    const movedNewer = await edit(N2.id, "[136] the launch moved to May");
    const nfpB = await fpOf(N2.id);
    const again3 = await record(onPair2({ 3: "the launch", 4: "to May", 5: "revises", 8: ofpB, 9: nfpB }));
    const forcedStale = (await one<{ r: Report }>(`SELECT rebuild_derived($1::uuid, 'forced'::text, false, NULL::text[], true, false) AS r`, [N2.id])).r;
    const staleAtSame = await part(again3.id);
    const again4 = await record(onPair2({ 3: "the launch", 4: "to May", 5: "revises", 8: ofpB, 9: nfpB }));
    assert(movedNewer.ok === true && nfpB !== N2.fingerprint && again3.action === "recorded" && again3.replaced === q2b && again3.id !== q2b
        && forcedStale.ok === true && staleAtSame.status === "stale" && staleAtSame.ofp === ofpB && staleAtSame.nfp === nfpB
        && again4.action === "recorded" && again4.replaced === again3.id && (await part(again4.id)).status === "pending",
      `…the newer text alone moving replaces a pending row the same way, and a row a forced rebuild set stale with its texts where they were is replaced at the fingerprints it holds (${again3.action}, replaced ${again3.replaced === q2b}; ${staleAtSame.status}; ${again4.action}, replaced ${again4.replaced === again3.id})`);

    // The walk reaches a thought's parts beside its proposals, ahead of the kinds its order does not name: on a thought
    // that fed two thousand judged relations, whose rows alone fill the walk's cap, a moved text still stales every part.
    const V = await cap("[136] the older thought of the hub's pair", 67);
    const W = await cap("[136] a hub thought that fed two thousand relations", 68);
    const onHub = (statement: string) => ({ 0: V.id, 1: W.id, 3: statement, 4: "the hub's words", 5: "updates", 8: V.fingerprint, 9: W.fingerprint });
    const hubParts = [await made(onHub("the first statement")), await made(onHub("the second statement")), await made(onHub("the third statement"))];
    await db.query(`INSERT INTO derivations (artifact_kind, artifact_id, input_ids, input_fingerprints, produced_by, recipe)
                    SELECT 'relation', ('00000000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid, ARRAY[$1::uuid], ARRAY['as judged'], 'test:walk-136', '{"deterministic": false}'::jsonb
                      FROM generate_series(1, 2000) AS g`, [W.id]);
    await edit(W.id, "[136] a hub thought that fed two thousand relations, since edited");
    const rbHub = await rebuild(W.id, "edit");
    const hubStatus = (await Promise.all(hubParts.map(async (id) => (await part(id)).status))).join();
    await db.exec(`DELETE FROM derivations WHERE produced_by = 'test:walk-136'`);
    assert(rbHub.ok === true && rbHub.at_cap === true && rbHub.walked === 2000 && rbHub.stale_parts === 3 && hubStatus === "stale,stale,stale",
      `a thought's parts are walked beside its proposals, so 2,000 relation rows filling the walk's cap leave none unwalked (walked ${rbHub.walked}, at the cap ${rbHub.at_cap}, stale_parts ${rbHub.stale_parts}: ${hubStatus})`);

    // The status is not the guard's. By hand, a stale row goes back to pending with its words as they were, and a
    // reviewer who read it stale and says so is refused; the same UPDATE bringing other words is refused, and its
    // row is left stale.
    const [h0, h1] = hubParts;
    const h0Stale = await part(h0);
    // The UPDATE names two of the guard's columns at the values they hold, so the guard runs, passes it, and writes nothing itself.
    await db.query(`UPDATE settled_parts SET status = 'pending', word = word, statement = statement WHERE id = $1::uuid`, [h0]);
    const handWords = await refused(`UPDATE settled_parts SET status = 'pending', word = 'withdraws', shown_by = 'words written by hand' WHERE id = $1::uuid`, [h1]);
    const byHand = [await part(h0), await part(h1)];
    const lateH = await review(h0, "accept", OP, true, "on the row as read", "stale");
    assert(h0Stale.status === "stale" && JSON.stringify(byHand[0]) === JSON.stringify({ ...h0Stale, status: "pending" }) && GUARD.test(handWords)
        && byHand[1].status === "stale" && byHand[1].word === "updates" && byHand[1].shown_by === "the hub's words"
        && lateH.ok === false && lateH.error === "STALE_READ" && lateH.status === "pending" && (await part(h0)).status === "pending",
      `the status alone moves by hand, and nothing else of the row with it: a stale row taken back to pending is the row it was, the time judged included, a decision on it as read stale is refused and told it is pending, and the same UPDATE with other words is refused, its row left stale (${byHand.map((r) => `${r.status}/${r.word}`).join()}; ${lateH.error} on ${lateH.status}; ${handWords.slice(0, 50)})`);

    // The write reads each text itself, not the row's stored fingerprint, which a raw UPDATE of the text leaves behind:
    // a judgement at the stored fingerprints is of texts no longer there, on each side, and one at the texts' own is
    // recorded.
    const RO = await cap("[136] the budget is 10", 69);
    const RN = await cap("[136] the budget is 12 now", 70);
    await db.query(`UPDATE thoughts SET content = '[136] the budget is 11' WHERE id = $1::uuid`, [RO.id]);
    await db.query(`UPDATE thoughts SET content = '[136] the budget is 13 now' WHERE id = $1::uuid`, [RN.id]);
    const stored = await q<{ id: string; f: string }>(`SELECT id::text AS id, content_fingerprint AS f FROM thoughts WHERE id = ANY($1::uuid[])`, [[RO.id, RN.id]]);
    const storedOf = (id: string) => stored.find((r) => r.id === id)?.f ?? "";
    const onRaw = (over: Record<number, unknown>) => ({ 0: RO.id, 1: RN.id, 3: "the budget is 11", 4: "is 13 now", 5: "updates", ...over });
    const byStored = await record(onRaw({ 8: storedOf(RO.id), 9: storedOf(RN.id) }));
    const byStoredNewer = await record(onRaw({ 8: await fpOf(RO.id), 9: storedOf(RN.id) }));
    const byText = await record(onRaw({ 8: await fpOf(RO.id), 9: await fpOf(RN.id) }));
    await db.query(`DELETE FROM settled_parts WHERE older_id = $1::uuid`, [RO.id]);
    assert(storedOf(RO.id) === RO.fingerprint && storedOf(RN.id) === RN.fingerprint && storedOf(RO.id) !== (await fpOf(RO.id)) && storedOf(RN.id) !== (await fpOf(RN.id))
        && sides(byStored) === "EDITED_SINCE:true/true" && sides(byStoredNewer) === "EDITED_SINCE:false/true" && byText.action === "recorded",
      `the write reads each text, not the stored fingerprint a raw UPDATE of the text leaves behind: a judgement at the stored ones is refused by both sides, at the newer's stored one by that side, and one at the texts' own is recorded (${sides(byStored)}, ${sides(byStoredNewer)}, ${byText.action})`);

    // The accept reads each text itself too. A part judged at the texts as captured; the older text then moved by a raw
    // UPDATE, which leaves the row's stored fingerprint where the part's is: the accept is refused by that side. Put
    // back, and the newer moved the same way: refused by the other. With both moved a reject is made, which reads no
    // text, and a forced accept after it.
    const AO = await cap("[136] the venue is the old hall", 76);
    const AN = await cap("[136] the venue moved to the new hall", 77);
    const pa = await made({ 0: AO.id, 1: AN.id, 3: "the old hall", 4: "moved to the new hall", 5: "revises", 8: AO.fingerprint, 9: AN.fingerprint });
    const rawMove = async (id: string, content: string) => { await db.query(`UPDATE thoughts SET content = $2 WHERE id = $1::uuid`, [id, content]); };
    const refusedBy = (r: Rev) => `${r.ok ? "decided" : r.error}:${r.older_edited}/${r.newer_edited}`;
    await rawMove(AO.id, "[136] the venue is the old hall, they said");
    const acceptRawOlder = await review(pa, "accept", OP);
    await rawMove(AO.id, "[136] the venue is the old hall");
    await rawMove(AN.id, "[136] the venue moved to the newest hall");
    const acceptRawNewer = await review(pa, "accept", OP);
    await rawMove(AO.id, "[136] the venue is the old hall, they said");
    const storedA = await q<{ id: string; f: string }>(`SELECT id::text AS id, content_fingerprint AS f FROM thoughts WHERE id = ANY($1::uuid[])`, [[AO.id, AN.id]]);
    const rejectMoved = await review(pa, "reject", OP, false, "at moved texts");
    const forcedBoth = await review(pa, "accept", OP, true, "seen both texts");
    const paStatus = (await part(pa)).status;
    await db.query(`DELETE FROM settled_parts WHERE id = $1::uuid`, [pa]);
    assert(storedA.find((r) => r.id === AO.id)?.f === AO.fingerprint && storedA.find((r) => r.id === AN.id)?.f === AN.fingerprint
        && refusedBy(acceptRawOlder) === "EDITED_SINCE:true/false" && refusedBy(acceptRawNewer) === "EDITED_SINCE:false/true"
        && rejectMoved.ok === true && rejectMoved.was === "pending" && forcedBoth.ok === true && forcedBoth.was === "rejected" && paStatus === "accepted",
      `the accept reads each text, not the stored fingerprint a raw UPDATE of the text leaves behind: refused by the older side, then by the newer; with both texts moved a reject is made, and a forced accept after it (${refusedBy(acceptRawOlder)}, ${refusedBy(acceptRawNewer)}; ${rejectMoved.status ?? rejectMoved.error}, forced ${forcedBoth.status ?? forcedBoth.error})`);

    // A lineage row whose part is gone is an orphan: a rebuild of one of its thoughts, the orphan rule alone, deletes
    // it. (Nothing finds such a row on its own: the sweep's census in db/rebuild.ts names four kinds, and neither a
    // proposal's nor a part's.) A part deleted takes its own.
    const ghost = "00000000-0000-4000-8000-0000000a0133";
    await db.query(`SELECT ob1_record_derivation('part', $1::uuid, ARRAY[$2::uuid, $3::uuid], ARRAY['x', 'y'], 'consolidate:ghost@p1', '{"deterministic": false}'::jsonb)`, [ghost, O.id, N.id]);
    const sweep = await rebuild(O.id, "sweep", false, true);
    const ghostLeft = await count(`SELECT count(*)::int AS c FROM derivations WHERE artifact_id = $1::uuid`, [ghost]);
    await db.query(`DELETE FROM settled_parts WHERE id = $1::uuid`, [p4]);
    assert(sweep.ok === true && sweep.deleted >= 1 && ghostLeft === 0 && (await lineage(p4)).length === 0 && (await lineage(p1)).length === 1,
      `the orphan rule deletes a lineage row whose part is gone when one of its thoughts is rebuilt, and a deleted part takes its lineage row, another's standing (${sweep.deleted} deleted, ghost ${ghostLeft})`);

    // The grants: a role that decides proposals decides parts, the pass's role records them, a reader of the queue gains nothing.
    // …and two shapes no group gives, each holding one write privilege on the proposals with no read: neither can
    // decide or record a proposal, and neither gains anything on a part.
    await db.exec(`CREATE ROLE ob1_t136_reviewer NOLOGIN; CREATE ROLE ob1_t136_pass NOLOGIN; CREATE ROLE ob1_t136_reader NOLOGIN; CREATE ROLE ob1_t136_updonly NOLOGIN; CREATE ROLE ob1_t136_insonly NOLOGIN;
                   GRANT SELECT, UPDATE ON supersession_proposals TO ob1_t136_reviewer; GRANT SELECT, INSERT, UPDATE ON supersession_proposals TO ob1_t136_pass; GRANT SELECT ON supersession_proposals TO ob1_t136_reader;
                   GRANT UPDATE ON supersession_proposals TO ob1_t136_updonly; GRANT INSERT ON supersession_proposals TO ob1_t136_insonly`);
    const snap = async () => JSON.stringify(await q(`SELECT id::text AS id, status, word, word_group, statement, reviewed_by FROM settled_parts ORDER BY id`));
    const beforeReapply = await snap();
    let reapplied: string;
    try { reapplied = await reapply(NUM); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    // Every privilege a table has, so a role given more than its row says shows it.
    const may = async (role: string) => (await q<{ p: string; y: boolean }>(`SELECT p, has_table_privilege($1, 'settled_parts', p) AS y FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p`, [role])).filter((r) => r.y).map((r) => r.p).join();
    const grants = `${await may("ob1_t136_reviewer")} | ${await may("ob1_t136_pass")} | ${await may("ob1_t136_reader")} | ${await may("ob1_t136_updonly")} | ${await may("ob1_t136_insonly")}`;
    assert(grants === "SELECT,UPDATE | SELECT,INSERT,UPDATE,DELETE |  |  | ", `the proposals' grants are carried to the roles that can decide or record one: a deciding role reads and updates parts, the pass's also inserts and deletes, which is how an undecided part is judged again; a reader of the queue gains nothing, and nor does a role holding UPDATE or INSERT there alone (${grants})`);
    const trgAfter = await count(`SELECT count(*)::int AS c FROM pg_trigger WHERE tgrelid = 'settled_parts'::regclass AND NOT tgisinternal`);
    const checkAfter = await count(`SELECT count(*)::int AS c FROM pg_constraint WHERE conrelid = 'derivations'::regclass AND contype = 'c' AND convalidated AND pg_get_constraintdef(oid) LIKE '%''part''%'`);
    // The decision's later file changed review_settled_part's arguments ([155]), so this file applied again alone
    // puts its six-argument form back beside that one, and a call that gives six arguments or fewer is then
    // ambiguous: the later file is applied over it before the rows below decide a part.
    const formsAtReapply = await functionsNamed("review_settled_part");
    await restoreShipped("review_settled_part");
    assert(reapplied === file && (await snap()) === beforeReapply && trgAfter === 4 && checkAfter === 1 && (await functionsNamed("record_settled_part")) === 1 && formsAtReapply === 2 && (await functionsNamed("review_settled_part")) === 1,
      `a re-apply with parts standing is a no-op: every row as it was, its three triggers and the later file's one, the kind's CHECK validated over the parts' lineage rows, one record_settled_part; its six-argument review_settled_part stands beside the later file's until that file is applied over it (${reapplied.slice(0, 60)}, ${trgAfter}, ${checkAfter}; ${formsAtReapply} forms, then ${await functionsNamed("review_settled_part")})`);
    await db.exec(`DO $$ DECLARE r text; BEGIN FOR r IN SELECT unnest(ARRAY['ob1_t136_reviewer', 'ob1_t136_pass', 'ob1_t136_reader', 'ob1_t136_updonly', 'ob1_t136_insonly']) LOOP EXECUTE format('DROP OWNED BY %I', r); EXECUTE format('DROP ROLE %I', r); END LOOP; END $$`);

    // The grant groups as `migrate.ts --grant` gives them (db/config.mjs's rows): a role holding capture and worker
    // records a part and judges a stale one again, which deletes a row; one holding capture and server decides a part
    // and cannot record one.
    await db.exec(`CREATE ROLE ob1_t136_worker NOLOGIN; CREATE ROLE ob1_t136_server NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_t136_worker, ob1_t136_server`);
    const granted = new Set((await q<{ name: string; present: boolean }>(grantPresenceSql(grantedObjects(["capture", "worker", "server"])))).filter((r) => r.present).map((r) => r.name));
    for (const stmt of grantStatements("ob1_t136_worker", { groups: ["capture", "worker"], present: granted })) await db.exec(stmt);
    for (const stmt of grantStatements("ob1_t136_server", { groups: ["capture", "server"], present: granted })) await db.exec(stmt);
    const asRole = async <R>(role: string, sqlText: string, params: unknown[]): Promise<{ r?: R; refused: string }> => {
      try { return { r: await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ${role}`); return (await tx.query<{ r: R }>(sqlText, params)).rows[0].r; }), refused: "" }; }
      catch (e) { return { refused: `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}` }; }
    };
    const GO = await cap("[136] the grant groups: the offsite is in June", 73);
    const GN = await cap("[136] the grant groups: the offsite moved to July", 74);
    const onGroups = (over: Record<number, unknown>) => args({ 0: GO.id, 1: GN.id, 3: "in June", 4: "moved to July", 5: "revises", 8: GO.fingerprint, 9: GN.fingerprint, ...over });
    const g1 = await asRole<Rec>("ob1_t136_worker", RECORD_SQL, onGroups({}));
    await db.query(`UPDATE settled_parts SET status = 'stale' WHERE id = $1::uuid`, [g1.r?.id ?? null]);
    const g2 = await asRole<Rec>("ob1_t136_worker", RECORD_SQL, onGroups({ 4: "to July, it says" }));
    const gServerWrite = await asRole<Rec>("ob1_t136_server", RECORD_SQL, onGroups({ 3: "the offsite" }));
    const gDecided = await asRole<Rev>("ob1_t136_server", `SELECT review_settled_part($1::uuid, 'accept', 'by the server role', $2::jsonb, false, 'pending') AS r`, [g2.r?.id ?? null, JSON.stringify(OP)]);
    const groupHolds = `${await may("ob1_t136_worker")} | ${await may("ob1_t136_server")}`;
    assert(g1.r?.action === "recorded" && g2.r?.action === "recorded" && g2.r.replaced === g1.r.id && /^42501: /.test(gServerWrite.refused) && gDecided.r?.ok === true && gDecided.r.status === "accepted"
        && groupHolds === "SELECT,INSERT,UPDATE,DELETE | SELECT,UPDATE",
      `the grant groups hold what the two functions ask and no more: a role given capture and worker records a part and judges a stale one again, a row deleted; one given capture and server decides it, is refused a write of its own and holds no INSERT or DELETE (${g1.refused || g1.r?.action}, ${g2.refused || g2.r?.action}; the server role's write ${gServerWrite.refused.slice(0, 60) || "MADE"}; its decision ${gDecided.refused || gDecided.r?.status}; ${groupHolds})`);

    // A role that holds no grant on settled_parts still rebuilds a thought that holds no part: the part's orphan test
    // is a statement of its own, planned when a part's row is first walked. As one arm more of the other kinds' CASE,
    // every plan of that expression read the table: under a generic plan, which a session takes after a few calls,
    // such a role was refused on thoughts with no part at all (review pass 4). On a thought that holds one it is
    // refused, as the file says. The role holds every group's grants but the two rows that name the table.
    await db.exec(`CREATE ROLE ob1_t136_sweeper NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_t136_sweeper`);
    const EVERY_GROUP = ["capture", "server", "worker", "extraction", "structure"];
    const grantedAll = new Set((await q<{ name: string; present: boolean }>(grantPresenceSql(grantedObjects(EVERY_GROUP)))).filter((r) => r.present).map((r) => r.name));
    for (const stmt of grantStatements("ob1_t136_sweeper", { groups: EVERY_GROUP, present: grantedAll })) await db.exec(stmt);
    await db.exec(`REVOKE ALL ON settled_parts FROM ob1_t136_sweeper`);
    const sweepAs = async (id: string): Promise<string> => {
      try {
        return await db.transaction(async (tx) => {
          await tx.exec(`SET LOCAL plan_cache_mode = force_generic_plan`);
          await tx.exec(`SET LOCAL ROLE ob1_t136_sweeper`);
          const r = (await tx.query<{ r: Report }>(`SELECT rebuild_derived($1::uuid, 'sweep'::text, false, NULL::text[], false, true) AS r`, [id])).rows[0].r;
          return r.ok ? "ok" : "answered not ok";
        });
      } catch (e) { return `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; }
    };
    // The thought with no part has a lineage row of its own (its vector's), so the walk has a row to test.
    const SW = await cap("[136] a thought with a vector and no part", 78);
    const ownRows = await count(`SELECT count(*)::int AS c FROM derivations WHERE input_ids @> ARRAY[$1::uuid] AND artifact_kind <> 'part'`, [SW.id]);
    const sweepNoPart = await sweepAs(SW.id), sweepWithPart = await sweepAs(GO.id);
    assert((await may("ob1_t136_sweeper")) === "" && ownRows >= 1 && sweepNoPart === "ok" && /^42501: permission denied for table settled_parts/.test(sweepWithPart),
      `a role with no grant on settled_parts rebuilds a thought that holds no part, a generic plan included, and is refused on one that holds a part (${ownRows} row(s) walked: ${sweepNoPart}; ${sweepWithPart.slice(0, 60)})`);

    // A thought forgotten takes its parts with it, whichever side it is, and their lineage rows: the quotes are its text.
    const SECRET = "vault code 4446-PARTS";
    const F = await cap(`[136] the ${SECRET} opens the store room`, 62);
    const G = await cap(`[136] the store room lock was changed, and the ${SECRET} no longer works`, 63);
    const pf = await made({ 0: F.id, 1: G.id, 3: `the ${SECRET} opens the store room`, 4: `the ${SECRET} no longer works`, 5: "updates", 8: F.fingerprint, 9: G.fingerprint, 10: JSON.stringify({ deterministic: false, model: "stub-writer", quoted: `the ${SECRET} opens the store room` }) });
    await review(pf, "accept", OP, false, `the ${SECRET} is quoted in the note too`);
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[136] forget op', 'operator')`);
    const forgot = (await one<{ r: { ok: boolean; error?: string } }>(`SELECT forget_thought($1::uuid, $2::jsonb) AS r`, [F.id, JSON.stringify({ name: "[136] forget op", scope: "write" })])).r;
    const held = await count(`SELECT count(*)::int AS c FROM settled_parts WHERE older_id = $1::uuid OR newer_id = $1::uuid OR statement LIKE $2 OR shown_by LIKE $2 OR reason LIKE $2 OR review_note LIKE $2`, [F.id, `%${SECRET}%`]);
    const heldLineage = await count(`SELECT count(*)::int AS c FROM derivations WHERE artifact_id = $1::uuid OR (artifact_kind = 'part' AND recipe::text LIKE $2)`, [pf, `%${SECRET}%`]);
    assert(forgot.ok === true && held === 0 && heldLineage === 0,
      `a forgotten thought leaves no part that names it or quotes it, accepted or not, and no lineage row of one (${forgot.error ?? "forgotten"}; ${held} parts, ${heldLineage} lineage rows)`);

    // A thought deleted: the rebuild that goes before counts its parts for the cascade, and the delete takes them.
    const leaving = await rebuild(N.id, "forget", true);
    const partsBefore = await onPair();
    const deleted = (await one<{ r: { ok: boolean } }>(`SELECT delete_thought($1::uuid, $2::jsonb) AS r`, [N.id, JSON.stringify(OP)])).r;
    assert(leaving.ok === true && leaving.cascading.parts === partsBefore && partsBefore === 4 && deleted.ok === true && (await onPair()) === 0
        && (await count(`SELECT count(*)::int AS c FROM derivations WHERE artifact_kind = 'part' AND input_ids @> ARRAY[$1::uuid]`, [N.id])) === 0,
      `a leaving thought's parts are counted for the cascade and go with its row, their lineage rows with them (${leaving.cascading.parts} counted, ${await onPair()} left)`);

  } catch (e) {
    // A throw is a failed row, not the suite's end: the cleanup below runs, and so does whatever follows this section.
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`DELETE FROM settled_parts WHERE older_id IN (SELECT id FROM thoughts WHERE content LIKE '[136]%') OR newer_id IN (SELECT id FROM thoughts WHERE content LIKE '[136]%')`);
    await db.exec(`DELETE FROM derivations WHERE artifact_kind = 'part' OR produced_by = 'test:walk-136'`);
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[136]%'`);
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[136]%'`);
    await db.exec(`DO $$ DECLARE r text; BEGIN FOR r IN SELECT rolname FROM pg_roles WHERE rolname LIKE 'ob1_t136_%' LOOP EXECUTE format('DROP OWNED BY %I', r); EXECUTE format('DROP ROLE %I', r); END LOOP; END $$`);
  }
  // No part and no part's lineage row is left for a later section's re-apply of an older file to trip on (111's CHECK lacks the kind).
  assert((await count(`SELECT count(*)::int AS c FROM settled_parts`)) === 0 && (await count(`SELECT count(*)::int AS c FROM derivations WHERE artifact_kind = 'part'`)) === 0, "the section leaves no part and no part's lineage row behind");
}

console.log("\n[137] Migration 152: a work claim counts its renewals — work_claims.renewals, an integer defaulting to 0 with a check, NULL for a claim from before it (uncounted); a new claim at 0; renew_work_claim and claim_work with the holder's token each raise it by one, a lapsed claim nothing covers counting its revival; a refusal (not yours, released, taken over) leaves it; a takeover's claim starts at 0; an uncounted claim stays uncounted; the claim's jsonb and the listing as the server reads it carry it; a re-apply keeps every count (SMD-4540)");
{
  type Claim = { id: string; renewals: number | null };
  type Answer = { outcome: string; code: string | null; claim: Claim | null; token: string | null };
  const file = files.find((f) => /^\d{3}_claim_renewals\.sql$/.test(f)) ?? "no NNN_claim_renewals.sql";
  await restoreShipped("claim_work");
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[137] a', 'agent'), ('[137] b', 'agent')`);
  const A = JSON.stringify({ name: "[137] a" }), B = JSON.stringify({ name: "[137] b" });
  const ans = async (sql: string, params: unknown[]): Promise<Answer> => {
    try { return (await db.query<{ r: Answer }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, code: null, claim: null, token: null }; }
  };
  const claim = (issue: string, actor: string, token: string | null = null) => ans(`SELECT claim_work($1, NULL, NULL, 14400, $2, $3::jsonb) AS r`, [issue, token, actor]);
  const renew = (id: string, token: string, actor: string) => ans(`SELECT renew_work_claim($1::uuid, $2, 14400, $3::jsonb) AS r`, [id, token, actor]);
  const release = (id: string, token: string, actor: string) => ans(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb) AS r`, [id, token, actor]);
  const countOf = async (id: string) => (await db.query<{ n: number | null }>(`SELECT renewals AS n FROM work_claims WHERE id = $1::uuid`, [id])).rows[0]?.n;
  // Lapsed: all three stamps back five hours, past the four-hour lease, so work_claims_lease holds ([103]'s age() moves two).
  const lapse = (id: string) => db.query(`UPDATE work_claims SET claimed_at = claimed_at - interval '5 hours', renewed_at = renewed_at - interval '5 hours', expires_at = expires_at - interval '5 hours' WHERE id = $1::uuid`, [id]);
  try {
    // The shape: an integer, nullable, defaulting to 0, its check and its comment.
    const col = (await db.query<{ t: string; d: string | null; n: string }>(`SELECT data_type AS t, column_default AS d, is_nullable AS n FROM information_schema.columns WHERE table_name = 'work_claims' AND column_name = 'renewals'`)).rows[0];
    const chk = (await db.query<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'work_claims_renewals_counted'`)).rows[0]?.d ?? "";
    const cc = (await db.query<{ c: string | null }>(`SELECT col_description('work_claims'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'work_claims'::regclass AND attname = 'renewals')) AS c`)).rows[0].c ?? "";
    assert(col?.t === "integer" && col.d === "0" && col.n === "YES" && /CHECK \(\(renewals >= 0\)\)/.test(chk) && /Migration 152 \/ SMD-4540/.test(cc),
      `work_claims.renewals is an integer defaulting to 0, nullable, checked >= 0 and commented (${JSON.stringify(col)}; ${chk})`);

    // A new claim starts at 0; each renewal that lands counts one, by either path.
    const c1 = await claim("SMD-8701", A);
    const r1 = await renew(c1.claim!.id, c1.token!, A);
    const r2 = await claim("SMD-8701", A, c1.token);
    assert(c1.outcome === "claimed" && c1.claim!.renewals === 0 && r1.outcome === "renewed" && r1.claim!.renewals === 1 && r2.outcome === "renewed" && r2.claim!.renewals === 2 && (await countOf(c1.claim!.id)) === 2,
      `a new claim starts at 0, and renew_work_claim and claim_work with the holder's token each count one (${c1.claim?.renewals}, ${r1.claim?.renewals}, ${r2.claim?.renewals})`);

    // A refusal counts nothing: another key's renewal.
    const notYours = await renew(c1.claim!.id, c1.token!, B);
    assert(notYours.code === "CLAIM_NOT_YOURS" && (await countOf(c1.claim!.id)) === 2, `a renewal refused CLAIM_NOT_YOURS leaves the count (${notYours.code}, ${await countOf(c1.claim!.id)})`);

    // A lapsed claim nothing covers, renewed by its holder: revived, and counted.
    await lapse(c1.claim!.id);
    const revived = await renew(c1.claim!.id, c1.token!, A);
    assert(revived.outcome === "renewed" && revived.claim!.renewals === 3, `a lapsed claim nothing covers, renewed by its holder, is revived and counts it (${revived.outcome}, ${revived.claim?.renewals})`);

    // Lapsed again and taken over: the taker's claim starts at 0, the old one keeps its count, and its holder's renewal is refused uncounted.
    await lapse(c1.claim!.id);
    const taken = await claim("SMD-8701", B);
    const late = await renew(c1.claim!.id, c1.token!, A);
    assert(taken.outcome === "claimed" && taken.claim!.renewals === 0 && late.code === "CLAIM_RELEASED" && (await countOf(c1.claim!.id)) === 3,
      `a takeover's claim starts at 0, and the old claim keeps 3 while its holder's renewal is refused CLAIM_RELEASED (${taken.claim?.renewals}, ${late.code}, ${await countOf(c1.claim!.id)})`);

    // A released claim: its renewal refused, the count left.
    const c2 = await claim("SMD-8702", A);
    await renew(c2.claim!.id, c2.token!, A);
    const done = await release(c2.claim!.id, c2.token!, A);
    const afterEnd = await renew(c2.claim!.id, c2.token!, A);
    assert(done.outcome === "released" && done.claim!.renewals === 1 && afterEnd.code === "CLAIM_RELEASED" && (await countOf(c2.claim!.id)) === 1,
      `a released claim answers with its count, and a renewal after it is refused CLAIM_RELEASED and counts nothing (${done.claim?.renewals}, ${afterEnd.code})`);

    // A claim from before 152 (NULL): renewed, it stays uncounted, never read as a count.
    const c3 = await claim("SMD-8703", A);
    await db.query(`UPDATE work_claims SET renewals = NULL WHERE id = $1::uuid`, [c3.claim!.id]);
    const r3 = await renew(c3.claim!.id, c3.token!, A);
    const r4 = await claim("SMD-8703", A, c3.token);
    assert(r3.outcome === "renewed" && r3.claim!.renewals === null && r4.outcome === "renewed" && r4.claim!.renewals === null && (await countOf(c3.claim!.id)) === null,
      `a claim from before 152, uncounted, stays so through renewals by either path (${JSON.stringify(r3.claim?.renewals)}, ${JSON.stringify(r4.claim?.renewals)})`);

    // The listing as the server reads it (store-sql.ts's expression): 143's columns kept, each count read by the claim's id, the listing's order by its ordinality.
    const listed = (await db.query<{ issue: string; renewals: number | null; holder: string }>(
      `SELECT l.issue, l.holder, (SELECT (to_jsonb(w) ->> 'renewals')::int FROM work_claims w WHERE w.id = l.id) AS renewals FROM list_work_claims(ARRAY['SMD-8701', 'SMD-8702', 'SMD-8703'], NULL, true, 10) WITH ORDINALITY AS l ORDER BY l.ordinality`)).rows;
    const outCols = (await db.query<{ out: string }>(`SELECT pg_get_function_result('list_work_claims(text[],text,boolean,integer,text,text,timestamptz,uuid)'::regprocedure) AS out`)).rows[0].out;
    assert(JSON.stringify(listed.map((r) => [r.issue, r.holder, r.renewals])) === JSON.stringify([["SMD-8701", "[137] a", 3], ["SMD-8701", "[137] b", 0], ["SMD-8702", "[137] a", 1], ["SMD-8703", "[137] a", null]]) && !/renewals/.test(outCols),
      `the listing, read as the server reads it in its own order, carries each claim's count, and list_work_claims keeps 143's columns, so a re-apply of 143 can make it again (${JSON.stringify(listed)})`);

    // The check: a count below 0 is refused.
    let refused = "";
    try { await db.query(`UPDATE work_claims SET renewals = -1 WHERE id = $1::uuid`, [c2.claim!.id]); } catch (e) { refused = (e as Error).message; }
    assert(/work_claims_renewals_counted/.test(refused), `a count below 0 is refused by the check (${refused.slice(0, 80) || "taken"})`);

    // A re-apply keeps every count, and a new claim still starts at 0.
    const counts = async () => (await db.query<{ id: string; n: number | null }>(`SELECT id::text AS id, renewals AS n FROM work_claims WHERE issue LIKE 'SMD-870%' ORDER BY id`)).rows;
    const before = await counts();
    await reapply(file.slice(0, 4));
    const after = await counts();
    const c4 = await claim("SMD-8704", A);
    assert(JSON.stringify(after) === JSON.stringify(before) && c4.claim!.renewals === 0, `a re-apply keeps every count, and a new claim still starts at 0 (${after.length} claims; ${c4.claim?.renewals})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'SMD-870%'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[137]%'`).catch(() => {});
  }
}

console.log("\n[138] Migration 153: a pr: or version: subject key names its repository on a brain whose operator names one — subject_key_valid admits pr:<owner>/<repo>#<n> and version:<owner>/<repo>@v<n>.<n> beside 111's shapes, lowercase and as GitHub names them; ob1_subject_repo_refusal at the shape's edges; ob1_subject_scoped_key scoping a bare key alone; subject_repo_settings one standing row at most, history after; set_subject_repo an operator key's alone, by its agent id, lowercasing, refusing a bad repository, writing no setting for the one standing, NULL clearing; setting one maps every standing unscoped pr:/version: subject to it, closed and its twin written with the same by, judge and lineage (scoped_from noted), a moved text mapped too, a scoped key standing already closing the bare one alone, a key scoped to another repository and a ticket untouched, each thread keeping its members under the scoped key; another repository maps nothing scoped already; a clear leaves scoped keys; a stored value the refusal names raising 22000 while the setting says it; a re-apply a no-op (SMD-3887)");
{
  const file = files.find((f) => /^\d{3}_subject_repo_scope\.sql$/.test(f)) ?? "no NNN_subject_repo_scope.sql";
  const failure = async (sql: string, params: unknown[] = []) => {
    try { await db.query(sql, params); return "taken"; } catch (e) { return `${String((e as { code?: string }).code ?? "?")} ${String((e as Error).message).split("\n")[0]}`; }
  };
  try {
    const setRepo = async (repo: string | null, actor: unknown) =>
      (await one<{ r: Record<string, unknown> }>(`SELECT set_subject_repo($1, $2::jsonb) AS r`, [repo, actor === null ? null : JSON.stringify(actor)])).r;
    const repoNow = async () => (await one<{ r: string | null }>(`SELECT ob1_subject_repo() AS r`)).r;
    const settingNow = async () => (await one<{ r: Record<string, unknown> }>(`SELECT subject_repo_setting() AS r`)).r;
    await db.exec(`SELECT set_agent_kind('[138] op', 'operator'); SELECT set_agent_kind('[138] h', 'agent'); INSERT INTO ob1_agents (label) VALUES ('[138] plain') ON CONFLICT DO NOTHING`);
    const idOf = async (label: string) => (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).id;
    const OP = { name: "[138] op", agent_id: await idOf("[138] op") };
    const H = { name: "[138] h", agent_id: await idOf("[138] h") };

    // The shape: the table, its one-standing index, two triggers; nine functions made by 153 and subject_key_valid
    // replaced, all ten commented by 153, the reads and the setter-frame check STABLE, the rules IMMUTABLE, the setter
    // and the guard VOLATILE, none SECURITY DEFINER.
    const cols = (await one<{ c: string }>(`SELECT string_agg(attname || ' ' || format_type(atttypid, atttypmod) || CASE WHEN attnotnull THEN ' not null' ELSE '' END, ', ' ORDER BY attnum) AS c
        FROM pg_attribute WHERE attrelid = 'subject_repo_settings'::regclass AND attnum > 0 AND NOT attisdropped`)).c;
    const idx = (await one<{ d: string | null }>(`SELECT pg_get_indexdef(to_regclass('subject_repo_settings_one_standing')) AS d`)).d ?? "";
    const trig = (await one<{ t: string }>(`SELECT string_agg(tgname || ':' || tgtype::text, ' ' ORDER BY tgname) AS t FROM pg_trigger WHERE tgrelid = 'subject_repo_settings'::regclass AND NOT tgisinternal`)).t;
    const FNS = ["subject_key_valid(text)", "ob1_subject_repo_refusal(text)", "ob1_subject_scoped_key(text, text)", "ob1_subject_repo_settings_guard()", "ob1_subject_repo()", "set_subject_repo(text, jsonb, boolean)", "subject_repo_setting()", "ob1_subject_repo_map_max()", "ob1_subject_repo_settings_by_setter()", "ob1_subject_unscoped_key(text)"];
    const fns = await q<{ f: string; v: string; d: boolean; c: string | null }>(
      `SELECT p.oid::regprocedure::text AS f, p.provolatile AS v, p.prosecdef AS d, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = ANY ($1::regprocedure[]) ORDER BY 1`, [FNS]);
    const vol = Object.fromEntries(fns.map((f) => [f.f, f.v]));
    assert(cols === "id bigint not null, repo text not null, set_by text not null, set_by_agent_id uuid not null, set_at timestamp with time zone not null, ended_at timestamp with time zone, ended_by text, ended_by_agent_id uuid"
           && /UNIQUE INDEX subject_repo_settings_one_standing ON public\.subject_repo_settings USING btree \(\(true\)\) WHERE \(ended_at IS NULL\)/.test(idx)
           && trig === "subject_repo_settings_history:31 subject_repo_settings_no_truncate:34"
           && fns.length === 10 && fns.every((f) => !f.d && /[Mm]igrations? (111, )?153(, 155)? \/ (SMD-3306, )?SMD-3887/.test(f.c ?? ""))
           && vol["subject_key_valid(text)"] === "i" && vol["ob1_subject_repo_refusal(text)"] === "i" && vol["ob1_subject_scoped_key(text,text)"] === "i" && vol["ob1_subject_repo_map_max()"] === "i" && vol["ob1_subject_repo_settings_by_setter()"] === "s" && vol["ob1_subject_unscoped_key(text)"] === "i"
           && vol["ob1_subject_repo()"] === "s" && vol["subject_repo_setting()"] === "s"
           && vol["set_subject_repo(text,jsonb,boolean)"] === "v" && vol["ob1_subject_repo_settings_guard()"] === "v",
      `the table's columns, its one-standing index, a row trigger before INSERT, UPDATE and DELETE and a statement trigger before TRUNCATE; ten functions commented by 153 with the right volatilities, none SECURITY DEFINER (${cols}; ${trig}; ${fns.map((f) => `${f.f}:${f.v}`).join(", ")})`);
    // The key shapes' sentinel stands above the function in the file (a SQL body keeps no comment); the mapping's is in the setter's body.
    assert(/ob1:subject-key-shapes[\s\S]*CREATE OR REPLACE FUNCTION subject_key_valid/.test(readFileSync(join(MIGRATIONS, file), "utf8"))
           && /ob1:subject-repo-mapping/.test(String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'set_subject_repo(text, jsonb, boolean)'::regprocedure`)).s)),
      "the sentinels: the key shapes above subject_key_valid, the mapping in the setter's body");

    // The key's shapes: 111's still admitted, a scoped pr: and version: beside them, lowercase and as GitHub names an owner and a repository.
    const valid = async (k: string) => (await one<{ v: boolean | null }>(`SELECT subject_key_valid($1) AS v`, [k])).v === true;
    const owner39 = `a${"b".repeat(37)}c`, repo100 = "r".repeat(100);
    const good = ["pr:727", "version:v1.9.0", "ticket:SMD-3887", "phrase:dolphin", "pr:mharris-sgymd/ob1#865", "pr:a/b.c_d-e#1", `pr:${owner39}/x#123456789`, `pr:o/${repo100}#1`,
                  "version:o/r@v1.2", "version:o/r@v1.2.3.4", "pr:o-1/r#7"];
    const bad = ["pr:Mharris/ob1#1", "pr:o/R#1", "pr:o/r#", "pr:o/#1", "pr:/r#1", "pr:-o/r#1", "pr:o-/r#1", `pr:${owner39}d/x#1`, `pr:o/${repo100}r#1`, "pr:o/r#12a", "pr:o/r#1234567890",
                 "pr:o/r/x#1", "pr:o/..#1", "pr:o/.#1", "version:o/r@1.2", "version:o/r@v1", "version:o/r#v1.2", "version:O/r@v1.2", "version:o/..@v1.2"];
    const goodOk = await Promise.all(good.map(valid)), badOk = await Promise.all(bad.map(valid));
    assert(goodOk.every(Boolean), `subject_key_valid admits 111's shapes and a key scoped to its repository (${good.filter((_, i) => !goodOk[i]).join(" | ") || "all"})`);
    assert(badOk.every((x) => !x), `…and refuses capitals, an empty part, an edge hyphen, an owner past 39 or a repository past 100, a bad number or version, a third path part, . or .., the wrong separator (${bad.filter((_, i) => badOk[i]).join(" | ") || "none admitted"})`);
    // subject.ts's subjectKeyValid mirrors it (the sentinel's contract): the thread read and the extractor take the keys the setter writes.
    const mirrorOff = [...good, ...bad].filter((k, i) => subjectKeyValid(k) !== (i < good.length));
    assert(mirrorOff.length === 0, `subject.ts's subjectKeyValid agrees with subject_key_valid on every key above (${mirrorOff.join(" | ") || "all agree"})`);

    // The refusal at the shape's edges, and a bare key scoped.
    const refusal = async (r: string | null) => (await one<{ r: string | null }>(`SELECT ob1_subject_repo_refusal($1) AS r`, [r])).r;
    const refs = await Promise.all([null, "o/r", "Owner/r", "owner", "o/r/x", "-o/r", "o/..", "o/.", `${owner39}/r`, `${owner39}d/r`].map(refusal));
    assert(/a repository is required/.test(refs[0] ?? "") && refs[1] === null && /lowercase/.test(refs[2] ?? "") && /<owner>\/<repo>/.test(refs[3] ?? "") && /<owner>\/<repo>/.test(refs[4] ?? "")
           && refs[5] !== null && /not \. or \.\./.test(refs[6] ?? "") && /not \. or \.\./.test(refs[7] ?? "") && refs[8] === null && refs[9] !== null,
      `ob1_subject_repo_refusal refuses NULL, capitals, no repository, a third part, an edge hyphen, . and .., an owner of 40; takes o/r and an owner of 39 (${refs.map((r) => r === null ? "ok" : r.slice(0, 18)).join(" | ")})`);
    // subject-repo.ts's subjectRepoValid mirrors it on the lowercase value set_subject_repo stores (SMD-3887 PR 3b-2): the
    // operation's schema takes it, so a repository the schema admits is one the setter stores, and BAD_REPO stays unreachable.
    const repos = ["o/r", "owner", "o/r/x", "-o/r", "o-/r", "o--p/r", "o/..", "o/.", "o/...", "o/.x", `${owner39}/r`, `${owner39}d/r`, `o/${"r".repeat(100)}`, `o/${"r".repeat(101)}`, "o/r_x-1.2", "o/r#1", "o r/x", "o/", "/r", ""];
    const repoRefs = await Promise.all(repos.map(refusal));
    const repoOff = repos.filter((r, i) => subjectRepoValid(r) !== (repoRefs[i] === null));
    assert(repoOff.length === 0 && repoRefs.filter((r) => r === null).length >= 6,
      `subject-repo.ts's subjectRepoValid agrees with ob1_subject_repo_refusal on every lowercase repository above (${repoOff.join(" | ") || `all agree, ${repoRefs.filter((r) => r === null).length} taken`})`);
    const scoped = await q<{ k: string | null }>(`SELECT ob1_subject_scoped_key(k, r) AS k FROM (VALUES (1, 'pr:12', 'o/r'), (2, 'version:v1.2.3', 'o/r'), (3, 'ticket:SMD-1', 'o/r'), (4, 'phrase:x y', 'o/r'), (5, 'pr:a/b#12', 'o/r'), (6, 'pr:12', NULL)) AS v(n, k, r) ORDER BY n`);
    const unscoped = await q<{ k: string | null }>(`SELECT ob1_subject_unscoped_key(k) AS k FROM (VALUES (1, 'pr:o/r#12'), (2, 'version:o-1/r.x@v1.2.3'), (3, 'pr:12'), (4, 'ticket:SMD-1'), (5, 'phrase:pr:a/b#1'), (6, NULL)) AS v(n, k) ORDER BY n`);
    assert(unscoped.map((s) => String(s.k)).join(",") === "pr:12,version:v1.2.3,pr:12,ticket:SMD-1,phrase:pr:a/b#1,null"
           && ["pr:o/r#12", "version:o-1/r.x@v1.2.3", "pr:12", "ticket:SMD-1", "phrase:pr:a/b#1"].map(unscopedKey).join(",") === unscoped.slice(0, 5).map((s) => s.k).join(","),
      `ob1_subject_unscoped_key gives a scoped key's bare form, and any other key, and NULL, as given, as subject.ts's unscopedKey does (${unscoped.map((s) => String(s.k)).join(",")})`);
    assert(scoped.map((s) => s.k).join(",") === "pr:o/r#12,version:o/r@v1.2.3,ticket:SMD-1,phrase:x y,pr:a/b#12,pr:12",
      `ob1_subject_scoped_key scopes a bare pr: and version: key, and leaves a ticket, a phrase, a key scoped already and a NULL repository as given (${scoped.map((s) => s.k).join(",")})`);

    // No setting: no repository, the setting says none.
    const none = { r: await repoNow(), s: await settingNow() };
    assert(none.r === null && none.s.repo === null && none.s.source === "none", `with no setting there is no repository, and subject_repo_setting() says source none (${JSON.stringify(none.s)})`);

    // Who may set: an operator key by its agent id; a name alone, an agent's key, an unclassified key refused; no envelope raises; a bad repository BAD_REPO.
    const refusedBy = [await setRepo("o/r", { name: "[138] op" }), await setRepo("o/r", H), await setRepo("o/r", { name: "[138] plain", agent_id: await idOf("[138] plain") })];
    const noEnvelope = await failure(`SELECT set_subject_repo('o/r')`);
    const badRepo = [await setRepo("owner", OP), await setRepo("o/r/x", OP), await setRepo("o/..", OP)];
    assert(refusedBy.every((r) => r.ok === false && r.error === "NOT_OPERATOR") && refusedBy[0].kind === null && refusedBy[1].kind === "agent" && refusedBy[2].kind === null
           && /needs a holder: no actor envelope names one/.test(noEnvelope)
           && badRepo.every((r) => r.ok === false && r.error === "BAD_REPO") && (await repoNow()) === null,
      `only an operator key by its agent id sets the repository; a name alone, an agent's and an unclassified key answer NOT_OPERATOR, no envelope raises, a bad repository BAD_REPO, nothing set (${refusedBy.map((r) => `${r.error}:${r.kind}`).join(", ")}; ${badRepo.map((r) => r.error).join(",")})`);

    // The mapping. Thoughts at known times, so each thread's order is the test's; subjects found by a model pass.
    const K = "subject:test-138@p1";
    let n = 0;
    const name: Record<string, string> = {};
    const thought = async (label: string) => {
      const id = (await one<{ id: string }>(`INSERT INTO thoughts (content, metadata, created_at) VALUES ($1, '{}', '2027-06-01T00:00:00Z'::timestamptz + make_interval(mins => $2::int)) RETURNING id::text`, [`[138] ${label}`, ++n])).id;
      name[id] = label;
      return id;
    };
    const fp = async (id: string) => (await one<{ f: string }>(`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = $1::uuid`, [id])).f;
    const subjects = async (id: string, keys: string[]) => (await one<{ r: { ok: boolean; action: string } }>(
      `SELECT record_thought_subjects($1::uuid, $2::text[], 'model', $3, NULL::uuid, $4, '{"deterministic": false, "model": "test"}'::jsonb) AS r`, [id, keys, K, await fp(id)])).r;
    const standing = async (id: string) => (await q<{ key: string; by: string; judge: string }>(
      `SELECT payload->>'key' AS key, payload->>'by' AS by, payload->>'judge_key' AS judge FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'subject' AND valid_until IS NULL ORDER BY 1`, [id]));
    const keysOf = async (id: string) => (await standing(id)).map((s) => s.key).join(",");
    const edges = async (key: string) => (await q<{ newer: string; older: string }>(
      `SELECT thought_id::text AS newer, payload->>'target' AS older FROM thought_facets WHERE kind = 'relation' AND valid_until IS NULL AND payload->>'key' = $1`, [key]))
      .map((e) => `${name[e.newer] ?? "?"}→${name[e.older] ?? "?"}`).sort().join(" ");
    const lineageOf = async (thoughtId: string, key: string) => (await one<{ inputs: string[]; fps: string[]; by: string; recipe: Record<string, unknown>; stale: string | null; why: string | null }>(
      `SELECT d.input_ids::text[] AS inputs, d.input_fingerprints AS fps, d.produced_by AS by, d.recipe, d.stale_since::text AS stale, d.stale_reason AS why FROM thought_facets f JOIN derivations d ON d.artifact_kind = 'subject' AND d.artifact_id = f.id
        WHERE f.thought_id = $1::uuid AND f.kind = 'subject' AND f.payload->>'key' = $2 ORDER BY f.created_at DESC LIMIT 1`, [thoughtId, key]));

    const t1 = await thought("t1"), t2 = await thought("t2"), t3 = await thought("t3"), t4 = await thought("t4"), t5 = await thought("t5"), t6 = await thought("t6");
    await subjects(t1, ["pr:12"]);
    await subjects(t2, ["pr:12"]);
    await subjects(t3, ["version:v1.2", "ticket:SMD-91370"]);
    await subjects(t4, ["pr:o2/other#12"]);
    await subjects(t5, ["pr:7", "pr:o/r#7"]);
    await subjects(t6, ["pr:12"]);
    const t6Before = await lineageOf(t6, "pr:12");
    // t6's text moves after its subject was found: record_thought_subjects would refuse it as stale, the mapping does not.
    await db.query(`UPDATE thoughts SET content = content || ' — moved since' WHERE id = $1::uuid`, [t6]);
    // The mapping's counts are the brain's: no other section left a bare pr: or version: subject standing.
    const stray = (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_facets f JOIN thoughts t ON t.id = f.thought_id
        WHERE t.content NOT LIKE '[138]%' AND f.kind = 'subject' AND f.valid_until IS NULL AND (f.payload->>'key' ~ '^pr:[0-9]+$' OR f.payload->>'key' ~ '^version:v')`)).c;
    assert(stray === 0, `no other section's bare pr: or version: subject stands, so the mapping's counts are this section's (${stray})`);
    const before = { pr12: await edges("pr:12"), other: await edges("pr:o2/other#12") };
    assert(before.pr12 === "t2→t1 t6→t2", `before: the bare pr:12 thread runs t1, t2, t6 (${before.pr12})`);

    // The cap (review pass 2): one mapping holds two thread locks a key to its commit, so past ob1_subject_repo_map_max()
    // distinct keys the setting is refused, nothing written. Lowered here to 2, under the 3 keys these thoughts hold.
    await db.exec(`CREATE OR REPLACE FUNCTION ob1_subject_repo_map_max() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 2 $$`);
    const capped = await setRepo("o/r", OP);
    const keysCapped = `${await keysOf(t1)};${await keysOf(t3)};${await keysOf(t5)}`;
    await restoreShipped("ob1_subject_repo_map_max");
    assert(capped.ok === false && capped.error === "TOO_MANY_KEYS" && capped.keys === 3 && capped.max === 2 && /would move at least 3 distinct pr: and version: keys, each to a target of its own, in one transaction, 6 or more thread locks held to the commit, past the 4 \(two for each of 2 keys\)/.test(String(capped.message)) && capped.targets === null
           && (await repoNow()) === null && keysCapped === "pr:12;ticket:SMD-91370,version:v1.2;pr:7,pr:o/r#7"
           && (await one<{ m: number }>(`SELECT ob1_subject_repo_map_max() AS m`)).m === 2000,
      `past the cap the setting answers TOO_MANY_KEYS, naming the keys and the cap, and nothing is set or mapped; the shipped cap is 2,000 (${JSON.stringify(capped).slice(0, 160)})`);
    // A rebuild asked of t6's subject (063's mark) is asked of its twin once mapped.
    await db.query(`UPDATE derivations d SET stale_since = '2027-06-02T00:00:00Z', stale_reason = 'test: asked before the mapping' FROM thought_facets f
        WHERE d.artifact_kind = 'subject' AND d.artifact_id = f.id AND f.thought_id = $1::uuid AND f.kind = 'subject' AND f.valid_until IS NULL`, [t6]);

    const set1 = await setRepo(" O/R ", OP);
    const unscopedLeft = (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_facets f JOIN thoughts t ON t.id = f.thought_id
        WHERE t.content LIKE '[138]%' AND f.kind = 'subject' AND f.valid_until IS NULL AND (f.payload->>'key' ~ '^pr:[0-9]+$' OR f.payload->>'key' ~ '^version:v')`)).c;
    assert(set1.ok === true && set1.changed === true && set1.repo === "o/r" && set1.previous === null && set1.mapped === 4 && set1.closed_alone === 1 && set1.keys === 3 && set1.thoughts === 5
           && (await repoNow()) === "o/r" && unscopedLeft === 0,
      `an operator sets the repository, trimmed and lowercased, and every standing unscoped pr:/version: subject is mapped: 4 written as twins, 1 closed alone, 3 distinct keys over 5 thoughts, none unscoped left (${JSON.stringify(set1)})`);
    const after = { t1: await keysOf(t1), t3: await keysOf(t3), t4: await keysOf(t4), t5: await keysOf(t5), t6: await keysOf(t6), s1: await standing(t1) };
    assert(after.t1 === "pr:o/r#12" && after.t3 === "ticket:SMD-91370,version:o/r@v1.2" && after.t4 === "pr:o2/other#12" && after.t5 === "pr:o/r#7" && after.t6 === "pr:o/r#12"
           && after.s1[0].by === "model" && after.s1[0].judge === K,
      `each thought's keys after: scoped with the same by and judge, a ticket beside a version untouched, a key scoped to another repository untouched, a bare key beside its scoped twin closed alone, a moved text mapped too (${JSON.stringify(after).slice(0, 220)})`);
    const l6 = await lineageOf(t6, "pr:o/r#12");
    assert(l6 !== undefined && l6.by === K && JSON.stringify(l6.inputs) === JSON.stringify(t6Before.inputs) && JSON.stringify(l6.fps) === JSON.stringify(t6Before.fps)
           && l6.recipe.scoped_from === "pr:12" && l6.recipe.repo === "o/r" && l6.recipe.model === "test" && l6.recipe.deterministic === false
           && l6.stale !== null && l6.stale.startsWith("2027-06-02") && l6.why === "test: asked before the mapping",
      `a twin's lineage is its closed facet's — the same inputs, fingerprints and pass, the recipe kept, the rebuild asked of it kept — noting scoped_from and repo; the moved text's twin keeps the fingerprint its subject was found at (${JSON.stringify(l6).slice(0, 240)})`);
    const threads = { bare: await edges("pr:12"), scoped: await edges("pr:o/r#12"), other: await edges("pr:o2/other#12") };
    assert(threads.bare === "" && threads.scoped === before.pr12 && threads.other === before.other,
      `the threads re-link at the commit: the bare key's edges close, the scoped key's thread holds the same members in the same order, another repository's unmoved (${JSON.stringify(threads)})`);

    // The door scopes once a repository stands (review pass 1): a pass finding the bare key again keeps the scoped one,
    // and a new thought's bare keys are written scoped, joining the thread.
    const again = await subjects(t1, ["pr:12"]);
    const t8 = await thought("t8");
    await subjects(t8, ["pr:12", "version:v1.2"]);
    assert(again.ok === true && again.action === "kept" && (await keysOf(t1)) === "pr:o/r#12" && (await keysOf(t8)) === "pr:o/r#12,version:o/r@v1.2"
           && (await edges("pr:o/r#12")) === "t2→t1 t6→t2 t8→t6" && (await edges("pr:12")) === "",
      `with a repository set the door writes a bare key scoped: a pass finding pr:12 again keeps the mapped key, and a new thought joins the scoped thread, none bare (${again.action}; ${await keysOf(t8)}; ${await edges("pr:o/r#12")})`);

    // The locks: the door takes the repository lock shared, the setter exclusive, so neither interleaves with the other.
    type Tx = { query: <T>(s: string, p?: unknown[]) => Promise<{ rows: T[] }> };
    // No pid filter: PGlite is one backend, and its pg_locks gives pid null against a pg_backend_pid() of 0.
    const repoLock = async (tx: Tx) => (await tx.query<{ m: string }>(`SELECT string_agg(l.mode, ',') AS m FROM pg_locks l
        WHERE l.locktype = 'advisory' AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('ob1:subject-repo', 0)`)).rows[0].m;
    let doorMode: string | null = null, setterMode: string | null = null, ticketMode: string | null = "unread";
    const t2fp = await fp(t2), t3fp = await fp(t3);  // read before: PGlite's one connection waits on the transaction for a read through db inside it
    await db.transaction(async (tx) => {
      await tx.query(`SELECT record_thought_subjects($1::uuid, '{pr:12}'::text[], 'model', $2, NULL::uuid, $3, NULL::jsonb)`, [t2, K, t2fp]);
      doorMode = await repoLock(tx);
    });
    // A set with no bare key takes the lock too, since it closes whatever stands (review pass 3; pass 2 had dropped it),
    // and so does close_thought_subjects.
    await db.transaction(async (tx) => {
      await tx.query(`SELECT record_thought_subjects($1::uuid, '{ticket:SMD-91370}'::text[], 'model', $2, NULL::uuid, $3, NULL::jsonb)`, [t3, K, t3fp]);
      ticketMode = await repoLock(tx);
    });
    const t3facets = (await q<{ id: string }>(`SELECT id::text FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'subject' AND valid_until IS NULL`, [t3])).map((r) => r.id);
    let closeMode: string | null = "unread", closed: Record<string, unknown> = {};
    await db.transaction(async (tx) => {
      closed = (await tx.query<{ c: Record<string, unknown> }>(`SELECT close_thought_subjects($1::uuid, $2::uuid[], $3) AS c`, [t3, t3facets, t3fp])).rows[0].c;
      closeMode = await repoLock(tx);
    });
    await subjects(t3, ["version:v1.2", "ticket:SMD-91370"]);
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_subject_repo('o/r', $1::jsonb)`, [JSON.stringify(OP)]);
      setterMode = await repoLock(tx);
    });
    assert(doorMode === "ShareLock" && setterMode === "ExclusiveLock" && ticketMode === "ShareLock" && closeMode === "ShareLock" && closed.action === "closed"
           && (await keysOf(t3)) === "ticket:SMD-91370,version:o/r@v1.2",
      `record_thought_subjects holds the ob1:subject-repo lock shared, for a ticket's set too, close_thought_subjects shared, set_subject_repo exclusive (${doorMode}; ${ticketMode}; ${closeMode} ${String(closed.action)}; ${setterMode})`);

    // The one standing: nothing written, in the changed reply's shape. Another repository: keys scoped to the first stay, nothing
    // to map, and a bare key written under it is scoped to it. Cleared, a bare key is written bare; the first set again maps
    // it, and a version too long once scoped stands bare, counted.
    const same = await setRepo("o/r", OP);
    const other = await setRepo("o3/x", OP);
    const t7 = await thought("t7");
    await subjects(t7, ["pr:99"]);
    // A re-pass of a thought mapped under o/r keeps its scoped key under o3/x, and again after a clear, so the thread
    // does not split a member at a time (the maintainer, 2026-11-23, review pass 2).
    const keptUnderOther = await subjects(t1, ["pr:12"]);
    const keysUnderOther = await keysOf(t1);
    await setRepo(null, OP);
    const keptCleared = await subjects(t1, ["pr:12"]);
    assert(keptUnderOther.action === "kept" && keysUnderOther === "pr:o/r#12" && keptCleared.action === "kept" && (await keysOf(t1)) === "pr:o/r#12"
           && (await edges("pr:o/r#12")) === "t2→t1 t6→t2 t8→t6" && (await edges("pr:o3/x#12")) === "" && (await edges("pr:12")) === "",
      `a bare key the thought holds already scoped keeps that facet, under another repository and after a clear: the thread stays whole (${keptUnderOther.action}, ${keysUnderOther}; ${keptCleared.action}; ${await edges("pr:o/r#12")})`);
    const t9 = await thought("t9"), t10 = await thought("t10");
    const LONG = `version:v1.${"7".repeat(196)}`;  // 207 characters bare, 211 scoped to o/r
    await subjects(t9, ["pr:98"]);
    await subjects(t10, [LONG]);
    // The setter takes every key it moves' thread lock before its commit, in key order (review pass 2): held inside the
    // transaction already, where the re-links' own locks would come only at the commit. None for a key it leaves.
    const threadLocks = async (tx: Tx, keys: string[]) => (await tx.query<{ k: string }>(`SELECT k FROM unnest($1::text[]) AS k
        WHERE EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('ob1:thread:' || k, 0)) ORDER BY k`, [keys])).rows.map((r) => r.k).join(",");
    let back: Record<string, unknown> = {}, heldBefore = "unread";
    await db.transaction(async (tx) => {
      back = (await tx.query<{ r: Record<string, unknown> }>(`SELECT set_subject_repo('o/r', $1::jsonb) AS r`, [JSON.stringify(OP)])).rows[0].r;
      heldBefore = await threadLocks(tx, ["pr:98", "pr:o/r#98", LONG]);
    });
    assert(heldBefore === "pr:98,pr:o/r#98", `the setter holds each moved key's thread lock, bare and scoped, before its commit, and none for a key it leaves (${heldBefore})`);
    const t11 = await thought("t11");
    await subjects(t11, [LONG]);
    assert(same.ok === true && same.changed === false && same.mapped === 0 && same.closed_alone === 0 && same.unscopable === 0 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(String(same.set_at))
           && other.changed === true && other.repo === "o3/x" && other.previous === "o/r" && other.mapped === 0 && (await keysOf(t1)) === "pr:o/r#12"
           && (await keysOf(t7)) === "pr:o3/x#99"
           && back.changed === true && back.previous === null && back.mapped === 1 && back.unscopable === 1 && back.thoughts === 1 && (await keysOf(t9)) === "pr:o/r#98" && (await keysOf(t10)) === LONG
           && (await keysOf(t11)) === LONG && (await keysOf(t7)) === "pr:o3/x#99",
      `the repository standing writes nothing, its reply in the changed one's shape; another maps nothing scoped already, and scopes a key written under it to itself; cleared, a bare key is written bare and mapped when one is set again, while a version too long once scoped stands bare, counted, in the setter and the door alike (${JSON.stringify(same).slice(0, 90)}; ${other.mapped}; ${JSON.stringify(back).slice(0, 120)})`);

    // The standing repository set again maps a bare key a raw write left under it, writing no setting (review pass 4).
    const t13 = await thought("t13");
    await db.query(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'subject', jsonb_build_object('key', 'pr:55', 'by', 'model', 'judge_key', $2::text))`, [t13, K]);
    const settingBefore = await settingNow();
    const repair = await setRepo("o/r", OP);
    const again2 = await setRepo("o/r", OP);
    assert(repair.ok === true && repair.changed === false && repair.repo === "o/r" && repair.previous === "o/r" && repair.mapped === 1 && repair.thoughts === 1 && repair.set_at === settingBefore.set_at
           && (await keysOf(t13)) === "pr:o/r#55" && (await settingNow()).set_at === settingBefore.set_at
           && again2.changed === false && again2.mapped === 0 && again2.thoughts === 0,
      `the repository standing, set again, maps a bare key a raw write left, writing no setting; once none stands it maps nothing (${JSON.stringify(repair).slice(0, 160)}; ${JSON.stringify(again2).slice(0, 60)})`);

    // A mistaken repository corrected (review pass 5, the maintainer's choice of 2026-11-24): set by default, a change
    // leaves the keys scoped to the one it replaces; with remap_previous it moves them, each thread kept whole. A
    // remap with no repository to move to is refused, and keys scoped to any other repository stay.
    const setRepoRemap = async (repo: string | null) =>
      (await one<{ r: Record<string, unknown> }>(`SELECT set_subject_repo($1, $2::jsonb, true) AS r`, [repo, JSON.stringify(OP)])).r;
    await setRepo("o/typo", OP);
    const t14 = await thought("t14"), t15 = await thought("t15"), t16 = await thought("t16");
    await subjects(t14, ["pr:77"]);
    await subjects(t15, ["pr:77"]);
    await subjects(t16, ["version:v9.9"]);
    const typoKeys = `${await keysOf(t14)};${await keysOf(t16)}`;
    const needsRepo = await setRepoRemap(null);
    const fixed = await setRepoRemap("o/r");
    const l14 = await lineageOf(t14, "pr:o/r#77");
    assert(typoKeys === "pr:o/typo#77;version:o/typo@v9.9" && needsRepo.ok === false && needsRepo.error === "REMAP_NEEDS_REPO"
           && fixed.ok === true && fixed.changed === true && fixed.previous === "o/typo" && fixed.remapped === 3 && fixed.mapped === 3 && fixed.thoughts === 3
           && (await keysOf(t14)) === "pr:o/r#77" && (await keysOf(t15)) === "pr:o/r#77" && (await keysOf(t16)) === "version:o/r@v9.9"
           && (await edges("pr:o/r#77")) === "t15→t14" && (await edges("pr:o/typo#77")) === ""
           && (await keysOf(t1)) === "pr:o/r#12" && (await keysOf(t7)) === "pr:o3/x#99" && l14?.recipe.scoped_from === "pr:o/typo#77" && l14?.recipe.repo === "o/r",
      `with remap_previous a change moves the keys scoped to the repository it replaces, each thread whole, its lineage noting what it was scoped from; with no repository it is refused; other repositories' keys stay (${typoKeys}; ${String(needsRepo.error)}; ${JSON.stringify(fixed).slice(0, 180)})`);

    // The guard's schema-qualified frame is test-upgrade [20cp]'s: this suite's one connection compiled the setter long
    // before, under its unqualified name (review pass 4).

    // A clear is a NULL passed on purpose: a call naming the actor alone matches no function (review pass 1).
    const actorOnly = await failure(`SELECT set_subject_repo(p_actor => $1::jsonb)`, [JSON.stringify(OP)]);
    assert(/^42883 /.test(actorOnly) && (await repoNow()) === "o/r", `a call naming the actor alone is refused, the repository standing (${actorOnly.slice(0, 80)})`);

    // A clear: the setting ends, scoped keys stay, and there is no repository again.
    const clear = await setRepo(null, OP);
    assert(clear.ok === true && clear.changed === true && clear.repo === null && clear.previous === "o/r" && clear.mapped === 0 && (await repoNow()) === null
           && (await settingNow()).source === "none" && (await keysOf(t1)) === "pr:o/r#12",
      `a clear ends the setting and maps nothing: scoped keys stay, the repository is none (${JSON.stringify(clear).slice(0, 120)})`);

    // History: a row changes only to end, once; a DELETE, a TRUNCATE refused; a raw row with a bad repository, a second standing row, a non-operator maker refused.
    await setRepo("o/r", OP);
    const hist = [
      await failure(`UPDATE subject_repo_settings SET repo = 'o/s' WHERE ended_at IS NULL`),
      await failure(`DELETE FROM subject_repo_settings WHERE ended_at IS NOT NULL`),
      await failure(`TRUNCATE subject_repo_settings`),
      await failure(`INSERT INTO subject_repo_settings (repo, set_by, set_by_agent_id, set_at) VALUES ('O/R', 'x', $1::uuid, now())`, [OP.agent_id]),
      await failure(`INSERT INTO subject_repo_settings (repo, set_by, set_by_agent_id, set_at) VALUES ('o/s', 'x', $1::uuid, now())`, [OP.agent_id]),
      await failure(`INSERT INTO subject_repo_settings (repo, set_by, set_by_agent_id, set_at) VALUES ('o/s', 'x', $1::uuid, now())`, [H.agent_id]),
      await failure(`UPDATE subject_repo_settings SET ended_at = now(), ended_by = 'x', ended_by_agent_id = $1::uuid WHERE ended_at IS NULL`, [H.agent_id]),
    ];
    // A raw write a role holding the table's writes could make, outside the setter (review pass 3): an INSERT standing
    // a repository with nothing mapped, refused whether one stands or none, and an ending UPDATE, each 42501, nothing
    // changed. The one-standing index, which the guard now stands before, read with the guard off.
    await setRepo(null, OP);
    const rawSet = await failure(`INSERT INTO subject_repo_settings (repo, set_by, set_by_agent_id, set_at) VALUES ('o/s', 'x', $1::uuid, now())`, [OP.agent_id]);
    await setRepo("o/r", OP);
    const rawEnd = await failure(`UPDATE subject_repo_settings SET ended_at = now(), ended_by = 'x', ended_by_agent_id = $1::uuid WHERE ended_at IS NULL`, [OP.agent_id]);
    let twoStanding = "taken";
    try {
      await db.exec(`ALTER TABLE subject_repo_settings DISABLE TRIGGER subject_repo_settings_history;
                     INSERT INTO subject_repo_settings (repo, set_by, set_by_agent_id, set_at) VALUES ('o/s', 'x', '${OP.agent_id}', now())`);
    } catch (e) {
      twoStanding = `${String((e as { code?: string }).code ?? "?")} ${String((e as Error).message).split("\n")[0]}`;
    } finally {
      await db.exec(`ALTER TABLE subject_repo_settings ENABLE TRIGGER subject_repo_settings_history`);
    }
    assert(/^42501 subject_repo_settings is written by set_subject_repo alone/.test(rawSet) && /^42501 subject_repo_settings is written by set_subject_repo alone/.test(rawEnd)
           && /^42501 subject_repo_settings is written by set_subject_repo alone/.test(hist[4]) && /^23505 .*subject_repo_settings_one_standing/.test(twoStanding) && (await repoNow()) === "o/r",
      `a raw INSERT or an ending UPDATE outside set_subject_repo is refused, nothing changed; a second standing row meets the index with the guard off (${rawSet.slice(0, 70)} | ${rawEnd.slice(0, 50)} | ${twoStanding.slice(0, 60)})`);
    assert(/^23001 subject_repo_settings is history: a row changes only to end, once/.test(hist[0]) && /^23001 subject_repo_settings is history: DELETE refused/.test(hist[1])
           && /^23001 subject_repo_settings is history: TRUNCATE refused/.test(hist[2]) && /^22023 a repository is lowercase/.test(hist[3]) && /^42501 subject_repo_settings is written by set_subject_repo alone/.test(hist[4])
           && /^42501 subject_repo_settings: set_by_agent_id /.test(hist[5]) && /^42501 subject_repo_settings: ended_by_agent_id /.test(hist[6]),
      `history: an UPDATE refused, a DELETE and a TRUNCATE refused, a raw row with capitals, a raw second row outside the setter, an agent's maker and an agent's end refused (${hist.map((h) => h.slice(0, 36)).join(" | ")})`);

    // A stored value the refusal names (the trigger off): the reader raises 22000 naming the setting, the setting says it without raising; a clear mends it.
    await db.exec(`ALTER TABLE subject_repo_settings DISABLE TRIGGER subject_repo_settings_history; UPDATE subject_repo_settings SET repo = 'Bad' WHERE ended_at IS NULL; ALTER TABLE subject_repo_settings ENABLE TRIGGER subject_repo_settings_history`);
    const raised = await failure(`SELECT ob1_subject_repo()`);
    // A write with nothing to scope reads no setting (review pass 2); one with a bare key raises with the reader.
    const t12 = await thought("t12");
    const ticketWrite = await subjects(t12, ["ticket:SMD-91372"]);
    const bareWrite = await failure(`SELECT record_thought_subjects($1::uuid, '{pr:5}'::text[], 'model', $2, NULL::uuid, $3, NULL::jsonb)`, [t12, K, await fp(t12)]);
    // …and the setting is read past the door's own answers: a bare key's write at a text read before it moved answers
    // stale, as it would with no setting (review pass 5).
    const staleWrite = (await one<{ r: { action: string; stale?: boolean } }>(`SELECT record_thought_subjects($1::uuid, '{pr:5}'::text[], 'model', $2, NULL::uuid, 'a fingerprint since moved', NULL::jsonb) AS r`, [t12, K])).r;
    assert(staleWrite.action === "none" && staleWrite.stale === true, `a bare key's write at a moved text answers stale, not the setting's 22000 (${JSON.stringify(staleWrite)})`);
    assert(ticketWrite.ok === true && ticketWrite.action === "added" && /^22000 the operator's subject-key repository/.test(bareWrite) && (await keysOf(t12)) === "ticket:SMD-91372",
      `with a stored repository the refusal names, a ticket's write goes on and a bare key's raises 22000 (${ticketWrite.action}; ${bareWrite.slice(0, 60)})`);
    const said = await settingNow();
    const mend = await setRepo(null, OP);
    assert(/^22000 the operator's subject-key repository .* is refused, so no key is scoped: a repository is lowercase/.test(raised) && said.source === "operator" && said.repo === "Bad" && /lowercase/.test(String(said.refused))
           && mend.changed === true && (await repoNow()) === null,
      `a stored repository the refusal names raises 22000 naming it, the setting says it without raising, and a clear mends it (${raised.slice(0, 80)})`);

    // A re-apply is a no-op: the subjects and the reader answer as before, one of each function.
    const census = async () => one<{ s: number; e: number }>(`SELECT
        (SELECT count(*)::int FROM thought_facets f JOIN thoughts t ON t.id = f.thought_id WHERE t.content LIKE '[138]%' AND f.kind = 'subject' AND f.valid_until IS NULL) AS s,
        (SELECT count(*)::int FROM thought_facets WHERE kind = 'relation' AND valid_until IS NULL AND payload->>'key' = 'pr:o/r#12') AS e`);
    const c1 = await census();
    await reapply(file.slice(0, 4));
    const c2 = await census();
    assert(c1.s === c2.s && c1.e === c2.e && (await functionsNamed("subject_key_valid")) === 1 && (await functionsNamed("set_subject_repo")) === 1 && (await repoNow()) === null,
      `a re-apply is a no-op: the subjects and edges stand, one of each function, no repository (${JSON.stringify(c1)} → ${JSON.stringify(c2)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    // No repository is left standing for a later suite on this database: a clear by the operator, as the table takes no DELETE.
    await db.query(`SELECT set_subject_repo(NULL, $1::jsonb)`, [JSON.stringify({ name: "[138] op", agent_id: (await q<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = '[138] op'`))[0]?.id ?? null })]).catch(() => undefined);
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[138]%'`);
    // 153 re-applied put its setter and door back; the shipped ones are 155's, which scope a bare pr: key by its link
    // ([140]). In the finally, so a failure above leaves [140] 155's own (review pass 2).
    await restoreShipped("set_subject_repo", "record_thought_subjects");
  }
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM subject_repo_settings WHERE ended_at IS NULL`)).c === 0, "the section leaves no repository standing");
}

console.log("\n[139] Migration 154: a settled part that is no longer a judgement of its texts — settle_stale_part removes an undecided part the pass does not record again, a stale one or a pending one at fingerprints that are no longer its texts', and its lineage row with it; it answers NOT_FOUND, DECIDED for a reviewer's decision whatever fingerprints are given, EDITED_SINCE where a fingerprint given is not its text's as it stands and NOT_STALE for a pending part at these texts, removing nothing; refused without an id or a fingerprint and above READ COMMITTED, before a lock is taken, echoing nothing; the lock, then the row, then the texts, no thought's row locked; the pair's other parts and both thoughts untouched; the worker group's role removes and the server group's is refused; thought_validity is 149's verbatim but for the part's lines, a part's lineage row read by its part: current while pending at its texts, stale once a text moves, requested once the part is stale, not read once a reviewer decided, orphaned with no part, and for a role that may not read settled_parts part in unread and freshness unknown where such a row names the thought; 149 re-applied alone reads a decided part's row stale and this file restores the arm; this file's comment on the read is 149's whole with one sentence after (the read's last definer since is the partly settled file, [150]), and 151's on the parts' table, its status column and rebuild_derived name the removal, each whole and once; a re-apply a no-op (SMD-4446)");
{
  const count = async (sql: string, params: unknown[] = []) => (await one<{ c: number }>(sql, params)).c;
  // A refusal whole: its code, its message to its end, and its DETAIL and HINT where it carries one (review pass 5:
  // the message's first line alone was kept, and the code of one refusal not at all, so an argument echoed on a second
  // line, in a DETAIL or in a HINT passed both refusal rows, and so did the refusal raised under another code).
  const wholeRefusal = (e: unknown) => { const x = e as { code?: string; message?: string; detail?: string; hint?: string }; return `${String(x.code ?? "?")}: ${String(x.message ?? "")}${x.detail ? ` DETAIL ${x.detail}` : ""}${x.hint ? ` HINT ${x.hint}` : ""}`; };
  const refused = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return wholeRefusal(e); } };
  const file = files.find((f) => f.endsWith("_stale_parts.sql")) ?? "no _stale_parts.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const src = readFileSync(join(MIGRATIONS, file), "utf8");
  const validityFile = files.find((f) => /^\d{3}_thought_validity\.sql$/.test(f)) ?? "no NNN_thought_validity.sql";
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  // [134] ends on 149 applied again and the shipped file restored; the store's functions are restored by name too, for
  // whatever an earlier section re-applied.
  await restoreShipped("settle_stale_part", "thought_validity", "record_settled_part", "review_settled_part", "rebuild_derived", "ob1_record_derivation", "update_thought");

  try {
    // The shape: one function of each name, each comment naming this file, and the sentinels. The shipped validity
    // read is the partly settled file's, which carries this file's body whole with its mark ([150] holds that nothing
    // else moved), so the read's rows below run on the shipped body, and the rows on this file's own text and comment
    // apply it first.
    const SETTLE = "settle_stale_part(uuid, text, text)", VALIDITY = "thought_validity(uuid[])";
    assert((await functionsNamed("settle_stale_part")) === 1, `one settle_stale_part (its last definer ${lastDefinerOf("settle_stale_part")})`);
    assert((await functionsNamed("thought_validity")) === 1 && definedIn(file).join() === "settle_stale_part,thought_validity",
      `one thought_validity, which this file defines (its last definer ${lastDefinerOf("thought_validity")}; this file defines ${definedIn(file).join()})`);
    const settleComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SETTLE])).c ?? "", validityComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [VALIDITY])).c ?? "";
    const meta = await one<{ d: boolean; v: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v FROM pg_proc p WHERE p.oid = $1::regprocedure`, [VALIDITY]);
    assert(new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(settleComment) && /Migration 149 \/ SMD-3887\./.test(validityComment) && new RegExp(`Since migration ${NUM} \\(SMD-4446\\) a settled part's lineage row`).test(validityComment)
        && meta.d === false && meta.v === "s"
        && /ob1:a-settle-is-of-the-texts-as-they-stand/.test(src) && /ob1:a-settle-leaves-a-judgement-of-these-texts/.test(src) && /ob1:a-part-row-reads-its-part/.test(src),
      `the settle's comment names ${NUM}; the validity read's keeps 149's and says what ${NUM} adds, STABLE and SECURITY INVOKER still; the three sentinels (${meta.d}/${meta.v})`);
    // The settle's order, from its source, since one connection cannot show which lock came first: the level check,
    // then the supersession advisory lock, then the row, then the two texts, and the delete last. (Review pass 5: the
    // check's place was read by no row. What one session holds inside the call, a real Postgres shows: [20cq].)
    const settleSrc = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SETTLE])).s);
    const at = (needle: string) => settleSrc.indexOf(needle);
    assert(at("IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN") > 0 && at("IF current_setting('transaction_isolation')") < at("PERFORM pg_advisory_xact_lock(")
        && at("PERFORM pg_advisory_xact_lock(hashtext('ob1:supersession-review'));") > 0 && at("SELECT * INTO r FROM settled_parts WHERE id = p_id FOR UPDATE;") > at("PERFORM pg_advisory_xact_lock(")
        && at("SELECT content_fingerprint_of(content) INTO v_old FROM thoughts WHERE id = r.older_id;") > at("FOR UPDATE;") && at("SELECT content_fingerprint_of(content) INTO v_new FROM thoughts WHERE id = r.newer_id;") > at("INTO v_old")
        && at("DELETE FROM settled_parts WHERE id = p_id;") > at("INTO v_new") && settleSrc.split("pg_advisory_xact_lock").length === 2 && !/FOR (UPDATE|SHARE|KEY SHARE|NO KEY UPDATE)[^;]*thoughts|FROM thoughts[^;]*FOR /.test(settleSrc),
      "the settle checks the isolation level before it takes a lock, then takes the supersession advisory lock, then the part's row, then reads each text as it stands, and deletes last; it locks no thought's row");
    // Nothing else of thought_validity moves: this file's is 149's verbatim but for the part's lines.
    const validityIn = (f: string) => { const x = readFileSync(join(MIGRATIONS, f), "utf8"); const i = x.indexOf("CREATE OR REPLACE FUNCTION thought_validity("); return i < 0 ? `no thought_validity in ${f}` : x.slice(i, x.indexOf("\n$$;\n", i)); };
    // The part's lines are eight pieces, each taken out by its own text. A piece that is not found counts against the
    // row (review pass 5: a replace that finds nothing changes nothing, so a file that had lost the reset of
    // v_part_unread for each thought of a call still compared equal to 149's, and no row failed).
    const PIECES: [string | RegExp, string][] = [
      [new RegExp(`  -- A settled part's own row \\(151\\)\\. A part's lineage row is read by the part's\\n  -- status \\(${NUM}\\), behind an IF of its own, as the rule above asks\\.\\n  r_part      boolean := has_table_privilege\\('settled_parts', 'SELECT'\\);\\n`), ""],
      ["  v_part_status text;\n  v_part_unread boolean;\n", ""],
      ["'forgotten'    END,\n    CASE WHEN NOT r_part      THEN 'part'         END], NULL);", "'forgotten'    END], NULL);"],
      ["      v_part_unread := false;\n", ""],
      [/        -- ob1:a-part-row-reads-its-part[\s\S]*?        END IF;\n(?=        v_standing := CASE v_d\.artifact_kind\n)/, ""],
      [/          WHEN 'part'     THEN CASE WHEN v_part_status IS NULL THEN 'orphaned'\n[^\n]*\n/, ""],
      ["(v_d.artifact_kind = 'proposal' AND v_d.proposal_status = 'stale')\n               OR (v_d.artifact_kind = 'part' AND v_part_status = 'stale') THEN 'requested'", "(v_d.artifact_kind = 'proposal' AND v_d.proposal_status = 'stale') THEN 'requested'"],
      ["      -- A part's row left unread may stand at a moved text: the axis is not known.\n      IF v_part_unread THEN\n        v_fstate := 'unknown';\n      END IF;\n", ""],
    ];
    let as149 = validityIn(file), piecesFound = 0;
    for (const [piece, without] of PIECES) {
      const next = as149.replace(piece, without);
      if (next !== as149) piecesFound++;
      as149 = next;
    }
    assert(as149 === validityIn(validityFile) && piecesFound === PIECES.length && as149.length < validityIn(file).length,
      `this file's thought_validity is ${validityFile.slice(0, 3)}'s verbatim but for the part's lines, each of their ${PIECES.length} pieces there (${piecesFound} found; ${as149.length} vs ${validityIn(validityFile).length} chars)`);

    // Two pairs: one for the settle, one for the read.
    const JUDGE = "consolidate:stub+writer@p4d6";
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer", prompt_version: 6 });
    type T = { id: string; fingerprint: string };
    const cap = async (content: string, at: number) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, embedding_model: EMBEDDING_MODEL }), unit(at)])).r;
    const edit = async (id: string, content: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [id, content])).r;
    const fpOf = async (id: string) => (await one<{ f: string }>(`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = $1::uuid`, [id])).f;
    type Rec = { ok: boolean; action?: string; id?: string; status?: string; replaced?: string | null; error?: string };
    // A part recorded at the texts as they stand: its id, or a throw naming what the write answered.
    const made = async (o: string, n: string, holder: string, statement: string, shown: string, word = "implements") => {
      const r = (await one<{ r: Rec }>(`SELECT record_settled_part($1::uuid, $2::uuid, $3, $4, $5, $6, 'made up for [139]', $7, $8, $9, $10::jsonb) AS r`,
        [o, n, holder, statement, shown, word, JUDGE, await fpOf(o), await fpOf(n), RECIPE])).r;
      if (r.action !== "recorded" || !r.id) throw new Error(`not recorded: ${JSON.stringify(r)}`);
      return r.id;
    };
    type Settle = { ok: boolean; action?: string; error?: string; id?: string; status?: string; was?: string; older_edited?: boolean; newer_edited?: boolean };
    const SETTLE_SQL = `SELECT settle_stale_part($1::uuid, $2, $3) AS r`;
    const settle = async (id: string, ofp: string, nfp: string) => (await one<{ r: Settle }>(SETTLE_SQL, [id, ofp, nfp])).r;
    const statusOf = async (id: string) => (await one<{ s: string }>(`SELECT status AS s FROM settled_parts WHERE id = $1::uuid`, [id]))?.s ?? "gone";
    const lineageOf = async (id: string) => count(`SELECT count(*)::int AS c FROM derivations WHERE artifact_kind = 'part' AND artifact_id = $1::uuid`, [id]);
    const review = async (id: string, decision: string) => (await one<{ r: { ok: boolean; status?: string } }>(`SELECT review_settled_part($1::uuid, $2, 'decided in [139]', '{"name": "[139] a reviewer"}'::jsonb) AS r`, [id, decision])).r;
    const rebuild = async (id: string) => (await one<{ r: { ok: boolean; stale_parts?: number } }>(`SELECT rebuild_derived($1::uuid, 'test: moved', false, NULL::text[], $2::boolean, false) AS r`, [id, false])).r;
    // What a settle must not move: each thought's pointer, its updated_at and its audit rows.
    const untouched = async (ids: string[]) => JSON.stringify(await q(`SELECT t.id::text AS id, t.supersedes::text AS s, t.updated_at::text AS u,
        (SELECT count(*)::int FROM thought_audit a WHERE a.thought_id = t.id) AS n FROM thoughts t WHERE t.id = ANY($1::uuid[]) ORDER BY t.id`, [ids]));

    const O = await cap("[139] the plan: ship the exporter by Friday; the count stands at 40; the review is open", 80);
    const N = await cap("[139] the exporter shipped on Thursday; the count is 52 now; the review closed", 81);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '3 days' WHERE id = $1::uuid`, [O.id]);
    const p1 = await made(O.id, N.id, "older", "ship the exporter by Friday", "the exporter shipped on Thursday");
    const p2 = await made(O.id, N.id, "older", "the count stands at 40", "the count is 52 now", "updates");

    // Refused with a RAISE, echoing nothing: no id, no fingerprint, an empty one; and above READ COMMITTED, before a
    // lock is taken or a row read, so for an id that is no part as for a part (review pass 5: asked for a pending part
    // alone, the check moved below the lock, the row's read and the NOT_FOUND and DECIDED answers passed).
    const NEED = "22023: settle_stale_part: the part's id and the fingerprint of each text as the caller read it are required";
    const noId = await refused(SETTLE_SQL, [null, O.fingerprint, N.fingerprint]), noOlder = await refused(SETTLE_SQL, [p1, null, N.fingerprint]);
    const emptyOlder = await refused(SETTLE_SQL, [p1, "", N.fingerprint]), noNewer = await refused(SETTLE_SQL, [p1, O.fingerprint, null]), emptyNewer = await refused(SETTLE_SQL, [p1, O.fingerprint, ""]);
    assert([noId, noOlder, emptyOlder, noNewer, emptyNewer].every((r) => r === NEED) && (await statusOf(p1)) === "pending",
      `a call without the id, or without either fingerprint, or with an empty one, is refused whole, saying what is required and none of what was given (${noId.slice(0, 60)})`);
    const underIso = async (iso: string, sqlText: string) => {
      let out = "ok";
      try { await db.transaction(async (tx) => { await tx.exec(`SET TRANSACTION ISOLATION LEVEL ${iso}`); await tx.exec(sqlText); }); }
      catch (e) { out = wholeRefusal(e); }
      return out;
    };
    const settleP1 = `SELECT settle_stale_part('${p1}'::uuid, 'a fingerprint', 'another')`;
    const rr = await underIso("REPEATABLE READ", settleP1), ser = await underIso("SERIALIZABLE", settleP1), ru = await underIso("READ UNCOMMITTED", settleP1);
    const rrNoPart = await underIso("REPEATABLE READ", `SELECT settle_stale_part('00000000-0000-4000-8000-000000000138'::uuid, 'a fingerprint', 'another')`);
    const ABOVE = (level: string) => `0A000: settle_stale_part must run under READ COMMITTED; this transaction is ${level} HINT Under REPEATABLE READ or SERIALIZABLE its read of the two texts would predate its lock. BEGIN ISOLATION LEVEL READ COMMITTED; then call it.`;
    assert(rr === ABOVE("REPEATABLE READ") && rrNoPart === rr && ser === ABOVE("SERIALIZABLE")
        && ru === "ok" && (await statusOf(p1)) === "pending",
      `the settle is refused above READ COMMITTED with its code, naming the level and none of its arguments, for a part and for an id that is no part; under READ UNCOMMITTED, which Postgres runs as READ COMMITTED, it runs (${rr.slice(0, 86)}; ${ru})`);

    // A part that is a judgement of the texts as they stand is not the settle's: NOT_STALE, the row kept. An id that
    // is no part: NOT_FOUND.
    const atTexts = await settle(p1, O.fingerprint, N.fingerprint);
    // NOT_STALE is for a caller that gives these very texts: one that read another is told so first (review pass 5:
    // asked at the texts as they stand alone, NOT_STALE answered before the texts were compared passed).
    const atTextsOtherGiven = await settle(p1, "not the older text's", N.fingerprint);
    const noSuch = await settle("00000000-0000-4000-8000-000000000138", O.fingerprint, N.fingerprint);
    assert(atTexts.ok === false && atTexts.error === "NOT_STALE" && atTexts.status === "pending" && atTexts.id === p1 && (await statusOf(p1)) === "pending" && (await lineageOf(p1)) === 1
        && atTextsOtherGiven.error === "EDITED_SINCE" && atTextsOtherGiven.older_edited === true && atTextsOtherGiven.newer_edited === false
        && noSuch.ok === false && noSuch.error === "NOT_FOUND",
      `a pending part at the texts as they stand is kept, NOT_STALE for a caller that gives those texts and EDITED_SINCE for one that gives another, and an id that is no part answers NOT_FOUND (${atTexts.error}, ${atTextsOtherGiven.error}, ${noSuch.error})`);

    // The older text moves: both parts are pending at fingerprints that are no longer its texts'. A settle that says
    // the texts as the judge read them BEFORE the edit is refused, EDITED_SINCE naming the side: its judgement is of
    // other texts. One that says the texts as they stand removes the part and its lineage row, and nothing else.
    await edit(O.id, "[139] the plan: the exporter is out; the count stands at 40; the review is open");
    const oNow = await fpOf(O.id);
    const byOldRead = await settle(p1, O.fingerprint, N.fingerprint);
    const byWrongNewer = await settle(p1, oNow, "not the newer text's");
    const before = await untouched([O.id, N.id]);
    const removed = await settle(p1, oNow, N.fingerprint);
    const again = await settle(p1, oNow, N.fingerprint);
    assert(oNow !== O.fingerprint && byOldRead.ok === false && byOldRead.error === "EDITED_SINCE" && byOldRead.older_edited === true && byOldRead.newer_edited === false
        && byWrongNewer.error === "EDITED_SINCE" && byWrongNewer.older_edited === false && byWrongNewer.newer_edited === true,
      `a settle that gives a fingerprint that is not its text's as it stands is refused, EDITED_SINCE naming the side, and removes nothing (${byOldRead.error} ${byOldRead.older_edited}/${byOldRead.newer_edited}; ${byWrongNewer.error} ${byWrongNewer.older_edited}/${byWrongNewer.newer_edited})`);
    assert(removed.ok === true && removed.action === "removed" && removed.id === p1 && removed.was === "pending" && (await statusOf(p1)) === "gone" && (await lineageOf(p1)) === 0
        && again.ok === false && again.error === "NOT_FOUND" && (await statusOf(p2)) === "pending" && (await lineageOf(p2)) === 1 && (await untouched([O.id, N.id])) === before,
      `a pending part at fingerprints that are no longer its texts' is removed, its lineage row with it; the pair's other part and both thoughts are untouched, and a second call finds none (${removed.action}, was ${removed.was}; ${again.error}; the other part ${await statusOf(p2)})`);

    // A stale part goes whatever its fingerprints: a rebuild set it stale, the text then went back to the one judged,
    // and the judgement asked for did not name it.
    const staled = await rebuild(O.id);
    const staleNow = await statusOf(p2);
    await edit(O.id, "[139] the plan: ship the exporter by Friday; the count stands at 40; the review is open");
    const backAtJudged = (await fpOf(O.id)) === O.fingerprint;
    // "Whatever its fingerprints" is of the row's own: the caller's are compared with the texts for a stale part as for
    // a pending one (review pass 5: every settle of a stale part gave the texts as they stand, so a file that compared
    // them for a pending part alone, and removed a stale one on the word of a caller that read other texts, passed).
    const staleOtherTexts = await settle(p2, "not the older text's", N.fingerprint);
    const staleKept = await statusOf(p2);
    const removedStale = await settle(p2, O.fingerprint, N.fingerprint);
    assert(staled.ok === true && staleNow === "stale" && backAtJudged && staleOtherTexts.error === "EDITED_SINCE" && staleOtherTexts.older_edited === true && staleKept === "stale"
        && removedStale.ok === true && removedStale.action === "removed" && removedStale.was === "stale"
        && (await statusOf(p2)) === "gone" && (await lineageOf(p2)) === 0,
      `a stale part is removed even where its fingerprints are its texts' again: a re-run was asked for it, and did not name it; a caller that gives another text than stands is refused first, EDITED_SINCE, the part kept (${staleNow}; back at the judged text: ${backAtJudged}; by another text ${staleOtherTexts.error}, ${staleKept}; ${removedStale.action}, was ${removedStale.was})`);

    // A reviewer's decision stands whatever its texts have done since: DECIDED with the status, the row kept.
    const pa = await made(O.id, N.id, "older", "the review is open", "the review closed", "resolves");
    const pr = await made(O.id, N.id, "newer", "the count is 52 now", "the count stands at 40", "revises");
    const pn = await made(O.id, N.id, "older", "the count stands at 40", "the count is 52 now", "updates");
    const accepted = await review(pa, "accept"), rejected = await review(pr, "reject");
    await edit(N.id, "[139] the exporter shipped on Thursday; the count is 53 now; the review was closed on Monday");
    const nNow = await fpOf(N.id);
    const onAccepted = await settle(pa, O.fingerprint, nNow), onRejected = await settle(pr, O.fingerprint, nNow);
    // …and whatever fingerprints the caller gives: the decision is answered before the texts are read (review pass 5:
    // asked at the texts as they stand alone, DECIDED moved below EDITED_SINCE passed).
    const onAcceptedOtherTexts = await settle(pa, "not the older text's", nNow);
    // The undecided part beside them, its newer text alone moved, goes: either side's move makes it another texts' judgement.
    const onNewerMoved = await settle(pn, O.fingerprint, nNow);
    assert(accepted.status === "accepted" && rejected.status === "rejected" && onAccepted.ok === false && onAccepted.error === "DECIDED" && onAccepted.status === "accepted"
        && onAcceptedOtherTexts.error === "DECIDED" && onAcceptedOtherTexts.status === "accepted"
        && onRejected.error === "DECIDED" && onRejected.status === "rejected" && (await statusOf(pa)) === "accepted" && (await statusOf(pr)) === "rejected" && (await lineageOf(pa)) === 1
        && onNewerMoved.action === "removed" && onNewerMoved.was === "pending" && (await statusOf(pn)) === "gone",
      `a part a reviewer decided is kept at a moved text, DECIDED with its status whatever fingerprints the caller gives, and the undecided one beside it, its newer text alone moved, is removed (${onAccepted.error} ${onAccepted.status}; by other fingerprints ${onAcceptedOtherTexts.error}; ${onRejected.error} ${onRejected.status}; ${onNewerMoved.action ?? onNewerMoved.error})`);

    // The grant groups: the settle deletes a row, which the worker group holds and the server group does not.
    await db.exec(`CREATE ROLE ob1_t139_worker NOLOGIN; CREATE ROLE ob1_t139_server NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_t139_worker, ob1_t139_server`);
    const granted = new Set((await q<{ name: string; present: boolean }>(grantPresenceSql(grantedObjects(["capture", "worker", "server"])))).filter((r) => r.present).map((r) => r.name));
    for (const stmt of grantStatements("ob1_t139_worker", { groups: ["capture", "worker"], present: granted })) await db.exec(stmt);
    for (const stmt of grantStatements("ob1_t139_server", { groups: ["capture", "server"], present: granted })) await db.exec(stmt);
    const asRole = async <R>(role: string, sqlText: string, params: unknown[]): Promise<{ r?: R; refused: string }> => {
      try { return { r: await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ${role}`); return (await tx.query<{ r: R }>(sqlText, params)).rows[0].r; }), refused: "" }; }
      catch (e) { return { refused: `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}` }; }
    };
    const pg = await made(O.id, N.id, "older", "the count stands at 40", "the count is 53 now", "updates");
    await db.query(`UPDATE settled_parts SET status = 'stale' WHERE id = $1::uuid`, [pg]);
    const byServer = await asRole<Settle>("ob1_t139_server", SETTLE_SQL, [pg, O.fingerprint, nNow]);
    const keptForServer = await statusOf(pg);
    const byWorker = await asRole<Settle>("ob1_t139_worker", SETTLE_SQL, [pg, O.fingerprint, nNow]);
    assert(/^42501: permission denied for table settled_parts/.test(byServer.refused) && keptForServer === "stale" && byWorker.r?.action === "removed" && (await statusOf(pg)) === "gone",
      `a role given capture and server is refused the settle by the table, the part kept; one given capture and worker removes it (${byServer.refused.slice(0, 60) || "REMOVED"}; ${byWorker.refused || byWorker.r?.action})`);

    // ── The validity read's arm: a part's lineage row is read by its part ──────────────────────────────────────────
    type V = { id: string; found: boolean; freshness: { state: string; kinds: { kind: string; state: string }[]; records: { kind: string; artifact: string; state: string; moved?: string[] }[] }; unread: string[] };
    const READ_SQL = `SELECT thought_validity($1::uuid[]) AS r`;
    const v = async (id: string) => (await one<{ r: { thoughts: V[] } }>(READ_SQL, [[id]])).r.thoughts[0];
    const partKind = (t: V) => t.freshness.kinds.find((k) => k.kind === "part")?.state ?? "absent";
    const both = async (a: string, b: string) => { const [x, y] = [await v(a), await v(b)]; return `${partKind(x)}/${partKind(y)}`; };
    const VO = await cap("[139] the rota: Ana covers Monday; the pager is with Ben", 84);
    const VN = await cap("[139] the rota changed: Cy covers Monday; the pager went to Dee", 85);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '2 days' WHERE id = $1::uuid`, [VO.id]);
    const pv = await made(VO.id, VN.id, "older", "Ana covers Monday", "Cy covers Monday", "revises");
    const pending = await both(VO.id, VN.id);
    // A text moves and no rebuild has run: the row reads stale for both thoughts it names, the moved one named.
    await edit(VO.id, "[139] the rota: Ana covers Tuesday; the pager is with Ben");
    const movedO = await v(VO.id), movedN = await v(VN.id);
    const movedIds = (t: V) => (t.freshness.records.find((r) => r.kind === "part" && r.artifact === pv)?.moved ?? []).join();
    // The rebuild sets the part stale and queues its thought: the re-run is asked, and the row reads requested.
    await rebuild(VO.id);
    const asked = await both(VO.id, VN.id);
    // The settle removes it: no row of the kind is left to read.
    const voNow = await fpOf(VO.id);
    const gonePart = await settle(pv, voNow, VN.fingerprint);
    const afterSettle = await both(VO.id, VN.id);
    assert(pending === "current/current" && partKind(movedO) === "stale" && partKind(movedN) === "stale" && movedIds(movedO) === VO.id && movedIds(movedN) === VO.id
        && (await statusOf(pv)) === "gone" && asked === "requested/requested" && gonePart.action === "removed" && afterSettle === "absent/absent",
      `a pending part's row reads current for both its thoughts, stale once a text moves with the moved thought named, requested once the part is stale, and is gone with the part the settle removes (${pending}; ${partKind(movedO)}/${partKind(movedN)} moved ${movedIds(movedO) === VO.id}; ${asked}; ${afterSettle})`);

    // A reviewer's decision is history: its row is not read, so a text that moves afterwards leaves neither thought
    // stale on its account. (149's read had no arm: it read the row as standing whatever the status; below.)
    const va = await made(VO.id, VN.id, "older", "the pager is with Ben", "the pager went to Dee", "updates");
    const vr = await made(VO.id, VN.id, "newer", "Cy covers Monday", "Ana covers Tuesday", "revises");
    await review(va, "accept"); await review(vr, "reject");
    const decidedAtTexts = await both(VO.id, VN.id);
    await edit(VN.id, "[139] the rota changed: Cy covers Monday and Friday; the pager went to Dee");
    const decidedMoved = await both(VO.id, VN.id);
    // Not read, and not listed: the kinds leave an orphan out too, so the kind alone cannot tell history from an
    // orphan's listing (review pass 5: a decided part's row listed as orphaned passed every row).
    const decidedListed = [await v(VO.id), await v(VN.id)].map((t) => t.freshness.records.filter((r) => r.kind === "part").length).join("/");
    assert(decidedAtTexts === "absent/absent" && decidedMoved === "absent/absent" && decidedListed === "0/0" && (await statusOf(va)) === "accepted" && (await statusOf(vr)) === "rejected",
      `a part a reviewer accepted or rejected is history: its row is not read and not listed, at its texts or once one moves (${decidedAtTexts}; ${decidedMoved}; records listed ${decidedListed})`);

    // An orphan: a lineage row of the kind whose part is not there is listed as orphaned and not read.
    const ORPHAN = "00000000-0000-4000-8000-0000000138aa";
    await db.query(`SELECT ob1_record_derivation('part', $1::uuid, $2::uuid[], $3::text[], $4, $5::jsonb)`, [ORPHAN, [VO.id, VN.id], [await fpOf(VO.id), await fpOf(VN.id)], JUDGE, RECIPE]);
    const withOrphan = await v(VO.id);
    const orphanState = withOrphan.freshness.records.find((r) => r.kind === "part" && r.artifact === ORPHAN)?.state ?? "absent";
    await db.query(`DELETE FROM derivations WHERE artifact_kind = 'part' AND artifact_id = $1::uuid`, [ORPHAN]);
    assert(orphanState === "orphaned" && partKind(withOrphan) === "absent", `a part's lineage row with no part is listed as orphaned, and no kind is read from it (${orphanState}; kind ${partKind(withOrphan)})`);

    // A role that may not read settled_parts: part in unread; freshness unknown for a thought a part's row names, and
    // as the owner reads it for one no such row names; under a custom plan and under a generic one, where a guard
    // inside one statement would still be privilege-checked. One call for a named thought and then an unnamed one
    // reads each as a call of its own does: what was left unread is the thought's, not the call's (review pass 5: the
    // row set the generic plan three times and a custom one never, and every read was of one id, so a read that
    // never reset v_part_unread passed). Granted the table, it reads the part.
    const pu = await made(VO.id, VN.id, "older", "Ana covers Tuesday", "Cy covers Monday and Friday", "revises");
    const X = await cap("[139] a third thought, of neither pair", 88);
    const ownerX = (await v(X.id)).freshness.state;
    await db.exec(`DROP ROLE IF EXISTS ob1_t139_reader; CREATE ROLE ob1_t139_reader NOLOGIN;
      GRANT SELECT ON thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten TO ob1_t139_reader`);
    const asReader = async (id: string, plan: string): Promise<V | { error: string }> => {
      try { return await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ob1_t139_reader; SET LOCAL plan_cache_mode = ${plan}`); return (await tx.query<{ r: { thoughts: V[] } }>(READ_SQL, [[id]])).rows[0].r.thoughts[0]; }); }
      catch (e) { return { error: `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}` }; }
    };
    const said = (t: V | { error: string }) => ("error" in t ? t.error : `${t.unread.join()}|${t.freshness.state}|${partKind(t)}|${t.freshness.records.filter((r) => r.kind === "part").length}`);
    const unreadNamed = [said(await asReader(VO.id, "force_custom_plan")), said(await asReader(VO.id, "force_generic_plan")), said(await asReader(VN.id, "force_generic_plan"))];
    const unreadOther = said(await asReader(X.id, "force_generic_plan"));
    const together = await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ob1_t139_reader`); return (await tx.query<{ r: { thoughts: V[] } }>(READ_SQL, [[VO.id, X.id]])).rows[0].r.thoughts.map((t) => t.freshness.state).join(); });
    await db.exec(`GRANT SELECT ON settled_parts TO ob1_t139_reader`);
    const readNow = await asReader(VO.id, "force_generic_plan");
    assert(unreadNamed.every((s) => s === "part|unknown|absent|0") && unreadOther === `part|${ownerX}|absent|0` && ownerX !== "unknown" && together === `unknown,${ownerX}`
        && !("error" in readNow) && readNow.unread.join() === "" && partKind(readNow) === "current" && readNow.freshness.state !== "unknown",
      `a role that may not read settled_parts: part in unread, freshness unknown and no record of the part for a thought a part's row names, under either plan; a thought no such row names reads as the owner reads it, alone and in one call after a named one; granted the table, the part is read (${unreadNamed.join(" ; ")} ; ${unreadOther} ; together ${together} ; ${said(readNow)})`);
    await review(pu, "reject");

    // 149 applied again alone puts back the read with no arm: the accepted part's row, its newer text moved, reads
    // stale for good, and no role has part in unread. This file applied over it puts the arm back, and the shipped
    // file, which carries this one's body, keeps it. 149's own comment is read while it stands, and this file's
    // while it does: this file's is 149's whole with one sentence after (review pass 5: two fragments of it were
    // read, so a word of 149's part or the end of the added sentence could change and no row fail).
    await reapply(validityFile.slice(0, 4));
    const own149 = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [VALIDITY])).c ?? "";
    const ADDED = ` Since migration ${NUM} (SMD-4446) a settled part's lineage row (151) is read by its part's status: pending or stale it stands, stale it reads requested, a reviewer's decision is history and not read, and with no part it is listed as orphaned; a role that may not read settled_parts has part in unread, and freshness unknown for a thought such a row names.`;
    const without = await both(VO.id, VN.id);
    await reapply(file.slice(0, 4));
    const ownComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [VALIDITY])).c ?? "";
    const withOwn = await both(VO.id, VN.id);
    const restored = await restoreShipped("thought_validity");
    const withArm = await both(VO.id, VN.id);
    assert(without === "stale/stale" && withOwn === "absent/absent" && withArm === "absent/absent"
        && own149.length > 2000 && !own149.includes("settled part") && ownComment === own149 + ADDED,
      `${validityFile.slice(0, 3)} applied again alone reads a decided part's row stale once its text moved; this file over it puts the arm back, and the shipped file keeps it; this file's comment on the read is ${validityFile.slice(0, 3)}'s whole with one sentence after (${without}; ${withOwn}; ${withArm}; restored ${restored}; ${own149.length} characters and ${ownComment.length - own149.length} more, whole: ${ownComment === own149 + ADDED})`);

    // A re-apply is a no-op: one function of each name, the parts as they were, the read and the settle as before.
    // (It leaves this file's read in place, without the later mark: the section's end restores the shipped one.)
    const partsBefore = JSON.stringify(await q(`SELECT id::text AS id, status FROM settled_parts ORDER BY id`));
    await reapply(file.slice(0, 4));
    assert((await functionsNamed("settle_stale_part")) === 1 && (await functionsNamed("thought_validity")) === 1 && JSON.stringify(await q(`SELECT id::text AS id, status FROM settled_parts ORDER BY id`)) === partsBefore
        && (await both(VO.id, VN.id)) === "absent/absent" && (await settle(pa, O.fingerprint, nNow)).error === "DECIDED",
      `${NUM} applied again is a no-op: one function of each name, every part as it was, the read and the settle answering as before`);

    // Three of 151's catalog comments named no removal (review pass 1): the table's, the status column's and
    // rebuild_derived's, which said of a decided part that nothing settles a part yet. Each names the settle since
    // this file, once. The row reads each comment whole against 151's own (review pass 4: it had read a comment's
    // first clause and its appended sentence alone, so a file that kept both and cut 151's text between them
    // passed): 151 applied again writes its own three back, this file after it appends its sentence to two of
    // them and replaces the clause in the third, and a further apply appends to none a second time.
    type Comments = { t: string | null; s: string | null; r: string | null };
    const comments = async () => (await q(`SELECT obj_description('settled_parts'::regclass, 'pg_class') AS t,
                                                  col_description('settled_parts'::regclass, (SELECT attnum::int FROM pg_attribute WHERE attrelid = 'settled_parts'::regclass AND attname = 'status')) AS s,
                                                  obj_description('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)'::regprocedure, 'pg_proc') AS r`) as Comments[])[0];
    const namesSettle = (c: string | null) => (c ?? "").split("settle_stale_part").length - 1;
    const partsFile = files.find((f) => f.endsWith("_settled_parts.sql")) ?? "no _settled_parts.sql";
    await reapply(partsFile.slice(0, 4));
    const own = await comments();
    await reapply(file.slice(0, 4));
    const cm = await comments();
    await reapply(file.slice(0, 4));
    const cmAgain = await comments();
    // What the store does, and whose it is to do: which of them the pass removes is the pass's rule, and is not said
    // here (review pass 5: three passes found the rule as these two sentences gave it too narrow, and the pass has
    // since kept a part they said it removes; once applied, a sentence stays).
    const TABLE_SENTENCE = ` An undecided part that is no longer a judgement of its texts may be removed by the consolidation pass, its lineage row with it (settle_stale_part, migration ${NUM}).`;
    const STATUS_SENTENCE = ` An undecided row that is no longer a judgement of its texts may be removed by the consolidation pass (settle_stale_part, migration ${NUM}).`;
    const NOTHING_YET = "nothing settles a part yet";
    const REMOVES = `the pass removes a part it settles and rejects none (settle_stale_part, migration ${NUM}), so a rejection is a person's`;
    const ownWhole = own.t !== null && own.s !== null && own.r !== null && own.t.length > 200 && own.s.length > 200 && own.r.length > 200;
    assert(ownWhole && namesSettle(own.t) + namesSettle(own.s) + namesSettle(own.r) === 0 && (own.r ?? "").split(NOTHING_YET).length === 2,
      `151 applied again writes its own three comments back, none naming the settle and rebuild_derived's saying once that nothing settles a part yet (${(own.t ?? "").length}, ${(own.s ?? "").length} and ${(own.r ?? "").length} characters; the settle named ${namesSettle(own.t) + namesSettle(own.s) + namesSettle(own.r)} time(s))`);
    assert(cm.t === own.t + TABLE_SENTENCE && cm.s === own.s + STATUS_SENTENCE && cm.r === (own.r ?? "").replace(NOTHING_YET, REMOVES)
        && namesSettle(cm.t) === 1 && namesSettle(cm.s) === 1 && namesSettle(cm.r) === 1 && JSON.stringify(cmAgain) === JSON.stringify(cm),
      `151's comments on the parts' table, its status column and rebuild_derived name the settle since ${NUM}, each once: the table's and the column's are 151's whole with one sentence after, rebuild_derived's is 151's whole with the one clause replaced, and a further apply changes none (the table's ${cm.t === own.t + TABLE_SENTENCE}, the column's ${cm.s === own.s + STATUS_SENTENCE}, rebuild_derived's ${cm.r === (own.r ?? "").replace(NOTHING_YET, REMOVES)}; ${namesSettle(cm.t)}, ${namesSettle(cm.s)} and ${namesSettle(cm.r)} time(s); the same after: ${JSON.stringify(cmAgain) === JSON.stringify(cm)})`);
  } catch (e) {
    // A throw is a failed row, not the suite's end: the cleanup below runs, and so does whatever follows this section.
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    // This file applied again, above, leaves its own read in place: the shipped one, with the later mark, is put
    // back for the sections after.
    await restoreShipped("thought_validity");
    await db.exec(`DELETE FROM settled_parts WHERE older_id IN (SELECT id FROM thoughts WHERE content LIKE '[139]%') OR newer_id IN (SELECT id FROM thoughts WHERE content LIKE '[139]%')`);
    await db.exec(`DELETE FROM derivations WHERE artifact_kind = 'part'`);
    await db.exec(`DELETE FROM thought_work_claims WHERE thought_id IN (SELECT id FROM thoughts WHERE content LIKE '[139]%')`);
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[139]%'`);
    await db.exec(`DO $$ DECLARE r text; BEGIN FOR r IN SELECT rolname FROM pg_roles WHERE rolname LIKE 'ob1_t139_%' LOOP EXECUTE format('DROP OWNED BY %I', r); EXECUTE format('DROP ROLE %I', r); END LOOP; END $$`);
  }
  // No part and no part's lineage row is left for a later section's re-apply of an older file to trip on (111's CHECK lacks the kind).
  assert((await count(`SELECT count(*)::int AS c FROM settled_parts`)) === 0 && (await count(`SELECT count(*)::int AS c FROM derivations WHERE artifact_kind = 'part'`)) === 0, "the section leaves no part and no part's lineage row behind");
}

console.log("\n[140] Migration 155: a pr: subject key takes the repository its GitHub link names, once an operator names the brain's — ob1_subject_linked_key reads a github.com/<owner>/<repo>/pull/<n> link of the key's own number, any case, www. or not, leading zeros, and no other host, number or key, one repository alone; with no repository set a link changes nothing; the setter's cap counts the keys moved and their targets; setting a repository maps each bare pr: key to its link's repository, else the setting's, a number two repositories claim to the setting's, each thread split by repository; the door writes a bare key to its link's repository first, a re-pass keeping it; a remap leaves a key its link scopes; a re-apply a no-op (SMD-3887)");
{
  const file = files.find((f) => /^\d{3}_subject_key_links\.sql$/.test(f)) ?? "no NNN_subject_key_links.sql";
  try {
    await db.exec(`SELECT set_agent_kind('[140] op', 'operator')`);
    const OP = { name: "[140] op", agent_id: (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = '[140] op'`)).id };
    const setRepo = async (repo: string | null, remap = false) =>
      (await one<{ r: Record<string, unknown> }>(`SELECT set_subject_repo($1, $2::jsonb, $3) AS r`, [repo, JSON.stringify(OP), remap])).r;

    // The shape: one new function, IMMUTABLE and commented by 155, its sentinel above it in the file; the setter's and
    // the door's comments naming 155.
    const fn = await one<{ v: string; d: boolean; c: string | null }>(`SELECT p.provolatile AS v, p.prosecdef AS d, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = 'ob1_subject_linked_key(text, text)'::regprocedure`);
    const comments = await one<{ s: string | null; r: string | null }>(`SELECT obj_description('set_subject_repo(text, jsonb, boolean)'::regprocedure, 'pg_proc') AS s,
        obj_description('record_thought_subjects(uuid, text[], text, text, uuid, text, jsonb)'::regprocedure, 'pg_proc') AS r`);
    assert(fn.v === "i" && !fn.d && /Migration 155 \/ SMD-3887/.test(fn.c ?? "") && /ob1:subject-key-links[\s\S]*CREATE OR REPLACE FUNCTION ob1_subject_linked_key/.test(readFileSync(join(MIGRATIONS, file), "utf8"))
           && /Migrations 153, 155 \/ SMD-3887/.test(comments.s ?? "") && /Migrations 130, 153, 155 \/ SMD-3306, SMD-3887/.test(comments.r ?? ""),
      `ob1_subject_linked_key IMMUTABLE, no definer, commented by 155 under its sentinel (${fn.v}; the last definers of the setter and the door ${lastDefinerOf("set_subject_repo")}, ${lastDefinerOf("record_thought_subjects")})`);

    // The link's rule, at its edges.
    const cases: [string | null, string, string | null][] = [
      ["see https://github.com/SiggyMD/Client/pull/12 for it", "pr:12", "pr:siggymd/client#12"],
      ["(github.com/o/r/pull/0012)", "pr:12", "pr:o/r#12"],
      ["github.com/o/r/pull/12", "pr:012", "pr:o/r#12"],
      ["www.github.com/o/r/pull/12/files", "pr:12", "pr:o/r#12"],
      ["github.com/o/r/pull/12", "pr:13", null],
      ["github.com/o/r/pull/123", "pr:12", null],
      ["github.com/a/x/pull/12 and github.com/b/y/pull/12", "pr:12", null],
      ["github.com/a/x/pull/12 and https://github.com/A/X/pull/12#issuecomment-1", "pr:12", "pr:a/x#12"],
      ["github.com/a/x/pull/12 and github.com/o/../pull/12", "pr:12", null],
      ["gitlab.com/o/r/pull/12", "pr:12", null],
      ["notgithub.com/o/r/pull/12", "pr:12", null],
      ["https://mirror.example.com/github.com/acme/app/pull/12", "pr:12", null],
      ["see ?url=github.com/acme/app/pull/12", "pr:12", null],
      ["a&b=github.com/acme/app/pull/12", "pr:12", null],
      ["github.com/a/x/pull/12,github.com/b/y/pull/12", "pr:12", null],
      ["`github.com/siggymd/client/pull/12`", "pr:12", "pr:siggymd/client#12"],
      ["**github.com/a/x/pull/12**", "pr:12", "pr:a/x#12"],
      ["[the PR](https://github.com/acme/app/pull/12)", "pr:12", "pr:acme/app#12"],
      ['<a href="//github.com/Acme/App/pull/12">', "pr:12", "pr:acme/app#12"],
      ["//github.com/acme/app/pull/12", "pr:12", "pr:acme/app#12"],
      ["mirror.example.com//github.com/acme/app/pull/12", "pr:12", null],
      ["github.com/o/r/pull/12", "version:v12", null],
      ["github.com/o/../pull/12", "pr:12", null],
      ["github.com/o/r/pull/12", "version:v1.2", null],
      ["github.com/o/r/pull/12", "pr:o/r#12", null],
      [null, "pr:12", null],
    ];
    const got = await Promise.all(cases.map(async ([t, k]) => (await one<{ k: string | null }>(`SELECT ob1_subject_linked_key($1, $2) AS k`, [t, k])).k));
    const off = cases.flatMap(([t, k, want], i) => got[i] === want ? [] : [`${k} in ${JSON.stringify(t)?.slice(0, 40)} → ${got[i]}`]);
    assert(off.length === 0, `ob1_subject_linked_key: a GitHub link of the key's own number, any case, www. or not, leading zeros, one repository alone; no other host, number, key or text (${off.join(" | ") || "all"})`);

    // Thoughts at known times, subjects found by a model pass.
    const K = "subject:test-140@p1";
    let n = 0;
    const name: Record<string, string> = {};
    const thought = async (label: string, text: string) => {
      const id = (await one<{ id: string }>(`INSERT INTO thoughts (content, metadata, created_at) VALUES ($1, '{}', '2027-08-01T00:00:00Z'::timestamptz + make_interval(mins => $2::int)) RETURNING id::text`, [`[140] ${label}: ${text}`, ++n])).id;
      name[id] = label;
      return id;
    };
    const subjects = async (id: string, keys: string[]) => (await one<{ r: { ok: boolean; action: string } }>(
      `SELECT record_thought_subjects($1::uuid, $2::text[], 'model', $3, NULL::uuid, (SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) FROM thoughts WHERE id = $1::uuid), '{"deterministic": false}'::jsonb) AS r`, [id, keys, K])).r;
    const keysOf = async (id: string) => (await q<{ key: string }>(`SELECT payload->>'key' AS key FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'subject' AND valid_until IS NULL ORDER BY 1`, [id])).map((r) => r.key).join(",");
    const edges = async (key: string) => (await q<{ newer: string; older: string }>(
      `SELECT thought_id::text AS newer, payload->>'target' AS older FROM thought_facets WHERE kind = 'relation' AND valid_until IS NULL AND payload->>'key' = $1`, [key]))
      .map((e) => `${name[e.newer] ?? "?"}→${name[e.older] ?? "?"}`).sort().join(" ");

    // With no repository set a link changes nothing: the door writes the bare key (docs/claim-validity.md row 13).
    const a = await thought("a", "PR 12 https://github.com/siggymd/client/pull/12");
    const b = await thought("b", "PR 12 in this repository");
    const c = await thought("c", "github.com/o/r/pull/7 merged");
    const d = await thought("d", "github.com/x/one/pull/5 and github.com/y/two/pull/5");
    const p1 = await thought("p1", "github.com/x/a/pull/31"), p2 = await thought("p2", "github.com/x/b/pull/31");
    for (const [id, k] of [[a, "pr:12"], [b, "pr:12"], [c, "pr:7"], [d, "pr:5"], [p1, "pr:31"], [p2, "pr:31"]] as const) await subjects(id, [k]);
    assert((await keysOf(a)) === "pr:12" && (await keysOf(c)) === "pr:7" && (await edges("pr:12")) === "b→a",
      `with no repository set a link changes nothing: the bare keys stand and pr:12's thread runs a, b (${await keysOf(a)}; ${await edges("pr:12")})`);

    // The cap counts the keys moved and their targets, two thread locks apiece: four bare keys, pr:31's sent by its two
    // links to two repositories, have six targets, ten locks, past a cap of four keys (eight), though the keys alone
    // are not past it (review: the count 153 made).
    await db.exec(`CREATE OR REPLACE FUNCTION ob1_subject_repo_map_max() RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 4 $$`);
    const capped = await setRepo("o/r");
    await restoreShipped("ob1_subject_repo_map_max");
    assert(capped.ok === false && capped.error === "TOO_MANY_KEYS" && capped.keys === 4 && capped.targets === 6 && (await keysOf(p1)) === "pr:31" && (await one<{ m: number }>(`SELECT ob1_subject_repo_map_max() AS m`)).m === 2000,
      `the cap counts the targets too: four keys with six targets are past a cap of four (eight locks), nothing set (${JSON.stringify(capped).slice(0, 120)})`);

    // Setting a repository maps each bare key by its link first, else to the setting's.
    const set1 = await setRepo("o/r");
    assert(set1.ok === true && set1.mapped === 6 && set1.keys === 6 && set1.thoughts === 6
           && (await keysOf(a)) === "pr:siggymd/client#12" && (await keysOf(b)) === "pr:o/r#12" && (await keysOf(c)) === "pr:o/r#7" && (await keysOf(d)) === "pr:o/r#5"
           && (await keysOf(p1)) === "pr:x/a#31" && (await keysOf(p2)) === "pr:x/b#31"
           && (await edges("pr:12")) === "" && (await edges("pr:siggymd/client#12")) === "" && (await edges("pr:o/r#12")) === "",
      `the mapping sends each bare key to its link's repository, else the setting's, a number two repositories claim to the setting's, PR 12's two thoughts now apart (${JSON.stringify(set1).slice(0, 140)})`);

    // The twin's lineage names the repository its key went to, the link's or the setting's (review pass 3).
    const repoOf = async (id: string) => (await one<{ r: string | null }>(`SELECT d.recipe->>'repo' AS r FROM thought_facets f JOIN derivations d ON d.artifact_kind = 'subject' AND d.artifact_id = f.id
        WHERE f.thought_id = $1::uuid AND f.kind = 'subject' AND f.valid_until IS NULL`, [id])).r;
    const lineRepos = `${await repoOf(a)};${await repoOf(b)};${await repoOf(p2)}`;
    assert(lineRepos === "siggymd/client;o/r;x/b", `each twin's lineage names the repository its key went to, a link's or the setting's (${lineRepos})`);

    // The door: a bare key goes to its link's repository first, else the setting's; a re-pass keeps its key.
    const e = await thought("e", "again https://github.com/siggymd/client/pull/12");
    const f = await thought("f", "PR 12 here once more");
    await subjects(e, ["pr:12"]);
    await subjects(f, ["pr:12"]);
    const again = await subjects(a, ["pr:12"]);
    assert((await keysOf(e)) === "pr:siggymd/client#12" && (await keysOf(f)) === "pr:o/r#12" && again.action === "kept" && (await keysOf(a)) === "pr:siggymd/client#12"
           && (await edges("pr:siggymd/client#12")) === "e→a" && (await edges("pr:o/r#12")) === "f→b",
      `the door writes a bare key to its link's repository, else the setting's, each joining its own thread, and a re-pass keeps the key (${await keysOf(e)}; ${await keysOf(f)}; ${again.action})`);

    // A remap moves the keys the setting scoped and leaves a key its link scopes, the setting's own repository's included.
    const remapped = await setRepo("o/s", true);
    assert(remapped.ok === true && remapped.remapped === 3 && remapped.mapped === 3 && (await keysOf(b)) === "pr:o/s#12" && (await keysOf(f)) === "pr:o/s#12" && (await keysOf(d)) === "pr:o/s#5"
           && (await keysOf(c)) === "pr:o/r#7" && (await keysOf(a)) === "pr:siggymd/client#12" && (await keysOf(p1)) === "pr:x/a#31",
      `a remap moves the keys the setting scoped and leaves those their links scope (${JSON.stringify(remapped).slice(0, 140)})`);

    // A key 153's mapping alone put under the setting's repository, though its link names another (planted raw, as
    // 153 wrote it): setting the same repository again leaves it, and two remaps, to a placeholder and back, repair it
    // while every other key comes home (review pass 1).
    const w = await thought("w", "github.com/k/l/pull/41 landed");
    await db.query(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'subject', jsonb_build_object('key', 'pr:o/s#41', 'by', 'model', 'judge_key', $2::text))`, [w, K]);
    const sameAgain = await setRepo("o/s");
    const keyBefore = await keysOf(w);
    const away = await setRepo("tmp/x", true);
    const home = await setRepo("o/s", true);
    assert(sameAgain.changed === false && sameAgain.mapped === 0 && keyBefore === "pr:o/s#41" && away.ok === true && home.ok === true
           && (await keysOf(w)) === "pr:k/l#41" && (await keysOf(b)) === "pr:o/s#12" && (await keysOf(d)) === "pr:o/s#5" && (await keysOf(c)) === "pr:o/r#7",
      `a key 153 alone mapped under the setting despite its link stays on a re-set, and two remaps move it to its link's repository and the rest home (${keyBefore} → ${await keysOf(w)}; ${await keysOf(b)})`);

    // A re-apply is a no-op.
    const census = async () => (await one<{ s: number }>(`SELECT count(*)::int AS s FROM thought_facets f JOIN thoughts t ON t.id = f.thought_id WHERE t.content LIKE '[140]%' AND f.kind = 'subject' AND f.valid_until IS NULL`)).s;
    const c1 = await census();
    await reapply(file.slice(0, 4));
    assert((await census()) === c1 && (await functionsNamed("ob1_subject_linked_key")) === 1 && (await functionsNamed("set_subject_repo")) === 1,
      `a re-apply is a no-op: the subjects stand, one of each function (${c1})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.query(`SELECT set_subject_repo(NULL, $1::jsonb)`, [JSON.stringify({ name: "[140] op", agent_id: (await q<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = '[140] op'`))[0]?.id ?? null })]).catch(() => undefined);
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[140]%'`);
  }
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM subject_repo_settings WHERE ended_at IS NULL`)).c === 0, "the section leaves no repository standing");
}

console.log("\n[141] Migration 156: the agenda weighs what an item gates — among items of one level plus urgency, after the sooner own due time and ahead of the unblocks step, by the highest counted level and then the soonest due time of one open item behind it; the 2026-11-27 case reads the runner's blockers first once the runner is High, scores unchanged; level and date from one item; a two-hop Critical read; a level 0 walked through and passing nothing; a settled item neither; a ring never reads itself; a ticket asked alone reads past tickets that are no candidate; a row says what moved it above a better score, compared row against row; with nothing gated the order is 137's; ob1_gated_keys equals a walk of each ticket apart on a random board; the shape; 137's body re-applied puts the count back; a re-apply a no-op (SMD-4594)");
{
  const file = files.find((f) => /^\d{3}_agenda_gated_key\.sql$/.test(f)) ?? "no NNN_agenda_gated_key.sql";
  const the137 = files.find((f) => /^\d{3}_agenda_unblocks_order\.sql$/.test(f)) ?? "no NNN_agenda_unblocks_order.sql";
  // [124] re-applied 137's ten-argument agenda: put this file's back first.
  await reapply(file.slice(0, 4));
  const NOW = "2027-03-10T15:00:00Z";
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('ag141-op', 'operator')`);
  const OP = { name: "ag141-op", scope: "write" };
  type Gate = { key: string; level: number; due_at: string | null; hops: number };
  type Ag = { items: { key: string; kind: string; rank: number; score_rank: number; moved_by: string[]; effective: number; unblocks: number; gates: Gate | null }[]; total: number };
  const ticket = async (issue: string, project: string, links: [string, string][] = [], st = "backlog") => {
    const content = `${issue} — [141] ${issue}\nbody`;
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "ag141-op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, $2::jsonb) RETURNING id`,
        [content, JSON.stringify({ source: "linear", issue, status: st, status_type: st, project, labels: [], linear_updated_at: "2027-03-01T00:00:00Z" })])).rows[0].id;
    });
    await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'text/markdown')`, [id, issue, content]);
    if (links.length) await db.query(`SELECT record_source_links($1::uuid, 'linear', $2::text::jsonb)`, [id, JSON.stringify(links.map(([relation, target]) => ({ relation, target })))]);
  };
  const blocks = (...targets: string[]): [string, string][] => targets.map((t) => ["blocks", t]);
  const put = (issue: string, level: number, due: string | null = null) =>
    db.query(`SELECT assert_priority('ticket', $1, $2::int, $3::timestamptz, NULL, NULL, NULL, NULL, false, $4::jsonb)`, [issue, level, due, JSON.stringify(OP)]);
  const agenda = async (project: string, o: { order?: string; blocked?: boolean; weights?: object; limit?: number } = {}) =>
    (await db.query<{ a: Ag }>(`SELECT agenda($1::jsonb, NULL, ${o.limit ?? 100}, $2, false, false, $3::jsonb, $4::timestamptz, false, $5) AS a`,
      [JSON.stringify({ project }), o.blocked ?? false, o.weights ? JSON.stringify(o.weights) : null, NOW, o.order ?? "priority"])).rows[0].a;
  const line = (a: Ag) => a.items.map((i) => `${i.key}:${i.effective}`).join(" ");
  const gate = (a: Ag, key: string) => { const g = a.items.find((i) => i.key === key)?.gates; return g ? `${g.key}:${g.level}:${g.due_at ? new Date(g.due_at).toISOString().slice(0, 10) : "-"}:${g.hops}` : "none"; };
  // A row's place, the place its score gave, and what moved it above a better score.
  const places = (a: Ag) => a.items.map((i) => `${i.key}=${i.rank}/${i.score_rank}${i.moved_by.length ? `:${i.moved_by.join("+")}` : ""}`).join(" ");
  const TOMORROW = "2027-03-11T12:00:00Z", NEXT_MONTH = "2027-04-20T12:00:00Z";

  // The shape: one ob1_gated_keys, plpgsql and STABLE; the ten-argument agenda's body orders by the level plus urgency,
  // the own due time, the gated level and due time, the score, the count, and its comment says so, naming this file.
  const fns = (await db.query<{ n: string; src: string; c: string | null; l: string; v: string; a: string }>(
    `SELECT p.proname AS n, p.prosrc AS src, obj_description(p.oid, 'pg_proc') AS c, l.lanname AS l, p.provolatile::text AS v, pg_get_function_identity_arguments(p.oid) AS a
       FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
      WHERE s.nspname = 'public' AND ((p.proname = 'agenda' AND p.pronargs = 10) OR p.proname = 'ob1_gated_keys') ORDER BY 1`)).rows;
  const ag10 = fns.find((f) => f.n === "agenda"), gk = fns.filter((f) => f.n === "ob1_gated_keys");
  assert(gk.length === 1 && gk[0].l === "plpgsql" && gk[0].v === "s" && gk[0].a === "p_keys text[], p_depth integer, p_inferred boolean" && /SMD-4594/.test(gk[0].c ?? "")
      && !!ag10 && /p\.base DESC, \(p\.s->>'due_at'\)::timestamptz ASC NULLS LAST,\s+\(p\.gate->>'level'\)::int DESC NULLS LAST, \(p\.gate->>'due_at'\)::timestamptz ASC NULLS LAST,\s+\(p\.s->>'effective'\)::numeric DESC,\s+COALESCE\(\(p\.s->>'unblocks'\)::int, 0\) DESC,\s+p\.c->>'kind', p\.c->>'key'\) AS rank/.test(ag10.src)
      && /then what it gates \(ob1_gated_keys/.test(ag10.c ?? "") && /137 \(SMD-4264\) and \d{3} \(SMD-4594\)/.test(ag10.c ?? "") && ag10.l === "plpgsql" && ag10.v === "s",
    `one ob1_gated_keys (plpgsql, STABLE, keys, depth, inferred); the ten-argument agenda orders by the level plus urgency, the own due time, the gated level and due time, the score, the count, and its comment says so (${gk.length}; ${(ag10?.c ?? "").slice(-60)})`);

  // The 2026-11-27 case. GKA-1 blocks three Medium spikes; GKA-2 and GKA-3 each block the runner. All three High.
  const A = "Agenda [141] a";
  for (const k of ["GKA-11", "GKA-12", "GKA-13", "GKA-20"]) { await ticket(k, A); await put(k, 2); }
  await ticket("GKA-1", A, blocks("GKA-11", "GKA-12", "GKA-13")); await ticket("GKA-2", A, blocks("GKA-20")); await ticket("GKA-3", A, blocks("GKA-20"));
  for (const k of ["GKA-1", "GKA-2", "GKA-3"]) await put(k, 3);
  const before = await agenda(A);
  // The runner Medium, as the board was: the key ties all three at Medium, and the unblocks step keeps the first place.
  assert(line(before) === "GKA-1:3.2 GKA-2:3.1 GKA-3:3.1" && places(before) === "GKA-1=1/1 GKA-2=2/2 GKA-3=3/3" && gate(before, "GKA-2") === "GKA-20:2:-:1",
    `with the runner Medium the key ties the three and the step decides, every row at its score's place (${line(before)} | ${places(before)})`);
  await put("GKA-20", 3);
  const after = await agenda(A);
  assert(line(after) === "GKA-2:3.1 GKA-3:3.1 GKA-1:3.2" && places(after) === "GKA-2=1/2:gates GKA-3=2/3:gates GKA-1=3/1"
      && gate(after, "GKA-2") === "GKA-20:3:-:1" && gate(after, "GKA-3") === "GKA-20:3:-:1" && gate(after, "GKA-1") === "GKA-11:2:-:1",
    `with the runner High its two blockers come first, the scores unchanged at 3.1, 3.1 and 3.2, each row naming the item read and the place its score gave (${line(after)} | ${places(after)} | ${gate(after, "GKA-2")})`);

  // What is weighed. Mediums, each on its own:
  //   GKB-1 blocks a Low that blocks 13 stating nothing (count 14, 2.2)   GKB-2 blocks one High (2.1)
  //   GKB-3 blocks an item stating nothing that blocks a Critical (two hops)
  //   GKB-4 blocks a stated None that blocks an Urgent: walked through, and the None passes nothing
  //   GKB-5 blocks a settled ticket that blocks a Critical: not walked through   GKB-6 blocks nothing
  //   GKB-7 blocks a High with no date and a Low due tomorrow; GKB-8 a High due next month: one item gives both halves
  const B = "Agenda [141] b";
  const lows = Array.from({ length: 13 }, (_, i) => `GKB-${200 + i}`);
  for (const k of lows) await ticket(k, B);
  await ticket("GKB-20", B, blocks(...lows)); await put("GKB-20", 1);
  await ticket("GKB-21", B); await put("GKB-21", 3);
  await ticket("GKB-31", B); await put("GKB-31", 5); await ticket("GKB-30", B, blocks("GKB-31"));
  await ticket("GKB-41", B); await put("GKB-41", 4); await ticket("GKB-40", B, blocks("GKB-41")); await put("GKB-40", 0);
  // The settled ticket and the Critical behind it sit in another project: the Critical is startable, and would lead this list.
  await ticket("GKB-51", "Agenda [141] x"); await put("GKB-51", 5); await ticket("GKB-50", "Agenda [141] x", blocks("GKB-51"), "completed");
  await ticket("GKB-71", B); await put("GKB-71", 3); await ticket("GKB-72", B); await put("GKB-72", 1, TOMORROW);
  await ticket("GKB-81", B); await put("GKB-81", 3, NEXT_MONTH);
  await ticket("GKB-1", B, blocks("GKB-20")); await ticket("GKB-2", B, blocks("GKB-21")); await ticket("GKB-3", B, blocks("GKB-30"));
  await ticket("GKB-4", B, blocks("GKB-40")); await ticket("GKB-5", B, blocks("GKB-50")); await ticket("GKB-6", B);
  await ticket("GKB-7", B, blocks("GKB-71", "GKB-72")); await ticket("GKB-8", B, blocks("GKB-81"));
  for (let i = 1; i <= 8; i++) await put(`GKB-${i}`, 2);
  const b = await agenda(B);
  const bGates = ["GKB-1", "GKB-2", "GKB-3", "GKB-4", "GKB-5", "GKB-6", "GKB-7", "GKB-8"].map((k) => gate(b, k)).join(" ");
  assert(bGates === "GKB-20:1:-:1 GKB-21:3:-:1 GKB-31:5:-:2 GKB-41:4:-:2 none none GKB-71:3:-:1 GKB-81:3:2027-04-20:1",
    `each blocker reads the one item behind it with the highest counted level: a Low over 13 stating nothing, a Critical two hops on, an Urgent past a stated None, nothing past a settled ticket, the undated High and not the Low's date (${bGates})`);
  // By the gated level: the Critical, the Urgent, then the three Highs (the dated one first, then by the step and the
  // key), then the Low for all its 14, then the two gating nothing: GKB-5, which still unblocks one, and GKB-6.
  assert(line(b) === "GKB-3:2.1 GKB-4:2.1 GKB-8:2.1 GKB-7:2.1 GKB-2:2.1 GKB-1:2.2 GKB-5:2 GKB-6:2",
    `a Medium blocking 13 behind one Low ranks below a Medium blocking one High; a two-hop Critical leads; of two gating a High the one whose High is dated first (${line(b)})`);
  // GKB-5 blocks only a settled ticket: it unblocks nothing, and the Critical behind it is not read.
  assert(b.items.find((i) => i.key === "GKB-5")?.unblocks === 0 && b.items.find((i) => i.key === "GKB-1")?.unblocks === 14 && places(b).startsWith("GKB-3=1/2:gates "),
    `the count still counts: 14 behind the Low, none past the settled ticket (${places(b)})`);
  // depth 1: the two-hop reads are gone, so GKB-3 and GKB-4 gate nothing stated and fall behind every stated gate.
  const b1 = await agenda(B, { weights: { depth: 1 } });
  assert(gate(b1, "GKB-3") === "none" && gate(b1, "GKB-4") === "none" && line(b1).startsWith("GKB-8:2.1 GKB-7:2.1 GKB-2:2.1 GKB-1:2.1"),
    `the key reads to the walk's depth: at depth 1 the two-hop Critical and Urgent are not read (${line(b1)})`);
  // due: nothing here is dated, so the undated follow priority's chain, the key in it.
  assert(line(await agenda(B, { order: "due" })) === line(b), "under due the same chain orders the undated");

  // The own due time before the key, and before the step. All Medium, due inside the week (+0.2):
  //   GKC-1 due in five days, blocking nothing; GKC-2 due in six, blocking a High; GKC-3 due in six, blocking three stating nothing.
  const C = "Agenda [141] c";
  await ticket("GKC-21", C); await put("GKC-21", 3);
  for (const k of ["GKC-31", "GKC-32", "GKC-33"]) await ticket(k, C);
  await ticket("GKC-1", C); await ticket("GKC-2", C, blocks("GKC-21")); await ticket("GKC-3", C, blocks("GKC-31", "GKC-32", "GKC-33"));
  await put("GKC-1", 2, "2027-03-15T12:00:00Z"); await put("GKC-2", 2, "2027-03-16T12:00:00Z"); await put("GKC-3", 2, "2027-03-16T12:00:00Z");
  const c = await agenda(C);
  assert(line(c) === "GKC-1:2.2 GKC-2:2.3 GKC-3:2.4" && places(c) === "GKC-1=1/3:due GKC-2=2/2:gates GKC-3=3/1" && line(await agenda(C, { order: "due" })) === line(c),
    `inside one urgency window the sooner own due time comes before what an item gates and before the unblocks step, under both orders; each row says what moved it: GKC-1 its due time, GKC-2, at its score's own place, what it gates (${line(c)} | ${places(c)})`);

  // A row that passes one row by its gate and is passed by another keeps its place number, and still says why it
  // stands above a better score (review pass 2). Three Highs: GKN-1 blocks three Mediums (3.2), GKN-2 a High, GKN-3 an Urgent.
  const N = "Agenda [141] n";
  for (const k of ["GKN-11", "GKN-12", "GKN-13"]) { await ticket(k, N); await put(k, 2); }
  await ticket("GKN-21", N); await put("GKN-21", 3); await ticket("GKN-31", N); await put("GKN-31", 4);
  await ticket("GKN-1", N, blocks("GKN-11", "GKN-12", "GKN-13")); await ticket("GKN-2", N, blocks("GKN-21")); await ticket("GKN-3", N, blocks("GKN-31"));
  for (const k of ["GKN-1", "GKN-2", "GKN-3"]) await put(k, 3);
  const n = await agenda(N), n1 = await agenda(N, { limit: 1 });
  assert(line(n) === "GKN-3:3.1 GKN-2:3.1 GKN-1:3.2" && places(n) === "GKN-3=1/3:gates GKN-2=2/2:gates GKN-1=3/1" && places(n1) === "GKN-3=1/3:gates",
    `a row at its score's own place, above a better score, says its gate moved it; and a row says so though the row it passed is past the limit (${line(n)} | ${places(n)} | ${places(n1)})`);

  // A ring, its tickets blocked and so listed only when asked: none reads itself. GKD-1 and GKD-2 block each other,
  // GKD-2 the higher; GKD-3 blocks GKD-1.
  const D = "Agenda [141] d";
  await ticket("GKD-1", D, blocks("GKD-2")); await ticket("GKD-2", D, blocks("GKD-1")); await ticket("GKD-3", D, blocks("GKD-1"));
  await put("GKD-1", 2); await put("GKD-2", 4); await put("GKD-3", 2);
  // And the second-best: GKD-4, a Critical, and GKD-5, stating nothing, block each other, and GKD-5 blocks a High.
  // GKD-5's best is GKD-4 itself, so GKD-4 reads the High only if GKD-5 kept two (review pass 1).
  await ticket("GKD-6", D); await put("GKD-6", 3);
  await ticket("GKD-4", D, blocks("GKD-5")); await put("GKD-4", 5); await ticket("GKD-5", D, blocks("GKD-4", "GKD-6"));
  const d = await agenda(D, { blocked: true });
  assert(gate(d, "GKD-1") === "GKD-2:4:-:1" && gate(d, "GKD-2") === "GKD-1:2:-:1" && gate(d, "GKD-3") === "GKD-2:4:-:2"
      && gate(d, "GKD-4") === "GKD-6:3:-:2" && gate(d, "GKD-5") === "GKD-4:5:-:1",
    `on a ring a ticket reads the best of the others, never itself, and past a neighbour whose best it is (${["GKD-1", "GKD-2", "GKD-3", "GKD-4", "GKD-5"].map((k) => gate(d, k)).join(" ")})`);

  // The frontier (review pass 1): a ticket asked alone, or listed in a scope that holds none of what is behind it,
  // reads past items that are no candidate. GKF-1 blocks GKF-30, in another project, which blocks GKF-31, which blocks
  // a Critical.
  const F = "Agenda [141] f";
  await ticket("GKF-32", "Agenda [141] x"); await put("GKF-32", 5);
  await ticket("GKF-31", "Agenda [141] x", blocks("GKF-32")); await ticket("GKF-30", "Agenda [141] x", blocks("GKF-31"));
  await ticket("GKF-1", F, blocks("GKF-30")); await put("GKF-1", 2);
  const alone = async (key: string, depth: number) => (await db.query<{ g: string }>(
    `SELECT COALESCE((SELECT gate_key || ':' || gate_level || ':' || gate_hops FROM ob1_gated_keys(ARRAY[$1::text], $2, false)), 'none') AS g`, [key, depth])).rows[0].g;
  const f = await agenda(F);
  assert(f.total === 1 && gate(f, "GKF-1") === "GKF-32:5:-:3" && await alone("GKF-1", 3) === "GKF-32:5:3" && await alone("GKF-1", 2) === "none"
      && await alone("GKB-3", 3) === "GKB-31:5:2" && await alone("GKB-4", 2) === "GKB-41:4:2",
    `a ticket listed alone in its scope, or asked alone, reads three links on through tickets that are no candidate, and no further than the depth (${gate(f, "GKF-1")} | ${await alone("GKF-1", 3)} | ${await alone("GKF-1", 2)})`);

  // With nothing gated at a stated level and nothing dated, the order is 137's: every row at its score's place, and
  // 137's body gives the same list.
  const E = "Agenda [141] e";
  for (const [k, n] of [["GKE-1", 3], ["GKE-2", 5], ["GKE-3", 1], ["GKE-4", 0]] as [string, number][]) {
    const kids = Array.from({ length: n }, (_, i) => `${k}0${i + 1}`);
    for (const kid of kids) await ticket(kid, E);
    await ticket(k, E, blocks(...kids)); await put(k, 2);
  }
  const e = await agenda(E);
  await reapply(the137.slice(0, 4));
  const e137 = await agenda(E), b137 = await agenda(B), a137 = await agenda(A);
  await reapply(file.slice(0, 4));
  assert(line(e) === "GKE-2:2.2 GKE-1:2.2 GKE-3:2.1 GKE-4:2" && e.items.every((i) => i.rank === i.score_rank && i.gates === null && i.moved_by.length === 0) && line(e137) === line(e),
    `with nothing gated at a stated level the order is 137's, every row at its score's place (${line(e)} | 137: ${line(e137)})`);
  // 137's body re-applied (the mechanism's own mutant, held here): the count leads again, and no row says what it gates.
  assert(line(a137) === "GKA-1:3.2 GKA-2:3.1 GKA-3:3.1" && line(b137).startsWith("GKB-1:2.2 ") && a137.items.every((i) => i.gates === undefined && i.score_rank === undefined)
      && line(await agenda(A)) === line(after),
    `137's body put the count first again and names no gate; this file re-applied reads what is gated (${line(a137)} | ${line(b137).slice(0, 40)})`);

  // ob1_gated_keys against a walk of each ticket apart, on a random board with rings, links both ways round, links
  // to tickets the brain does not hold, settled tickets, stated Nones and dates that tie. The walk here is the plain
  // reading: breadth first to the depth, never to or through a settled ticket, the ticket itself left out.
  {
    let s = 20261129;
    const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
    const pick = (n: number) => Math.floor(rnd() * n);
    const N = 40, R = "Agenda [141] r", DUES = [TOMORROW, "2027-03-20T12:00:00Z", NEXT_MONTH];
    type T = { key: string; settled: boolean; level: number | null; due: string | null; held: boolean };
    const nodes: T[] = [];
    for (let i = 1; i <= N; i++) {
      const r = rnd();
      nodes.push({ key: `GKR-${i}`, settled: rnd() < 0.15, level: r < 0.25 ? null : r < 0.35 ? 0 : 1 + pick(5), due: rnd() < 0.3 ? DUES[pick(DUES.length)] : null, held: true });
    }
    const ghosts = ["GKR-901", "GKR-902"];
    for (const g of ghosts) nodes.push({ key: g, settled: false, level: null, due: null, held: false });
    const edges = new Set<string>(), links = new Map<string, [string, string][]>();
    const add = (holder: string, rel: string, target: string) => { links.set(holder, [...(links.get(holder) ?? []), [rel, target]]); };
    for (let n = 0; n < N * 2; n++) {
      const x = nodes[pick(N)].key, y = nodes[pick(N + (rnd() < 0.1 ? ghosts.length : 0))].key;
      if (x === y) { add(x, "blocks", x); continue; }
      if (rnd() < 0.5) { add(x, "blocks", y); edges.add(`${x}>${y}`); } else { add(x, "blocked_by", y); edges.add(`${y}>${x}`); }
    }
    for (const [x, y] of [[1, 2], [2, 3], [3, 1]]) { add(`GKR-${x}`, "blocks", `GKR-${y}`); edges.add(`GKR-${x}>GKR-${y}`); }
    for (const n of nodes.filter((x) => x.held)) {
      await ticket(n.key, R, [...new Map((links.get(n.key) ?? []).map((l) => [l.join(">"), l])).values()], n.settled ? "completed" : "backlog");
      if (n.level !== null) await put(n.key, n.level, n.due);
    }
    const by = new Map(nodes.map((n) => [n.key, n])), out = new Map<string, string[]>();
    for (const edge of edges) { const [x, y] = edge.split(">"); out.set(x, [...(out.get(x) ?? []), y]); }
    const t = (x: string | null) => (x === null ? Infinity : Date.parse(x));
    const walk = (cand: string, depth: number): Gate | null => {
      const dist = new Map<string, number>([[cand, 0]]);
      let front = [cand];
      for (let hop = 1; hop <= depth; hop++) {
        const next: string[] = [];
        for (const f of front) for (const y of out.get(f) ?? []) { if (dist.has(y) || by.get(y)?.settled) continue; dist.set(y, hop); next.push(y); }
        front = next;
      }
      let best: Gate | null = null;
      for (const [k, hops] of dist) {
        const n = by.get(k);
        if (k === cand || !n || n.level === null || n.level === 0) continue;
        const g = { key: k, level: n.level, due_at: n.due, hops };
        if (!best || g.level > best.level || (g.level === best.level && (t(g.due_at) < t(best.due_at)
            || (t(g.due_at) === t(best.due_at) && (g.hops < best.hops || (g.hops === best.hops && g.key < best.key)))))) best = g;
      }
      return best;
    };
    const open = nodes.filter((n) => n.held && !n.settled).map((n) => n.key);
    let differ = 0, gated = 0, twoHop = 0, first = "";
    for (const depth of [1, 2, 3, 5]) {
      const rows = (await db.query<{ key: string; gate_key: string; gate_level: number; gate_due: string | Date | null; gate_hops: number }>(
        `SELECT key, gate_key, gate_level, gate_due, gate_hops FROM ob1_gated_keys($1::text[], $2, false)`, [`{${open.join(",")}}`, depth])).rows;
      const got = new Map(rows.map((r) => [r.key, r]));
      for (const cand of open) {
        const w = walk(cand, depth), g = got.get(cand);
        if (w) gated++;
        if (w && w.hops > 1) twoHop++;
        const same = w ? !!g && g.gate_key === w.key && Number(g.gate_level) === w.level && Number(g.gate_hops) === w.hops && (w.due_at === null ? g.gate_due === null : g.gate_due !== null && new Date(g.gate_due).getTime() === Date.parse(w.due_at)) : !g;
        if (!same) { differ++; first ||= `${cand} at depth ${depth}: walk ${JSON.stringify(w)}, read ${JSON.stringify(g ?? null)}`; }
      }
    }
    // Each ticket asked alone too, at depth 3: asked together every ticket is a candidate, so the links out of all of
    // them are gathered at the first hop and a frontier that never grew would read the same (review pass 1).
    let aloneDiffer = 0;
    for (const cand of open) {
      const w = walk(cand, 3);
      const g = (await db.query<{ gate_key: string; gate_hops: number }>(`SELECT gate_key, gate_hops FROM ob1_gated_keys(ARRAY[$1::text], 3, false)`, [cand])).rows[0];
      if (w ? !g || g.gate_key !== w.key || Number(g.gate_hops) !== w.hops : !!g) { aloneDiffer++; first ||= `${cand} alone: walk ${JSON.stringify(w)}, read ${JSON.stringify(g ?? null)}`; }
    }
    assert(differ === 0 && aloneDiffer === 0 && gated > 40 && twoHop > 10 && edges.size > 60,
      `ob1_gated_keys reads what a walk of each ticket apart reads, asked together at depths 1, 2, 3 and 5 and each alone at depth 3: ${open.length} open tickets, ${edges.size} links, ${gated} gates read, ${twoHop} of them past the first link (${differ} and ${aloneDiffer} differ${first ? `; ${first}` : ""})`);
    // Nothing asked, a depth of none, a key the brain does not hold: no row, no error.
    const none = (await db.query<{ c: number }>(`SELECT (SELECT count(*) FROM ob1_gated_keys('{}'::text[], 3, false))::int + (SELECT count(*) FROM ob1_gated_keys(ARRAY['GKR-1'], 0, false))::int
                                                        + (SELECT count(*) FROM ob1_gated_keys(ARRAY['GKR-7777', NULL], 3, false))::int + (SELECT count(*) FROM ob1_gated_keys(NULL, 3, false))::int AS c`)).rows[0].c;
    assert(none === 0, `no keys, a depth of 0, an unheld key and a NULL each read nothing (${none})`);
  }

  // A re-apply is a no-op: the same reads.
  await reapply(file.slice(0, 4));
  assert(line(await agenda(A)) === line(after) && line(await agenda(B)) === line(b) && line(await agenda(C, { order: "due" })) === line(c), "a re-apply is a no-op: the same reads under both orders");
}

console.log("\n[142] Migration 157: the agenda names a blocked item at or above its first row's level — `blocked_above`, with the level the first listed row counted as the floor, the blocked items at or above it counted and the first 10 named, the higher level first, each with the level compared and the startable tickets at the end of its chains; an inherited level counted and said, with a live claim; a root that is no row counted and not named; a ring with no way out named with none, and a blocker on a ring named beside a ticket to start; no floor when no row is listed; the floor under `due`; null with the blocked items listed; no row of the list changed; ob1_blocked_roots equals a walk back from each ticket on a random board, its dead blockers those a fixpoint leaves; the shape; a re-apply a no-op (SMD-4594)");
{
  const file = files.find((f) => /^\d{3}_agenda_blocked_above\.sql$/.test(f)) ?? "no NNN_agenda_blocked_above.sql";
  const the156 = files.find((f) => /^\d{3}_agenda_gated_key\.sql$/.test(f)) ?? "no NNN_agenda_gated_key.sql";
  // [141] re-applied 156's ten-argument agenda: put this file's back first.
  await reapply(file.slice(0, 4));
  const NOW = "2027-03-10T15:00:00Z", TOMORROW = "2027-03-11T12:00:00Z";
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('ag142-op', 'operator')`);
  const OP = { name: "ag142-op", scope: "write" };
  type Named = { key: string; level: number | null; effective: number; blockers: string[]; startable: { key: string; rank: number; hops: number }[]; startable_total: number; roots: number; no_way_out: string[] };
  type Ag = { items: { key: string; rank: number }[]; total: number; left_out: { blocked: number; waiting: number }; blocked_above: { floor: number | null; total: number; items: Named[] } | null };
  const ticket = async (issue: string, project: string, links: [string, string][] = [], st = "backlog") => {
    const content = `${issue} — [142] ${issue}\nbody`;
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "ag142-op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, $2::jsonb) RETURNING id`,
        [content, JSON.stringify({ source: "linear", issue, status: st, status_type: st, project, labels: [], linear_updated_at: "2027-03-01T00:00:00Z" })])).rows[0].id;
    });
    await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'text/markdown')`, [id, issue, content]);
    if (links.length) await db.query(`SELECT record_source_links($1::uuid, 'linear', $2::text::jsonb)`, [id, JSON.stringify(links.map(([relation, target]) => ({ relation, target })))]);
  };
  const blocks = (...targets: string[]): [string, string][] => targets.map((t) => ["blocks", t]);
  const put = (issue: string, level: number, due: string | null = null) =>
    db.query(`SELECT assert_priority('ticket', $1, $2::int, $3::timestamptz, NULL, NULL, NULL, NULL, false, $4::jsonb)`, [issue, level, due, JSON.stringify(OP)]);
  const agenda = async (project: string, o: { order?: string; blocked?: boolean; limit?: number } = {}) =>
    (await db.query<{ a: Ag }>(`SELECT agenda($1::jsonb, NULL, ${o.limit ?? 100}, $2, false, false, NULL, $3::timestamptz, false, $4) AS a`,
      [JSON.stringify({ project }), o.blocked ?? false, NOW, o.order ?? "priority"])).rows[0].a;
  const rows = (a: Ag) => a.items.map((i) => `${i.key}=${i.rank}`).join(" ");
  // floor | total | each named item: its key, its startable tickets as key@place/links, then startable_total/roots.
  const above = (a: Ag) => a.blocked_above === null ? "null"
    : `${a.blocked_above.floor}|${a.blocked_above.total}|${a.blocked_above.items.map((n) => `${n.key}[${n.startable.map((s) => `${s.key}@${s.rank}/${s.hops}`).join(",")};${n.startable_total}/${n.roots}]`).join(" ")}`;

  // The shape: one ob1_blocked_roots, plpgsql and STABLE; the ten-argument agenda's body and comment answer blocked_above.
  const fns = (await db.query<{ n: string; src: string; c: string | null; l: string; v: string; a: string }>(
    `SELECT p.proname AS n, p.prosrc AS src, obj_description(p.oid, 'pg_proc') AS c, l.lanname AS l, p.provolatile::text AS v, pg_get_function_identity_arguments(p.oid) AS a
       FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
      WHERE s.nspname = 'public' AND ((p.proname = 'agenda' AND p.pronargs = 10) OR p.proname = 'ob1_blocked_roots') ORDER BY 1`)).rows;
  const ag10 = fns.find((f) => f.n === "agenda"), br = fns.filter((f) => f.n === "ob1_blocked_roots");
  assert(br.length === 1 && br[0].l === "plpgsql" && br[0].v === "s" && br[0].a === "p_keys text[]" && /SMD-4594/.test(br[0].c ?? "")
      && !!ag10 && /'blocked_above', CASE WHEN p_include_blocked THEN NULL/.test(ag10.src) && /blocked_above \(null with p_include_blocked/.test(ag10.c ?? "")
      && /137 \(SMD-4264\), \d{3} and \d{3} \(SMD-4594\)/.test(ag10.c ?? "") && ag10.l === "plpgsql" && ag10.v === "s",
    `one ob1_blocked_roots (plpgsql, STABLE, keys); the ten-argument agenda answers blocked_above, and its comment says so (${br.length}; ${(ag10?.c ?? "").slice(-60)})`);

  // One board. Startable: NBA-1 High; NBA-2 and NBA-3 Medium; NBA-4 Low. NBA-5 is started, so no row.
  //   NBA-10 Critical, blocked by NBA-3                      NBA-11 High, blocked by NBA-5 and by NBA-12, which NBA-4 blocks
  //   NBA-13 Medium and NBA-14 stating nothing, blocked by NBA-2: below the floor
  //   NBA-15 High and NBA-16 block each other: a ring with no way out
  //   NBA-17 High, blocked by a startable ticket of another project   NBA-18 High, blocked by a ticket the brain does not hold
  const A = "Agenda [142] a";
  for (const [k, l] of [["NBA-10", 5], ["NBA-11", 3], ["NBA-13", 2], ["NBA-17", 3]] as [string, number][]) { await ticket(k, A); await put(k, l); }
  await ticket("NBA-12", A, blocks("NBA-11")); await ticket("NBA-14", A);
  await ticket("NBA-15", A, blocks("NBA-16")); await put("NBA-15", 3); await ticket("NBA-16", A, blocks("NBA-15"));
  await ticket("NBA-18", A, [["blocked_by", "NBA-999"]]); await put("NBA-18", 3);
  await ticket("NBA-1", A); await put("NBA-1", 3);
  await ticket("NBA-2", A, blocks("NBA-13", "NBA-14")); await put("NBA-2", 2);
  await ticket("NBA-3", A, blocks("NBA-10")); await put("NBA-3", 2);
  await ticket("NBA-4", A, blocks("NBA-12")); await put("NBA-4", 1);
  await ticket("NBA-5", A, blocks("NBA-11"), "started");
  await ticket("XNB-1", "Agenda [142] x", blocks("NBA-17"));
  const a = await agenda(A);
  assert(rows(a) === "NBA-1=1 NBA-3=2 NBA-2=3 NBA-4=4" && a.left_out.blocked === 9,
    `the board lists its four startable tickets and leaves nine blocked ones out as a count (${rows(a)}; ${a.left_out.blocked})`);
  // At or above High: the Critical, then the Highs (the one that unblocks an item scores a step more, then by key).
  assert(above(a) === "3|5|NBA-10[NBA-3@2/1;1/1] NBA-15[;0/0] NBA-11[NBA-4@4/2;1/2] NBA-17[;0/1] NBA-18[;0/1]",
    `the five blocked items at or above the first row's High are named, the Critical first: each with the startable ticket at the end of its chain, its place and how many links back; a started blocker, another project's and an unheld one counted as roots and not named; a ring named with none; a Medium and an unstated one not named (${above(a)})`);
  const n11 = a.blocked_above?.items.find((n) => n.key === "NBA-11");
  assert(JSON.stringify(n11?.blockers) === `["NBA-12","NBA-5"]` && n11?.level === 3 && Number(n11?.effective) === 3,
    `a named item carries its own blockers, level and score (${JSON.stringify(n11?.blockers)}, ${n11?.level}, ${n11?.effective})`);
  // A limit that cuts the list moves neither the floor nor a startable ticket's place: NBA-4 is at place 4 of a list of 1.
  const a1 = await agenda(A, { limit: 1 });
  assert(rows(a1) === "NBA-1=1" && above(a1) === above(a), `under a limit of 1 the same items are named, a startable ticket past the limit with its place (${above(a1)})`);
  // With the blocked items listed there is nothing to name beside them.
  const ab = await agenda(A, { blocked: true });
  assert(ab.blocked_above === null && ab.left_out.blocked === 0 && ab.total === 13, `with the blocked items listed, blocked_above is null (${above(ab)}; ${ab.total} rows)`);

  // The floor is the level the first row counted: one stating nothing counts the unknown weight, 2, and so does a
  // blocked one stating nothing. A blocked Low is below it.
  const B = "Agenda [142] b";
  await ticket("NBB-2", B); await ticket("NBB-3", B); await put("NBB-3", 1); await ticket("NBB-1", B, blocks("NBB-2", "NBB-3"));
  const b = await agenda(B);
  assert(rows(b) === "NBB-1=1" && above(b) === "2|1|NBB-2[NBB-1@1/1;1/1]", `a first row stating nothing sets the floor at the unknown weight: a blocked item stating nothing is named, a blocked Low is not (${above(b)})`);

  // No row listed: no floor, and every blocked item is named, the highest level first.
  const C = "Agenda [142] c";
  await ticket("NBC-2", C); await put("NBC-2", 1); await ticket("NBC-3", C); await put("NBC-3", 4);
  await ticket("NBC-1", C, blocks("NBC-2", "NBC-3"), "started");
  const c = await agenda(C);
  assert(c.total === 0 && above(c) === "null|2|NBC-3[;0/1] NBC-2[;0/1]", `with no row listed there is no floor and each blocked item is named, the higher level first (${c.total}; ${above(c)})`);

  // The limits: 12 blocked Highs and a Critical behind seven startable tickets. Ten are named of 13, the Critical
  // with its first five startable tickets by place, of seven.
  const D = "Agenda [142] d";
  const highs = Array.from({ length: 12 }, (_, i) => `NBD-${101 + i}`);
  for (const k of highs) { await ticket(k, D); await put(k, 3); }
  await ticket("NBD-200", D); await put("NBD-200", 5);
  await ticket("NBD-1", D, blocks(...highs, "NBD-200")); await put("NBD-1", 3);
  for (let i = 2; i <= 7; i++) await ticket(`NBD-${i}`, D, blocks("NBD-200"));
  const d = await agenda(D);
  const dn = d.blocked_above?.items ?? [];
  assert(d.blocked_above?.total === 13 && dn.length === 10 && dn.map((n) => n.key).join(" ") === ["NBD-200", ...highs.slice(0, 9)].join(" ")
      && dn[0].startable.map((s) => `${s.key}@${s.rank}`).join(" ") === "NBD-1@1 NBD-2@2 NBD-3@3 NBD-4@4 NBD-5@5" && dn[0].startable_total === 7 && dn[0].roots === 7
      && dn[1].startable.length === 1 && dn[1].startable_total === 1,
    `13 blocked items at or above the floor: 10 named, the Critical first; of its seven startable tickets the first five by place, and the count of all seven (${d.blocked_above?.total}; ${dn.map((n) => n.key).join(" ")}; ${dn[0]?.startable_total})`);

  // Under `due` the first row is the one due soonest, and its level is the floor. NBE-4, a blocked High whose
  // not_before is ahead, is counted as waiting and named under neither order, as left_out.blocked leaves it out.
  const E = "Agenda [142] e";
  await ticket("NBE-3", E); await put("NBE-3", 2);
  await ticket("NBE-4", E);
  await db.query(`SELECT assert_priority('ticket', 'NBE-4', 3, NULL, '2027-04-20T12:00:00Z'::timestamptz, NULL, NULL, NULL, false, $1::jsonb)`, [JSON.stringify(OP)]);
  await ticket("NBE-1", E); await put("NBE-1", 1, TOMORROW); await ticket("NBE-2", E, blocks("NBE-3", "NBE-4")); await put("NBE-2", 3);
  const e = await agenda(E), ed = await agenda(E, { order: "due" });
  assert(rows(e) === "NBE-2=1 NBE-1=2" && above(e) === "3|0|" && rows(ed) === "NBE-1=1 NBE-2=2" && above(ed) === "1|1|NBE-3[NBE-2@2/1;1/1]" && e.left_out.blocked === 1 && e.left_out.waiting === 1,
    `by priority a High leads and a blocked Medium is below the floor; by due a dated Low leads, and the Medium is named; a blocked High not yet startable is named under neither (${above(e)} | ${above(ed)}; ${e.left_out.blocked} blocked, ${e.left_out.waiting} waiting)`);

  // The level compared is the one the score counted, and each named item carries it (review pass 1). Behind NBF-1, a
  // High: NBF-2 states nothing and is the child of a Critical (inherits 4), NBF-3 the child of an Urgent (inherits 3),
  // NBF-4 states nothing (the unknown weight, 2: below the floor). NBF-2 is under a live claim, read at the real clock.
  const F = "Agenda [142] f";
  await ticket("NBF-9", "Agenda [142] x"); await put("NBF-9", 5); await ticket("NBF-8", "Agenda [142] x"); await put("NBF-8", 4);
  await ticket("NBF-2", F, [["child_of", "NBF-9"]]); await ticket("NBF-3", F, [["child_of", "NBF-8"]]); await ticket("NBF-4", F);
  await ticket("NBF-1", F, blocks("NBF-2", "NBF-3", "NBF-4")); await put("NBF-1", 3);
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('ag142-h', 'agent')`);
  const hid = String((await db.query<{ id: string }>(`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'ag142-h'`)).rows[0].id);
  await db.query(`SELECT claim_work('NBF-2', NULL, NULL, 14400, NULL, $1::jsonb)`, [JSON.stringify({ name: "ag142-h", agent_id: hid })]);
  type Counted = Named & { counted: number; inherited_from: { key: string; level: number } | null; claimed: { holder: string }[] | null };
  const f = (await db.query<{ a: Ag }>(`SELECT agenda($1::jsonb, NULL, 100, false, false, false, NULL, now(), false, 'priority') AS a`, [JSON.stringify({ project: F })])).rows[0].a;
  const fn = (f.blocked_above?.items ?? []) as Counted[];
  const counted = fn.map((n) => `${n.key}:${n.level}/${n.counted}<${n.inherited_from?.key ?? "-"}:${n.inherited_from?.level ?? "-"}${n.claimed ? ` claimed by ${n.claimed.map((c) => c.holder).join(",")}` : ""}`).join(" ");
  assert(above(f) === "3|2|NBF-2[NBF-1@1/1;1/1] NBF-3[NBF-1@1/1;1/1]" && counted === "NBF-2:null/4<NBF-9:5 claimed by ag142-h NBF-3:null/3<NBF-8:4" && f.left_out.blocked === 3,
    `a blocked item stating nothing is compared at the level it inherits, and says so: its level null, the level counted, whose it is, and a live claim on it; one at the unknown weight is below a High (${above(f)} | ${counted})`);
  const a10 = a.blocked_above?.items.find((n) => n.key === "NBA-10") as Counted | undefined;
  assert(a10?.counted === 5 && a10.level === 5 && a10.inherited_from === null && a10.claimed === null, `an item that states its level counts that level, inherits from none and names no claim (${a10?.counted}, ${a10?.level})`);

  // A blocker that no order of work finishes (review pass 2). Behind NBG-1, a High and the one row:
  //   NBG-2 High, blocked by NBG-1 and by NBG-3, which blocks and is blocked by NBG-4: a ring beside a ticket to start
  //   NBG-5 High, blocked by NBG-6, which NBG-1 and NBG-5 itself block: the ring runs through the item
  //   NBG-7 High, blocked by NBG-8, which NBG-3 blocks: behind a ring, on none
  // On board A, NBA-15's one blocker is on its ring, and NBA-11's can each be finished.
  const G = "Agenda [142] g";
  await ticket("NBG-2", G); await put("NBG-2", 3); await ticket("NBG-4", G, blocks("NBG-3")); await ticket("NBG-8", G, blocks("NBG-7"));
  await ticket("NBG-3", G, blocks("NBG-2", "NBG-4", "NBG-8"));
  await ticket("NBG-5", G, blocks("NBG-6")); await put("NBG-5", 3); await ticket("NBG-6", G, blocks("NBG-5")); await ticket("NBG-7", G); await put("NBG-7", 3);
  await ticket("NBG-1", G, blocks("NBG-2", "NBG-6")); await put("NBG-1", 3);
  const g = await agenda(G);
  const stuck = (x: Ag) => (x.blocked_above?.items ?? []).map((n) => `${n.key}:${n.no_way_out.join(",") || "-"}`).join(" ");
  assert(rows(g) === "NBG-1=1" && above(g) === "3|3|NBG-5[NBG-1@1/2;1/1] NBG-2[NBG-1@1/1;1/1] NBG-7[;0/0]" && stuck(g) === "NBG-5:NBG-6 NBG-2:NBG-3 NBG-7:NBG-8"
      && stuck(a) === "NBA-10:- NBA-15:NBA-16 NBA-11:- NBA-17:- NBA-18:-",
    `an item names each of its own blockers that no order of work finishes: one on a ring beside a ticket to start, one on a ring through the item itself, one behind a ring; a blocker that is only held, or another project's, is none (${above(g)} | ${stuck(g)} | ${stuck(a)})`);

  // ob1_blocked_roots against a walk back from each ticket, on a random board: 40 tickets, 6 of them settled, 70 links,
  // rings among them. Asked together and each alone.
  {
    let s = 4594;
    const rnd = (n: number) => { s = (s * 1664525 + 1013904223) % 4294967296; return Math.floor((s / 4294967296) * n); };
    const R = "Agenda [142] r";
    const keys = Array.from({ length: 40 }, (_, i) => `NBR-${i + 1}`);
    const settled = new Set(keys.filter((_, i) => i % 7 === 3));
    const out = new Map<string, Set<string>>(keys.map((k) => [k, new Set<string>()]));
    for (let i = 0; i < 70; i++) { const f = keys[rnd(40)], t = keys[rnd(40)]; if (f !== t) out.get(f)!.add(t); }
    for (const k of keys) await ticket(k, R, blocks(...out.get(k)!), settled.has(k) ? "completed" : "backlog");
    const blockersOf = (n: string) => keys.filter((k) => !settled.has(k) && k !== n && out.get(k)!.has(n));
    const walk = (o: string) => {
      const seen = new Map<string, number>([[o, 0]]);
      let front = [o];
      const roots: string[] = [];
      for (let hop = 1; front.length; hop++) {
        const next: string[] = [];
        for (const n of front) for (const bk of blockersOf(n)) if (!seen.has(bk)) { seen.set(bk, hop); next.push(bk); }
        front = next;
      }
      for (const [n, hop] of seen) if (n !== o && blockersOf(n).length === 0) roots.push(`${n}/${hop}`);
      return roots.sort().join(" ");
    };
    const open = keys.filter((k) => !settled.has(k));
    // What can be finished: a ticket nothing blocks, then one whose every blocker can be, until no more. A ticket's
    // dead blockers are its own that are left.
    const free = new Set(open.filter((k) => blockersOf(k).length === 0));
    for (let grew = true; grew;) { grew = false; for (const k of open) if (!free.has(k) && blockersOf(k).every((bk) => free.has(bk))) { free.add(k); grew = true; } }
    const deadOf = (o: string) => blockersOf(o).filter((bk) => !free.has(bk)).sort().join(" ");
    const read = async (asked: string[]) => {
      const got = new Map<string, string[]>(), dead = new Map<string, string[]>();
      for (const r of (await db.query<{ key: string; root: string; hops: number; dead: boolean }>(`SELECT key, root, hops, dead FROM ob1_blocked_roots($1::text[])`, [asked])).rows) {
        if (r.dead) dead.set(r.key, [...(dead.get(r.key) ?? []), `${r.root}${Number(r.hops) === 1 ? "" : `/${r.hops}`}`]);
        else got.set(r.key, [...(got.get(r.key) ?? []), `${r.root}/${r.hops}`]);
      }
      return { roots: (k: string) => (got.get(k) ?? []).sort().join(" "), dead: (k: string) => (dead.get(k) ?? []).sort().join(" ") };
    };
    const together = await read(open);
    let differ = 0, rooted = 0, far = 0, ringOnly = 0, deadEnds = 0, mixed = 0, first = "";
    for (const k of open) {
      const w = walk(k), dw = deadOf(k);
      if (w) rooted++;
      if (/\/[3-9]/.test(w)) far++;
      if (!w && blockersOf(k).length) ringOnly++;
      if (dw) deadEnds++;
      if (dw && w) mixed++;
      const alone = await read([k]);
      if (together.roots(k) !== w || alone.roots(k) !== w || together.dead(k) !== dw || alone.dead(k) !== dw) {
        differ++; first ||= `${k}: walk [${w}] dead [${dw}], together [${together.roots(k)}] dead [${together.dead(k)}], alone [${alone.roots(k)}] dead [${alone.dead(k)}]`;
      }
    }
    assert(differ === 0 && rooted > 15 && far > 5 && deadEnds > 3 && mixed > 0,
      `ob1_blocked_roots reads what a walk back from each ticket reads, and names as dead the blockers a fixpoint never finishes, asked together and each alone: ${open.length} open tickets, ${rooted} with a root, ${far} with one three or more links back, ${ringOnly} blocked with none, ${deadEnds} with a dead blocker, ${mixed} with a root and a dead blocker${first ? `; ${differ} differ, first ${first}` : ""}`);
    // Nothing asked, a NULL, a key the brain does not hold, a ticket nothing blocks: no row, no error.
    const none = (await db.query<{ c: number }>(`SELECT (SELECT count(*) FROM ob1_blocked_roots('{}'::text[]))::int + (SELECT count(*) FROM ob1_blocked_roots(NULL))::int
                                                        + (SELECT count(*) FROM ob1_blocked_roots(ARRAY['NBR-7777', NULL, 'NBA-1']))::int AS c`)).rows[0].c;
    assert(none === 0, `no keys, a NULL, an unheld key and a ticket nothing blocks each read nothing (${none})`);
  }

  // No row of the list changed: 156's body re-applied answers the same items, total and counts, and no blocked_above.
  const strip = (x: Ag) => JSON.stringify({ ...x, blocked_above: undefined });
  await reapply(the156.slice(0, 4));
  const a156 = await agenda(A), d156 = await agenda(D), ed156 = await agenda(E, { order: "due" });
  await reapply(file.slice(0, 4));
  assert(a156.blocked_above === undefined && strip(a156) === strip(a) && strip(d156) === strip(d) && strip(ed156) === strip(ed),
    `156's body answers the same rows, totals and counts and no blocked_above: nothing else in the answer moved (${a156.blocked_above === undefined})`);

  // A re-apply is a no-op: the same reads.
  await reapply(file.slice(0, 4));
  assert(above(await agenda(A)) === above(a) && above(await agenda(D)) === above(d) && above(await agenda(E, { order: "due" })) === above(ed), "a re-apply is a no-op: the same reads under both orders");
}

console.log("\n[143] Migration 158: a work claim says whose move it is — work_claim_waits, one row a stamp, with its checks, its index and a guard that refuses every change; an unstamped claim read from its lease (a live week's lease as waiting on the maintainer, since unknown) or as unknown; the holder, with its key and token, stamping work or maintainer, with a note and the work it waits behind; a stamp no renewal (the lease, renewed_at and renewals as they were); a stamp that says nothing new not written; another key, another token or none refused CLAIM_NOT_YOURS; an operator key by its agent id parking and lifting, any other refused NOT_OPERATOR; a park standing over the holder's stamps until lifted; a week's lease read over a work stamp more than a day old; a caller not the holder answered, never raised at; a holder now ingested stamping; an ended claim taking no stamp; a malformed state or behind raising; a row written directly held by the guard; the claim's jsonb carrying no state; a re-apply keeping every stamp (SMD-4596)");
{
  type Waiting = { state: string | null; source: string; since: string | null; by: string | null; by_kind: string | null; note: string | null; behind: { issue: string; piece: string | null } | null; under: { state: string; note: string | null } | null };
  type Claim = { id: string; expires_at: string; renewed_at: string | null; renewals: number | null; state: string };
  type Answer = { outcome: string; code: string | null; message: string | null; claim: Claim | null; waiting: Waiting | null; token: string | null };
  const file = files.find((f) => /^\d{3}_claim_waiting\.sql$/.test(f)) ?? "no NNN_claim_waiting.sql";
  await restoreShipped("claim_work");
  const OP_ID = "7d2e3f40-5b6c-4d7e-8f80-91a2b3c4d5e6", AG_ID = "20f1e2d3-c4b5-4a69-8877-6a5b4c3d2e1f";
  await db.query(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ($1::uuid, '[143] op', 'operator'), ($2::uuid, '[143] a', 'agent')`, [OP_ID, AG_ID]);
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[143] b', 'agent')`);
  const A = JSON.stringify({ name: "[143] a", agent_id: AG_ID }), B = JSON.stringify({ name: "[143] b" });
  const OP = JSON.stringify({ name: "[143] op", agent_id: OP_ID }), OP_BY_NAME = JSON.stringify({ name: "[143] op" });
  const ans = async (sql: string, params: unknown[]): Promise<Answer> => {
    try { return (await db.query<{ r: Answer }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, code: null, message: null, claim: null, waiting: null, token: null }; }
  };
  const claim = (issue: string, actor: string, piece: string | null = null, lease = 14400) => ans(`SELECT claim_work($1, $2, NULL, $3, NULL, $4::jsonb) AS r`, [issue, piece, lease, actor]);
  const stamp = (id: string | null, state: string | null, actor: string, token: string | null = null, o: { issue?: string | null; piece?: string | null; note?: string | null } = {}) =>
    ans(`SELECT set_work_claim_waiting($1::uuid, $2, $3, $4, $5, $6, $7::jsonb) AS r`, [id, state, token, o.issue ?? null, o.piece ?? null, o.note ?? null, actor]);
  const waitingOf = async (id: string) => (await db.query<{ w: Waiting }>(`SELECT ob1_work_claim_waiting(c, clock_timestamp()) AS w FROM work_claims c WHERE c.id = $1::uuid`, [id])).rows[0].w;
  const stamps = async (id: string) => (await db.query<{ s: string }>(`SELECT COALESCE(string_agg(state, ',' ORDER BY id), '') AS s FROM work_claim_waits WHERE claim_id = $1::uuid`, [id])).rows[0].s;
  const lease = async (id: string) => JSON.stringify((await db.query(`SELECT expires_at, renewed_at, renewals, label FROM work_claims WHERE id = $1::uuid`, [id])).rows[0]);
  const raised = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return "taken"; } catch (e) { return (e as Error).message.split("\n")[0]; } };
  const said = (w: Waiting | null) => w === null ? "null" : `${w.state}/${w.source}${w.behind ? ` behind ${w.behind.issue}${w.behind.piece === null ? "" : ` ${w.behind.piece}`}` : ""}${w.note === null ? "" : ` "${w.note}"`}${w.under ? ` over ${w.under.state}` : ""}`;
  try {
    // The shape: the table's checks, its index, both triggers, its comments; the claim's jsonb carrying no state.
    const checks = (await db.query<{ n: string }>(`SELECT conname AS n FROM pg_constraint WHERE conrelid = 'work_claim_waits'::regclass ORDER BY conname`)).rows.map((r) => r.n).join(",");
    const fk = (await db.query<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'work_claim_waits'::regclass AND contype = 'f'`)).rows[0]?.d ?? "";
    const idx = (await db.query<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'work_claim_waits_newest'`)).rows[0]?.d ?? "";
    const trg = (await db.query<{ n: string }>(`SELECT tgname AS n FROM pg_trigger WHERE tgrelid = 'work_claim_waits'::regclass AND NOT tgisinternal ORDER BY tgname`)).rows.map((r) => r.n).join(",");
    const tc = (await db.query<{ c: string | null }>(`SELECT obj_description('work_claim_waits'::regclass) AS c`)).rows[0].c ?? "";
    const jsonSrc = (await db.query<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE proname = 'ob1_work_claim_json'`)).rows[0].s;
    assert(checks === "work_claim_waits_behind_issue,work_claim_waits_behind_piece,work_claim_waits_behind_state,work_claim_waits_by,work_claim_waits_by_kind,work_claim_waits_claim_id_fkey,work_claim_waits_note,work_claim_waits_operator,work_claim_waits_pkey,work_claim_waits_state"
        && /REFERENCES work_claims\(id\) ON DELETE CASCADE/.test(fk) && /\(claim_id, id DESC\)/.test(idx) && trg === "work_claim_waits_history,work_claim_waits_no_truncate"
        && /Migration 158 \/ SMD-4596/.test(tc) && !/waiting/.test(jsonSrc),
      `work_claim_waits has its checks, a cascading key to its claim, the newest-first index, both triggers and its comment, and the claim's jsonb carrying no state (${checks}; ${trg})`);

    // No stamp: a four-hour lease says nothing; a live week's lease reads as waiting on the maintainer, since unknown; lapsed or released, it says nothing.
    const short = await claim("SMD-8801", A), week = await claim("SMD-8802", A, null, 604800), gone = await claim("SMD-8803", A, null, 604800), ended = await claim("SMD-8804", A, null, 604800);
    await db.query(`UPDATE work_claims SET claimed_at = claimed_at - interval '8 days', expires_at = expires_at - interval '8 days' WHERE id = $1::uuid`, [gone.claim!.id]);
    await db.query(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb)`, [ended.claim!.id, ended.token, A]);
    const u = [await waitingOf(short.claim!.id), await waitingOf(week.claim!.id), await waitingOf(gone.claim!.id), await waitingOf(ended.claim!.id)];
    assert(u.map(said).join(" | ") === "null/unknown | maintainer/lease | null/unknown | null/unknown" && u.every((w) => w.since === null && w.by === null && w.under === null),
      `an unstamped claim under a short lease is unknown; under a live week's lease it reads as waiting on the maintainer, from the lease, since no time; lapsed or released it is unknown (${u.map(said).join(" | ")})`);

    // The holder stamps: waiting on the maintainer, with a note. Not a renewal: the lease, renewed_at, renewals and label as they were.
    const before = await lease(short.claim!.id);
    const s1 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "  PR 12 is green:\tthe word to merge " });
    const row1 = (await db.query<{ by: string; kind: string | null; agent: string | null; at: string }>(`SELECT stamped_by AS by, stamped_by_kind AS kind, stamped_by_agent_id::text AS agent, stamped_at::text AS at FROM work_claim_waits WHERE claim_id = $1::uuid`, [short.claim!.id])).rows[0];
    assert(s1.outcome === "stamped" && said(s1.waiting) === `maintainer/stamp "PR 12 is green: the word to merge"` && s1.waiting!.by === "[143] a" && s1.waiting!.by_kind === "agent" && s1.waiting!.since !== null
        && row1.by === "[143] a" && row1.kind === "agent" && row1.agent === AG_ID && s1.token === null && s1.claim!.id === short.claim!.id && (await lease(short.claim!.id)) === before,
      `the holder's stamp is written from the envelope, its note cleaned, and the claim reads as waiting on the maintainer by a stamp; the lease, renewed_at, renewals and label did not move (${s1.outcome}: ${said(s1.waiting)}; ${JSON.stringify(row1)})`);

    // The same again is not written; a changed note is; work replaces it; and the state is case- and space-blind.
    const s2 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "PR 12 is green: the word to merge" });
    const s3 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "PR 12: review pass 1 pushed" });
    const s4 = await stamp(short.claim!.id, " Work ", A, short.token);
    const s5 = await stamp(short.claim!.id, "work", A, short.token);
    assert(s2.outcome === "unchanged" && s2.waiting!.since === s1.waiting!.since && s3.outcome === "stamped" && s4.outcome === "stamped" && said(s4.waiting) === "work/stamp" && s5.outcome === "unchanged"
        && (await stamps(short.claim!.id)) === "maintainer,maintainer,work",
      `a stamp that says the same again is not written and keeps its time; a new note is written; work replaces waiting (${[s2, s3, s4, s5].map((s) => s.outcome).join(", ")}; ${await stamps(short.claim!.id)})`);

    // A stamp outranks the lease: a week's lease stamped work is in work.
    const s6 = await stamp(week.claim!.id, "work", A, week.token);
    assert(said(s6.waiting) === "work/stamp", `a claim under a week's lease, stamped work, is in work: the stamp is read before the lease (${said(s6.waiting)})`);

    // …for a day. Past it the lease is read over the stale work stamp, kept beneath, however lately the week was set; work said again is written, not unchanged; a maintainer stamp is never read over.
    // A stamp cannot be moved, so the read is asked at a later time, and for the writer the stamps are aged with the guard off, as the owner alone can.
    const at = async (id: string, ahead: string) => (await db.query<{ w: Waiting }>(`SELECT ob1_work_claim_waiting(c, clock_timestamp() + $2::interval) AS w FROM work_claims c WHERE c.id = $1::uuid`, [id, ahead])).rows[0].w;
    const age = async (id: string) => {
      await db.exec(`ALTER TABLE work_claim_waits DISABLE TRIGGER work_claim_waits_history`);
      await db.query(`UPDATE work_claim_waits SET stamped_at = stamped_at - interval '2 days' WHERE claim_id = $1::uuid`, [id]);
      await db.exec(`ALTER TABLE work_claim_waits ENABLE TRIGGER work_claim_waits_history`);
    };
    await db.query(`SELECT renew_work_claim($1::uuid, $2, 604800, $3::jsonb)`, [week.claim!.id, week.token, A]);
    const fresh = await waitingOf(week.claim!.id), nearDay = await at(week.claim!.id, "23 hours"), over = await at(week.claim!.id, "25 hours");
    await age(week.claim!.id);
    const aged = await waitingOf(week.claim!.id);
    await db.query(`UPDATE work_claims SET expires_at = renewed_at + interval '1 day' WHERE id = $1::uuid`, [week.claim!.id]);
    const dayLease = await waitingOf(week.claim!.id);
    // A day is 24 hours in every time zone: a stamp 23 and a half hours old, read across a daylight-saving change, is not read over in the zone whose day was 23 hours; one 24 and a half is.
    const zoned = async (tz: string) => {
      await db.exec(`SET TimeZone = '${tz}'`);
      try {
        return (await db.query<{ young: boolean; old: boolean }>(`WITH c AS (SELECT w FROM work_claims w WHERE w.id = $1::uuid)
          SELECT ob1_work_claim_lease_waits(jsonb_populate_record(c.w, '{"claimed_at": "2026-03-01T00:00:00Z", "renewed_at": "2026-03-08T00:00:00Z", "expires_at": "2026-03-15T00:00:00Z"}'), '2026-03-07 20:30:00+00', '2026-03-08 20:00:00+00') AS young,
                 ob1_work_claim_lease_waits(jsonb_populate_record(c.w, '{"claimed_at": "2026-03-01T00:00:00Z", "renewed_at": "2026-03-08T00:00:00Z", "expires_at": "2026-03-15T00:00:00Z"}'), '2026-03-07 19:30:00+00', '2026-03-08 20:00:00+00') AS old FROM c`, [week.claim!.id])).rows[0];
      } finally { await db.exec(`RESET TimeZone`); }
    };
    const utc = await zoned("UTC"), ny = await zoned("America/New_York");
    const vol = (await db.query<{ v: string }>(`SELECT provolatile AS v FROM pg_proc WHERE proname = 'ob1_work_claim_lease_waits'`)).rows[0].v;
    await db.query(`UPDATE work_claims SET expires_at = renewed_at + interval '7 days' WHERE id = $1::uuid`, [week.claim!.id]);
    const s7 = await stamp(week.claim!.id, "work", A, week.token), s7b = await stamp(week.claim!.id, "work", A, week.token);
    const m1 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "kept" });
    await db.query(`SELECT renew_work_claim($1::uuid, $2, 604800, $3::jsonb)`, [short.claim!.id, short.token, A]);
    await age(short.claim!.id);
    const m2 = await waitingOf(short.claim!.id), m3 = await stamp(short.claim!.id, "maintainer", A, short.token, { note: "kept" });
    await stamp(short.claim!.id, "work", A, short.token);
    assert(utc.young === false && utc.old === true && ny.young === false && ny.old === true && vol === "s",
      `a day is 24 hours under UTC and under a zone whose clocks went forward that day: a stamp 23.5 hours old stands, one 24.5 is read over; the helper is STABLE (${JSON.stringify([utc, ny])}, ${vol})`);
    assert(said(fresh) === "work/stamp" && said(nearDay) === "work/stamp" && said(over) === "maintainer/lease over work" && over.since === null && over.by === null && said(aged) === "maintainer/lease over work"
        && said(dayLease) === "work/stamp" && s7.outcome === "stamped" && said(s7.waiting) === "work/stamp" && s7b.outcome === "unchanged"
        && m1.outcome === "stamped" && said(m2) === `maintainer/stamp "kept"` && m3.outcome === "unchanged" && (await stamps(week.claim!.id)) === "work,work",
      `a work stamp stands over a week's lease set after it, for a day; past the day the lease is read over it, the stamp kept beneath and no time given; a day's lease is not; work said again is written and read, and then unchanged; a maintainer stamp two days old is never read over (${said(fresh)}, ${said(nearDay)}, ${said(over)}, ${said(aged)} | ${said(dayLease)} | ${s7.outcome}, ${s7b.outcome} | ${said(m2)}, ${m3.outcome})`);

    // Only the holder says so: another key with the token, the key with another claim's token, and no token are refused, nothing written.
    const n1 = await stamp(week.claim!.id, "maintainer", B, week.token), n2 = await stamp(week.claim!.id, "maintainer", A, short.token), n3 = await stamp(week.claim!.id, "maintainer", A, null);
    const n4 = await stamp(week.claim!.id, "maintainer", OP, null), n5 = await stamp("00000000-0000-4000-8000-000000000000", "work", A, week.token), n6 = await stamp(null, "work", A, week.token);
    assert([n1, n2, n3, n4].every((n) => n.outcome === "refused" && n.code === "CLAIM_NOT_YOURS" && said(n.waiting) === "work/stamp") && !/\[143\] b/.test(n1.message ?? "")
        && n5.code === "CLAIM_NOT_FOUND" && n6.code === "CLAIM_NOT_FOUND" && n5.waiting === null && (await stamps(week.claim!.id)) === "work,work",
      `another key with the token, the key with another claim's token, no token and an operator are each refused CLAIM_NOT_YOURS for a holder's state, a claim that is not there CLAIM_NOT_FOUND, and nothing is written (${[n1, n2, n3, n4, n5, n6].map((n) => n.code).join(", ")})`);

    // Behind: a piece alone is of the claim's own ticket; another ticket, whole or a piece; cleared by a stamp without one.
    const p2 = await claim("SMD-8805", A, "PR 2");
    const b1 = await stamp(p2.claim!.id, "maintainer", A, p2.token, { piece: " PR  1 " });
    const b2 = await stamp(p2.claim!.id, "maintainer", A, p2.token, { issue: "smd-8801" });
    const b3 = await stamp(p2.claim!.id, "maintainer", A, p2.token, { issue: "SMD-8801", piece: "PR 3a" });
    const b4 = await stamp(p2.claim!.id, "maintainer", A, p2.token);
    assert([b1, b2, b3, b4].map((b) => `${b.outcome}: ${said(b.waiting)}`).join(" | ")
        === "stamped: maintainer/stamp behind SMD-8805 PR 1 | stamped: maintainer/stamp behind SMD-8801 | stamped: maintainer/stamp behind SMD-8801 PR 3a | stamped: maintainer/stamp",
      `a claim waits behind a piece of its own ticket, another ticket, or a piece of one, the key cleaned as a claim's is, and a stamp naming none waits behind nothing (${[b1, b2, b3, b4].map((b) => said(b.waiting)).join(" | ")})`);

    // A caller who is not the holder is answered, not raised at, whatever it names as behind: the claim's own piece too.
    const q1 = await stamp(p2.claim!.id, "maintainer", B, p2.token, { piece: "PR 2" }), q2 = await stamp(p2.claim!.id, "maintainer", A, null, { issue: "SMD-8805" });
    assert(q1.code === "CLAIM_NOT_YOURS" && q2.code === "CLAIM_NOT_YOURS", `a caller who is not the holder, naming the claim's own work as behind, is refused CLAIM_NOT_YOURS, not raised at (${q1.code ?? q1.outcome}, ${q2.code ?? q2.outcome})`);

    // A holder whose key was reclassified ingested after it claimed still stamps, its kind kept on the row.
    await db.query(`UPDATE ob1_agents SET kind = 'ingested' WHERE canonical_agent_id = $1::uuid`, [AG_ID]);
    const ing = await stamp(p2.claim!.id, "maintainer", A, p2.token, { note: "reclassified" });
    await db.query(`UPDATE ob1_agents SET kind = 'agent' WHERE canonical_agent_id = $1::uuid`, [AG_ID]);
    const ingBack = await stamp(p2.claim!.id, "maintainer", A, p2.token);
    assert(ing.outcome === "stamped" && ing.waiting!.by_kind === "ingested" && ingBack.outcome === "stamped", `a holder whose key is now ingested stamps its claim, as it may renew it, the kind kept on the stamp (${ing.outcome}, ${ing.waiting?.by_kind})`);

    // What raises: a state outside the four, a behind on work, a claim behind its own work (its piece in another case, its whole ticket, any piece from a whole-ticket claim), a blank piece, a note too long, a malformed token.
    const whole = await claim("SMD-8806", A);
    const bad = [
      await stamp(p2.claim!.id, "done", A, p2.token), await stamp(p2.claim!.id, null, A, p2.token),
      await stamp(p2.claim!.id, "work", A, p2.token, { piece: "PR 1" }), await stamp(p2.claim!.id, "parked", OP, null, { issue: "SMD-8801" }),
      await stamp(p2.claim!.id, "maintainer", A, p2.token, { piece: "Pr 2" }), await stamp(p2.claim!.id, "maintainer", A, p2.token, { issue: "SMD-8805" }),
      await stamp(whole.claim!.id, "maintainer", A, whole.token, { piece: "PR 1" }),
      await stamp(p2.claim!.id, "maintainer", A, p2.token, { piece: " \t " }), await stamp(p2.claim!.id, "maintainer", A, p2.token, { issue: "not a key" }),
      await stamp(p2.claim!.id, "maintainer", A, p2.token, { note: "x".repeat(501) }), await stamp(p2.claim!.id, "maintainer", A, "wc_short"),
    ].map((r) => r.outcome);
    const want = [/^raised: not a state: 'done'/, /^raised: not a state: ''/, /^raised: only a claim waiting on the maintainer waits behind other work; the state given is work/, /the state given is parked/,
      /^raised: a claim cannot wait behind its own work: on SMD-8805/, /cannot wait behind its own work/, /cannot wait behind its own work: on SMD-8806/,
      /a piece to wait behind was given but is blank/, /^raised: not a ticket key/, /a note is at most 500 characters/, /^raised: not a claim token/];
    assert(bad.length === want.length && bad.every((m, i) => want[i].test(m)) && (await stamps(p2.claim!.id)) === "maintainer,maintainer,maintainer,maintainer,maintainer,maintainer" && (await stamps(whole.claim!.id)) === "",
      `a state outside the four, a behind on any state but maintainer, a claim behind its own work, a blank piece, a key that is none, a note past 500 and a malformed token each raise, and nothing is written (${bad.map((m, i) => want[i].test(m) ? "ok" : m.slice(0, 70)).join(", ")})`);

    // The operator parks: by its agent id alone. An agent, the holder and the operator's name alone are refused.
    const o1 = await stamp(p2.claim!.id, "parked", A, p2.token), o2 = await stamp(p2.claim!.id, "parked", OP_BY_NAME, null), o3 = await stamp(p2.claim!.id, "lifted", B, null);
    const park = await stamp(p2.claim!.id, "parked", OP, null, { note: "after the release" });
    assert([o1, o2, o3].every((o) => o.outcome === "refused" && o.code === "NOT_OPERATOR") && /\[143\] a is agent/.test(o1.message ?? "") && /named by its name alone/.test(o2.message ?? "")
        && park.outcome === "stamped" && said(park.waiting) === `parked/stamp "after the release" over maintainer` && park.waiting!.by === "[143] op" && park.waiting!.by_kind === "operator",
      `the holder, an operator's name alone and another agent are each refused NOT_OPERATOR, and the operator's key by its agent id parks the claim, the holder's stamp kept beneath (${[o1, o2, o3].map((o) => o.code).join(", ")}; ${said(park.waiting)})`);

    // A park stands over the holder's stamps: they are written and read beneath it, and show again once lifted. A park said again and a lift with nothing parked write nothing.
    const under = await stamp(p2.claim!.id, "work", A, p2.token);
    const again = await stamp(p2.claim!.id, "parked", OP, null, { note: "after the release" }), renote = await stamp(p2.claim!.id, "parked", OP, null, { note: "after the cut" });
    const lift = await stamp(p2.claim!.id, "lifted", OP, null), liftAgain = await stamp(p2.claim!.id, "lifted", OP, null, { note: "again" }), liftNone = await stamp(whole.claim!.id, "lifted", OP, null);
    assert(under.outcome === "stamped" && said(under.waiting) === `parked/stamp "after the release" over work` && again.outcome === "unchanged" && renote.outcome === "stamped"
        && lift.outcome === "stamped" && said(lift.waiting) === "work/stamp" && lift.waiting!.by === "[143] a" && liftAgain.outcome === "unchanged" && liftNone.outcome === "unchanged"
        && said(liftNone.waiting) === "null/unknown" && (await stamps(whole.claim!.id)) === "" && (await stamps(p2.claim!.id)) === "maintainer,maintainer,maintainer,maintainer,maintainer,maintainer,parked,work,parked,lifted",
      `a holder's stamp under a park is kept beneath it, the claim still parked; lifted, the claim is in work by the holder's stamp; a park said again and a lift with no park standing write nothing (${said(under.waiting)} → ${said(lift.waiting)}; ${await stamps(p2.claim!.id)})`);

    // An ended claim takes no stamp, the holder's or the operator's; its stamps stay and are still read. A lapsed claim not yet released takes one, and stays lapsed.
    await db.query(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb)`, [p2.claim!.id, p2.token, A]);
    const e1 = await stamp(p2.claim!.id, "maintainer", A, p2.token), e2 = await stamp(p2.claim!.id, "parked", OP, null), e3 = await stamp(p2.claim!.id, "maintainer", A, p2.token, { piece: "PR 2" });
    const l1 = await stamp(gone.claim!.id, "maintainer", A, gone.token);
    assert(e1.code === "CLAIM_RELEASED" && e2.code === "CLAIM_RELEASED" && e3.code === "CLAIM_RELEASED" && /an ended claim takes no stamp/.test(e1.message ?? "") && said(e1.waiting) === "work/stamp"
        && l1.outcome === "stamped" && l1.claim!.state === "lapsed" && said(l1.waiting) === "maintainer/stamp",
      `an ended claim takes no stamp and keeps the ones it has; a lapsed claim not yet released takes one and is not revived by it (${e1.code}, ${e2.code}; ${l1.outcome}, ${l1.claim?.state})`);

    // A row written directly: the guard holds an ended claim, a claim that is not there, an operator's state under an agent's id; every UPDATE, DELETE and TRUNCATE; the checks hold the rest.
    const ins = (claimId: string, state: string, agent: string | null, extra = "NULL, NULL") =>
      raised(`INSERT INTO work_claim_waits (claim_id, state, behind_issue, behind_piece, stamped_at, stamped_by, stamped_by_agent_id) VALUES ($1::uuid, $2, ${extra}, now(), 'direct', $3::uuid)`, [claimId, state, agent]);
    const direct = [await ins(p2.claim!.id, "work", null), await ins("00000000-0000-4000-8000-000000000000", "work", null), await ins(whole.claim!.id, "parked", AG_ID), await ins(whole.claim!.id, "parked", null),
      await ins(whole.claim!.id, "waiting", null), await ins(whole.claim!.id, "work", null, "'SMD-8801', NULL"), await ins(whole.claim!.id, "maintainer", null, "NULL, 'PR 1'"), await ins(whole.claim!.id, "maintainer", null, "'smd-8801', NULL"),
      await raised(`UPDATE work_claim_waits SET note = 'edited' WHERE claim_id = $1::uuid`, [short.claim!.id]), await raised(`DELETE FROM work_claim_waits WHERE claim_id = $1::uuid`, [short.claim!.id]),
      await raised(`TRUNCATE work_claim_waits`)];
    const wantDirect = [/has ended, or there is none/, /has ended, or there is none/, /is no key the registry classifies operator/, /stamped_by_agent_id \(none\) is no key the registry classifies operator/, /work_claim_waits_state/, /work_claim_waits_behind_state/,
      /work_claim_waits_behind_piece/, /work_claim_waits_behind_issue/, /work_claim_waits is history: UPDATE refused/, /work_claim_waits is history: DELETE refused/, /work_claim_waits is history: TRUNCATE refused/];
    assert(direct.every((m, i) => wantDirect[i].test(m)) && (await stamps(short.claim!.id)) === "maintainer,maintainer,work,maintainer,work" && (await stamps(whole.claim!.id)) === "",
      `a row written directly is refused on an ended or absent claim, an operator's state without an operator's id, and by each check; no stamp is changed, deleted or truncated (${direct.map((m, i) => wantDirect[i].test(m) ? "ok" : m.slice(0, 60)).join(", ")})`);

    // A re-apply keeps every stamp and every read. It puts 158's own writer back, which the last row asks; the restore below puts the shipped one back.
    const all = async () => JSON.stringify((await db.query(`SELECT w.id, w.claim_id, w.state, w.note, w.stamped_at FROM work_claim_waits w JOIN work_claims c ON c.id = w.claim_id WHERE c.issue LIKE 'SMD-880%' ORDER BY w.id`)).rows);
    const kept = await all(), read = said(await waitingOf(short.claim!.id));
    const writerSrc = async () => String((await db.query<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE proname = 'set_work_claim_waiting'`)).rows[0].s);
    const shippedWriter = await writerSrc();
    await reapply(file.slice(0, 4));
    const reappliedWriter = await writerSrc();
    assert((await all()) === kept && said(await waitingOf(short.claim!.id)) === read && (await stamp(short.claim!.id, "work", A, short.token)).outcome === "unchanged",
      `a re-apply keeps every stamp, and the reads and the writer answer as before (${JSON.parse(kept).length} stamps)`);
    const restored = await restoreShipped("set_work_claim_waiting");
    assert(reappliedWriter !== shippedWriter && (await writerSrc()) === shippedWriter && (await stamp(short.claim!.id, "work", A, short.token)).outcome === "unchanged" && (await all()) === kept,
      `158 re-applied is put right by the restore: 158's writer replaced by the shipped one, every stamp kept (${restored})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    // The shipped writer for the sections after, had the section thrown before its own restore.
    await restoreShipped("set_work_claim_waiting");
    // A stamp goes with its claim's row, and no other way: the delete below is the cascade the guard admits.
    const n = async () => Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM work_claim_waits`)).rows[0].n);
    const had = await n().catch(() => -1);
    const gone = await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'SMD-880%'`).then(() => "", (e: Error) => e.message);
    assert(had > 0 && gone === "" && (await n().catch(() => -1)) === 0, `the stamps go with their claims' rows when the owner deletes those, and no stamp is left (${had} before; ${gone.slice(0, 80) || "deleted"})`);
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[143]%'`).catch(() => {});
  }
}

console.log("\n[144] Migration 159: the review list — review_list reads the live claims, each with its state: the claims waiting on the maintainer ranked, by a stamp or read from the lease; a claim of unknown state listed after them, unranked, the oldest first; a claim in work and a parked one left out and counted; the ranked order by the ticket's counted level, a row past the rise age, SMD-4589's key from what the ticket gates and from a piece queued behind, a stamped row before one read from its lease, the longer wait and the older claim; a row placed after its front, a chain followed 10 links, a ring and a front not on the list ranked on their own; the limit, the rise age and the weights checked; a role that may not read the claims refused by the table's name; nothing redefined; a re-apply a no-op (SMD-4596)");
{
  type W = { state: string | null; source: string; since: string | null; note: string | null; behind: { issue: string; piece: string | null } | null };
  type Item = {
    rank: number | null; id: string; issue: string; piece: string | null; holder: string; holder_kind: string | null; label: string | null; claimed_at: string; expires_at: string;
    waiting: W; level: number; level_term: { term: string; value: number; level?: number; maker?: string }; effective: number | null; gates: { key: string; piece: string | null; level: number; due: string | null; from: string } | null;
    waited_s: number | null; risen: boolean; behind: { issue: string; piece: string | null; front: string | null; ring: boolean; deep: boolean } | null; queued: number; size: string | null;
  };
  type List = { items: Item[]; total: number; ranked: number; unknown: number; left_out: { in_work: number; parked: number }; rise_hours: number | null; weights: unknown; now: string };
  type Held = { id: string; token: string };
  const file = files.find((f) => /^\d{3}_review_list\.sql$/.test(f)) ?? "no NNN_review_list.sql";
  await reapply(file.slice(0, 4));
  await restoreShipped("claim_work");
  const OP_ID = "5c1d2e3f-4a5b-4c6d-8e7f-8091a2b3c4d5", AG_ID = "31e0f1d2-b3a4-4958-8766-594a3b2c1d0e";
  await db.query(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ($1::uuid, '[144] op', 'operator'), ($2::uuid, '[144] a', 'agent')`, [OP_ID, AG_ID]);
  const A = JSON.stringify({ name: "[144] a", agent_id: AG_ID }), OP = JSON.stringify({ name: "[144] op", agent_id: OP_ID });
  const WEEK = 604800, SHORT = 14400;
  const pause = () => new Promise((r) => setTimeout(r, 4));
  const claim = async (issue: string, piece: string | null = null, lease = WEEK): Promise<Held> => {
    const r = (await db.query<{ r: { outcome: string; code: string | null; claim: { id: string } | null; token: string | null } }>(`SELECT claim_work($1, $2, NULL, $3, NULL, $4::jsonb) AS r`, [issue, piece, lease, A])).rows[0].r;
    if (r.outcome !== "claimed" || !r.claim || !r.token) throw new Error(`claim of ${issue} ${piece ?? ""}: ${r.outcome} ${r.code ?? ""}`);
    await pause();
    return { id: r.claim.id, token: r.token };
  };
  // A stamp through the one writer; the holder's states with the claim's token, the operator's with none. Answers the stamp's time.
  const stamp = async (c: Held, state: string, o: { issue?: string; piece?: string; note?: string } = {}): Promise<string> => {
    const ops = state === "parked" || state === "lifted";
    const r = (await db.query<{ r: { outcome: string; code: string | null; waiting: W | null } }>(`SELECT set_work_claim_waiting($1::uuid, $2, $3, $4, $5, $6, $7::jsonb) AS r`,
      [c.id, state, ops ? null : c.token, o.issue ?? null, o.piece ?? null, o.note ?? null, ops ? OP : A])).rows[0].r;
    if (r.outcome !== "stamped" || !r.waiting?.since) throw new Error(`stamp ${state}: ${r.outcome} ${r.code ?? ""}`);
    await pause();
    return r.waiting.since;
  };
  const ticket = async (issue: string, links: [string, string][] = []) => {
    const content = `${issue} — [144] ${issue}\nbody`;
    let id = "";
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: "[144] op" })]);
      id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content, metadata) VALUES ($1, $2::jsonb) RETURNING id`,
        [content, JSON.stringify({ source: "linear", issue, status: "backlog", status_type: "backlog", project: "Review [144]", labels: [], linear_updated_at: "2027-03-01T00:00:00Z" })])).rows[0].id;
    });
    await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'text/markdown')`, [id, issue, content]);
    if (links.length) await db.query(`SELECT record_source_links($1::uuid, 'linear', $2::text::jsonb)`, [id, JSON.stringify(links.map(([relation, target]) => ({ relation, target })))]);
  };
  const blocks = (...targets: string[]): [string, string][] => targets.map((t) => ["blocks", t]);
  const put = (issue: string, level: number, due: string | null = null) =>
    db.query(`SELECT assert_priority('ticket', $1, $2::int, $3::timestamptz, NULL, NULL, NULL, NULL, false, $4::jsonb)`, [issue, level, due, JSON.stringify({ name: "[144] op", scope: "write" })]);
  // The list, each argument given by name only when the row gives it: the rest are the function's defaults.
  const call = (o: { limit?: number | null; rise?: number | string | null; weights?: unknown; now?: string | null }) => {
    const args: string[] = [], params: unknown[] = [];
    const add = (name: string, cast: string, v: unknown) => { params.push(v); args.push(`${name} => $${params.length}::${cast}`); };
    if ("limit" in o) add("p_limit", "int", o.limit);
    if ("rise" in o) add("p_rise_hours", "numeric", o.rise);
    if ("weights" in o) add("p_weights", "text::jsonb", o.weights === null ? null : JSON.stringify(o.weights));
    if ("now" in o) add("p_now", "timestamptz", o.now);
    return db.query<{ r: List }>(`SELECT review_list(${args.join(", ")}) AS r`, params);
  };
  const list = async (o: Parameters<typeof call>[0] = {}): Promise<List> => (await call(o)).rows[0].r;
  // A refused call, as its SQLSTATE and first line; "listed" when it answers.
  const refused = async (o: Parameters<typeof call>[0]) => { try { await call(o); return "listed"; } catch (e) { return `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; } };
  const name = (i: Item) => `${i.issue}${i.piece === null ? "" : `/${i.piece}`}`;
  const rows = (l: List) => l.items.map((i) => `${i.rank ?? "-"}:${name(i)}`).join(" ");
  const counts = (l: List) => `${l.total}=${l.ranked}+${l.unknown} out ${l.left_out.in_work}/${l.left_out.parked}`;
  const of = (l: List, issue: string, piece: string | null = null) => l.items.find((i) => i.issue === issue && i.piece === piece)!;
  const gate = (i: Item) => i.gates === null ? "none" : `${i.gates.from}:${i.gates.key}${i.gates.piece === null ? "" : `/${i.gates.piece}`}@${i.gates.level}${i.gates.due === null ? "" : " due"}`;
  const after = (iso: string, hours: number, ms = 0) => new Date(Date.parse(iso) + hours * 3_600_000 + ms).toISOString();
  const clear = () => db.exec(`DELETE FROM work_claims WHERE issue LIKE 'RV%'`);
  try {
    // The shape: one review_list, plpgsql and STABLE, under its four arguments; the file defines nothing else.
    const fn = (await db.query<{ a: string; l: string; v: string; c: string | null; src: string }>(
      `SELECT pg_get_function_identity_arguments(p.oid) AS a, l.lanname AS l, p.provolatile::text AS v, obj_description(p.oid, 'pg_proc') AS c, p.prosrc AS src
         FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang WHERE s.nspname = 'public' AND p.proname = 'review_list'`)).rows;
    assert(fn.length === 1 && fn[0].a === "p_limit integer, p_rise_hours numeric, p_weights jsonb, p_now timestamp with time zone" && fn[0].l === "plpgsql" && fn[0].v === "s"
        && /Migration \d{3} \/ SMD-4596/.test(fn[0].c ?? "") && definedIn(file).join(",") === "review_list",
      `one review_list (plpgsql, STABLE, limit, rise age, weights, clock) with its comment; the file defines nothing else (${fn.length}; ${fn[0]?.a}; ${definedIn(file).join(",")})`);
    // The size: no row states one, and the order term and the field are there for the ticket that will.
    assert(/NULL::text AS size/.test(fn[0].src) && /CASE p\.size WHEN 'small' THEN 0 WHEN 'large' THEN 2 ELSE 1 END/.test(fn[0].src),
      `the size is NULL for every row, read by an order term that puts a small change first and a large one last once a size is stated`);

    // A claim an earlier section left standing would be a row of this list, which reads every live claim: each is ended here, by the
    // tables' owner, as test-rest-sql ends its own. This section is the suite's last.
    const ended = (await db.query(`UPDATE work_claims SET released_at = clock_timestamp(), released_by = '[144]', release_reason = '[144] reads every live claim' WHERE released_at IS NULL RETURNING id`)).rows.length;
    const stray = Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM work_claims WHERE released_at IS NULL`)).rows[0].n);
    const empty = await list();
    assert(stray === 0 && rows(empty) === "" && counts(empty) === "0=0+0 out 0/0" && Number(empty.rise_hours) === 24 && empty.weights === null && typeof empty.now === "string",
      `a brain with no live claim answers an empty list: no row, every count 0, the rise age 24 hours, no weights (${ended} left by earlier sections ended, ${stray} standing; ${JSON.stringify(empty).slice(0, 160)})`);

    // --- The ticket's first Verify point. Three claims in different states: two wait on the maintainer and are listed in the stated order, the High ticket
    // before the Low one that has waited longer and whose key sorts first; the one in work is left out and counted.
    await ticket("RVA-1"); await put("RVA-1", 1); await ticket("RVA-2"); await put("RVA-2", 3); await ticket("RVA-3"); await put("RVA-3", 5);
    const a1 = await claim("RVA-1"), a2 = await claim("RVA-2"), a3 = await claim("RVA-3");
    await stamp(a1, "maintainer", { note: "green: the word to merge" }); await stamp(a2, "maintainer"); await stamp(a3, "work");
    const v1 = await list();
    assert(rows(v1) === "1:RVA-2 2:RVA-1" && counts(v1) === "2=2+0 out 1/0" && v1.items.every((i) => i.waiting.state === "maintainer" && i.waiting.source === "stamp"),
      `three claims in three states: the two waiting on the maintainer are listed, the higher level first, and the one in work is left out and counted (${rows(v1)}; ${counts(v1)})`);
    assert(of(v1, "RVA-2").level === 3 && of(v1, "RVA-2").level_term.term === "level" && of(v1, "RVA-2").level_term.level === 3 && of(v1, "RVA-2").level_term.maker === "[144] op" && of(v1, "RVA-1").level === 1 && Number(of(v1, "RVA-2").effective) >= 3,
      `the level: a High ticket's claim stands above a Low one's that has waited longer, each row naming its level and the term that gave it (${v1.items.map((i) => `${i.issue} ${i.level} ${i.level_term.term}`).join(", ")})`);
    const i1 = of(v1, "RVA-1");
    assert(i1.id === a1.id && i1.piece === null && i1.holder === "[144] a" && i1.holder_kind === "agent" && i1.label === null && !Number.isNaN(Date.parse(i1.claimed_at)) && Date.parse(i1.expires_at) > Date.parse(i1.claimed_at)
        && i1.waiting.note === "green: the word to merge" && i1.waited_s !== null && i1.waited_s >= 0 && i1.waited_s < 600 && i1.risen === false && i1.behind === null && i1.queued === 0 && i1.size === null && i1.gates === null,
      `a row carries its claim, the reader's state whole with its note, the wait in seconds, and no front, queue, key or size where it has none (${JSON.stringify(i1).slice(0, 200)})`);

    // --- The second Verify point. An unstamped claim is listed with where its state came from, never as a stamp: under a week's lease, ranked and read
    // from the lease; under a short one, unknown, after the ranked rows. A ticket the brain does not hold counts the unknown weight, between High and Low.
    const a4 = await claim("RVA-4"), a5 = await claim("RVA-5", null, SHORT);
    const v2 = await list();
    const l4 = of(v2, "RVA-4"), u5 = of(v2, "RVA-5");
    assert(rows(v2) === "1:RVA-2 2:RVA-4 3:RVA-1 -:RVA-5" && counts(v2) === "4=3+1 out 1/0"
        && l4.id === a4.id && l4.waiting.state === "maintainer" && l4.waiting.source === "lease" && l4.waiting.since === null && l4.waited_s === null && l4.risen === false
        && u5.id === a5.id && u5.waiting.state === null && u5.waiting.source === "unknown" && u5.rank === null && u5.waited_s === null && u5.risen === false && u5.gates === null,
      `an unstamped claim is listed with its source, never a stamp: a week's lease read as waiting and ranked, with no wait and not risen; a short one unknown, unranked, after the ranked rows (${rows(v2)}; ${l4.waiting.source}, ${u5.waiting.source})`);
    assert(l4.level === 2 && l4.level_term.term === "unknown" && Number(l4.level_term.value) === 2 && u5.level === 2 && u5.level_term.term === "unknown",
      `a ticket the brain does not hold counts the unknown weight, as the agenda counts one (${l4.level} ${l4.level_term.term}; ${u5.level} ${u5.level_term.term})`);
    // The weights a call gives are the agenda's: the unknown weight raised to 4 puts the unheld ticket's row first; they are echoed; a bad one is 122's refusal.
    const vw = await list({ weights: { unknown: 4 } });
    const badWeight = await refused({ weights: { nope: 1 } }), badWeights = await refused({ weights: [1] });
    assert(rows(vw) === "1:RVA-4 2:RVA-2 3:RVA-1 -:RVA-5" && of(vw, "RVA-4").level === 4 && JSON.stringify(vw.weights) === `{"unknown":4}` && /^22023: not a weight: nope/.test(badWeight) && /^22023: /.test(badWeights),
      `a call's weights are read as the agenda reads them and echoed: unknown at 4 puts the unheld ticket's row above a High; a name that is no weight is refused (${rows(vw)}; ${badWeight.slice(0, 60)})`);
    await clear();

    // --- The rise age. RVB-1 and RVB-2 are Medium; RVB-2 blocks a High, so its key puts it first. RVB-1 was stamped first: past the rise age alone, it
    // rises above the key. RVB-3 is read from its lease, the oldest claim of the three: it never rises.
    await ticket("RVB-9"); await put("RVB-9", 3); await ticket("RVB-1"); await put("RVB-1", 2); await ticket("RVB-2", blocks("RVB-9")); await put("RVB-2", 2);
    await ticket("RVB-3"); await put("RVB-3", 2);
    const b3 = await claim("RVB-3"), b1 = await claim("RVB-1"), b2 = await claim("RVB-2");
    const s1 = await stamp(b1, "maintainer"), s2 = await stamp(b2, "maintainer");
    const gap = Date.parse(s2) - Date.parse(s1);
    const risen = (l: List) => l.items.map((i) => `${i.issue}${i.risen ? "^" : ""}`).join(" ");
    const r0 = await list({ now: after(s2, 1) }), rMid = await list({ now: after(s1, 24, Math.ceil(gap / 2)) }), rBoth = await list({ now: after(s2, 48, 1) });
    assert(gap >= 2 && risen(r0) === "RVB-2 RVB-1 RVB-3" && risen(rMid) === "RVB-1^ RVB-2 RVB-3" && risen(rBoth) === "RVB-2^ RVB-1^ RVB-3" && Number(rMid.rise_hours) === 24,
      `a row past the rise age rises to the top of its level, above a row whose key is better; with both past it the key decides again (an hour on: ${risen(r0)}; one past 24 hours: ${risen(rMid)}; both: ${risen(rBoth)})`);
    assert(of(rBoth, "RVB-3").risen === false && of(rBoth, "RVB-3").waiting.source === "lease" && of(rBoth, "RVB-3").id === b3.id && rows(rBoth) === "1:RVB-2 2:RVB-1 3:RVB-3",
      `a row read from its lease never rises, however old its claim: two days on it stands below both stamped rows, not risen (${risen(rBoth)})`);
    const w48 = of(rBoth, "RVB-2").waited_s ?? -1;
    assert(w48 >= 172_800 && w48 < 172_860 && Number.isInteger(w48), `a stamped row's wait is the whole seconds from its stamp to the clock (${w48} two days on)`);
    const rZero = await list({ rise: 0, now: after(s2, 0, 50) }), rNone = await list({ rise: null, now: after(s2, 48) }), rLong = await list({ rise: 8760, now: after(s2, 48) }), rHalf = await list({ rise: 0.5, now: after(s2, 1) });
    assert(risen(rZero) === "RVB-2^ RVB-1^ RVB-3" && Number(rZero.rise_hours) === 0 && risen(rNone) === "RVB-2 RVB-1 RVB-3" && rNone.rise_hours === null && risen(rLong) === "RVB-2 RVB-1 RVB-3" && Number(rLong.rise_hours) === 8760
        && risen(rHalf) === "RVB-2^ RVB-1^ RVB-3",
      `the rise age is the call's: 0 rises every stamped row and no lease-read one, NULL rises none, a year none yet, half an hour both after an hour; each echoed as applied (0: ${risen(rZero)}; NULL: ${risen(rNone)} ${rNone.rise_hours}; 8760: ${risen(rLong)})`);
    const badRise = [await refused({ rise: -1 }), await refused({ rise: 8760.5 }), await refused({ rise: "NaN" })];
    assert(badRise.every((m) => /^22023: a review list's rise age is 0 to 8760 hours, or NULL for no rise/.test(m)), `a rise age below 0, above 8760 or not a number is refused (${badRise.map((m) => m.slice(0, 40)).join(" | ")})`);
    await clear();

    // --- The key, from what the ticket gates. Four Medium tickets, stamped in key order, so the wait alone would list 1, 2, 3, 4. RVC-2 blocks a High;
    // RVC-3 a High with a due time; RVC-4 an Urgent. The higher gated level first, then the sooner due time, then the row that gates nothing.
    await ticket("RVC-7"); await put("RVC-7", 4); await ticket("RVC-8"); await put("RVC-8", 3); await ticket("RVC-9"); await put("RVC-9", 3, "2031-01-01T00:00:00Z");
    await ticket("RVC-1"); await ticket("RVC-2", blocks("RVC-8")); await ticket("RVC-3", blocks("RVC-9")); await ticket("RVC-4", blocks("RVC-7"));
    for (const k of ["RVC-1", "RVC-2", "RVC-3", "RVC-4"]) { await put(k, 2); await stamp(await claim(k), "maintainer"); }
    const k1 = await list();
    assert(rows(k1) === "1:RVC-4 2:RVC-3 3:RVC-2 4:RVC-1" && k1.items.map(gate).join(" ") === "gated:RVC-7@4 gated:RVC-9@3 due gated:RVC-8@3 none",
      `the key from what the ticket gates: the higher gated level first, then the sooner gated due time, then the row that gates nothing, each row naming the item read (${rows(k1)}; ${k1.items.map(gate).join(" ")})`);
    await clear();

    // --- The key, from a piece queued behind. RVD-1 and RVD-2 are Medium and gate nothing; RVD-1 has waited longer. RVD-3, a High, waits behind RVD-2:
    // RVD-2 takes the key from it and stands first, and RVD-3 follows its front, above the Medium row its own level would put it over anyway.
    await ticket("RVD-1"); await put("RVD-1", 2); await ticket("RVD-2"); await put("RVD-2", 2); await ticket("RVD-3"); await put("RVD-3", 3);
    const d1 = await claim("RVD-1"), d2 = await claim("RVD-2"), d3 = await claim("RVD-3");
    await stamp(d1, "maintainer"); await stamp(d2, "maintainer"); await stamp(d3, "maintainer", { issue: "RVD-2" });
    const q1 = await list();
    const qf = of(q1, "RVD-2"), qb = of(q1, "RVD-3");
    assert(rows(q1) === "1:RVD-2 2:RVD-3 3:RVD-1" && gate(qf) === "queued:RVD-3@3" && qf.queued === 1 && gate(of(q1, "RVD-1")) === "none"
        && qb.behind?.issue === "RVD-2" && qb.behind.piece === null && qb.behind.front === d2.id && qb.behind.ring === false && qb.behind.deep === false && qb.queued === 0,
      `the key from a piece queued behind: a row takes the level of the ticket of the row that waits behind it, names it, and counts it queued; the row behind names its front (${rows(q1)}; ${gate(qf)}; queued ${qf.queued}; front ${qb.behind?.front === d2.id})`);
    await clear();

    // --- A stamped row before one read from its lease; the longer wait; the older claim. Six tickets the brain does not hold, one level. The claims
    // read from their leases are the oldest and their keys sort first; each pair is made in the order its keys would undo.
    const e2 = await claim("RVE-2"), e1 = await claim("RVE-1"), e6 = await claim("RVE-6", null, SHORT), e5 = await claim("RVE-5", null, SHORT), e3 = await claim("RVE-3"), e4 = await claim("RVE-4");
    await stamp(e4, "maintainer"); await stamp(e3, "maintainer");
    const o1 = await list();
    assert(rows(o1).startsWith("1:RVE-4 2:RVE-3 3:") && o1.items.slice(0, 2).every((i) => i.waiting.source === "stamp") && o1.items.slice(2, 4).every((i) => i.waiting.source === "lease"),
      `a stamped row stands before one read from its lease, though the lease-read claims are older and their keys sort first (${rows(o1)})`);
    assert(rows(o1).startsWith("1:RVE-4 2:RVE-3 ") && (of(o1, "RVE-4").waited_s ?? 0) >= (of(o1, "RVE-3").waited_s ?? 0) && Date.parse(of(o1, "RVE-4").waiting.since!) < Date.parse(of(o1, "RVE-3").waiting.since!),
      `among stamped rows the longer wait is first, against the keys' order (${rows(o1)})`);
    assert(/ 3:RVE-2 4:RVE-1 /.test(rows(o1)) && Date.parse(of(o1, "RVE-2").claimed_at) < Date.parse(of(o1, "RVE-1").claimed_at) && of(o1, "RVE-2").id === e2.id && of(o1, "RVE-1").id === e1.id,
      `among rows read from their leases the older claim is first, against the keys' order (${rows(o1)})`);
    assert(rows(o1) === "1:RVE-4 2:RVE-3 3:RVE-2 4:RVE-1 -:RVE-6 -:RVE-5" && counts(o1) === "6=4+2 out 0/0" && of(o1, "RVE-6").id === e6.id && of(o1, "RVE-5").id === e5.id,
      `the rows of unknown state follow the ranked ones, the oldest claim first, against the keys' order (${rows(o1)}; ${counts(o1)})`);
    // The limit cuts the list after the order is made, the ranked rows first; the counts stay the whole list's.
    const m2 = await list({ limit: 2 }), m5 = await list({ limit: 5 }), m100 = await list({ limit: 100 });
    const badLimit = [await refused({ limit: 0 }), await refused({ limit: 101 }), await refused({ limit: null })];
    assert(rows(m2) === "1:RVE-4 2:RVE-3" && counts(m2) === counts(o1) && rows(m5) === "1:RVE-4 2:RVE-3 3:RVE-2 4:RVE-1 -:RVE-6" && rows(m100) === rows(o1)
        && badLimit.every((m) => /^22023: a review list shows 1 to 100 items/.test(m)),
      `the limit shows the first rows of the whole order, ranked before unknown, the counts unchanged; 0, 101 and NULL are refused (2: ${rows(m2)}; 5: ${rows(m5)}; ${badLimit.map((m) => m.slice(0, 30)).join(" | ")})`);
    const badClock = [await refused({ now: null }), await refused({ now: "infinity" })];
    assert(badClock.every((m) => /^22023: review_list's clock is a moment/.test(m)), `a clock that is NULL or not finite is refused (${badClock.map((m) => m.slice(0, 40)).join(" | ")})`);
    await clear();

    // --- The chain. RVF-1 is High and alone. RVF-2 is Low, in three pieces: PR 2 waits behind PR 1 (named in another case), PR 3 behind PR 2. RVF-3, a
    // Critical, waits behind RVF-2's PR 1 too. A row is placed after its front whatever its own keys: the chain stands at its front-most row's Low, below
    // the High; behind the front, depth first, and at one depth each row's own keys, so the Critical leads PR 2.
    await ticket("RVF-1"); await put("RVF-1", 3); await ticket("RVF-2"); await put("RVF-2", 1); await ticket("RVF-3"); await put("RVF-3", 5);
    const f1 = await claim("RVF-1"), fa = await claim("RVF-2", "PR 1"), fb = await claim("RVF-2", "PR 2"), fc = await claim("RVF-2", "PR 3"), fd = await claim("RVF-3");
    await stamp(fc, "maintainer", { piece: "PR 2" }); await stamp(fb, "maintainer", { piece: "pr 1" }); await stamp(fd, "maintainer", { issue: "RVF-2", piece: "PR 1" });
    await stamp(fa, "maintainer"); await stamp(f1, "maintainer");
    const c1 = await list();
    assert(rows(c1) === "1:RVF-1 2:RVF-2/PR 1 3:RVF-3 4:RVF-2/PR 2 5:RVF-2/PR 3",
      `a row with a front is placed after it, whatever its own keys: the chain at its front-most row's level, then by depth, then by each row's own keys (${rows(c1)})`);
    const ca = of(c1, "RVF-2", "PR 1"), cb = of(c1, "RVF-2", "PR 2"), cc = of(c1, "RVF-2", "PR 3"), cd = of(c1, "RVF-3");
    assert(ca.queued === 3 && cb.queued === 1 && cc.queued === 0 && cd.queued === 0 && of(c1, "RVF-1").queued === 0 && gate(ca) === "queued:RVF-3@5" && gate(cb) === "queued:RVF-2/PR 3@1",
      `a front counts the ranked rows behind it at any depth, and its key reads all of them: the Critical two rows on, and a piece of its own ticket (${[ca, cb, cc, cd].map((i) => i.queued).join(",")}; ${gate(ca)}; ${gate(cb)})`);
    assert(cb.behind?.front === fa.id && cb.behind.issue === "RVF-2" && cb.behind.piece === "pr 1" && cc.behind?.front === fb.id && cd.behind?.front === fa.id && ca.behind === null
        && [cb, cc, cd].every((i) => i.behind!.ring === false && i.behind!.deep === false),
      `a front is the ranked row on exactly the work named, the piece compared in any case; each row behind names it (${cb.behind?.piece} -> ${cb.behind?.front === fa.id})`);
    await clear();

    // --- A ring, and a row behind it. Pieces A and B of one ticket each wait behind the other; RVG-2 waits behind A. The ring's rows are ranked on
    // their own and say so; the row behind A follows it as it would any front.
    const ga = await claim("RVG-1", "A"), gb = await claim("RVG-1", "B"), gt = await claim("RVG-2");
    await stamp(gb, "maintainer", { piece: "A" }); await stamp(ga, "maintainer", { piece: "B" }); await stamp(gt, "maintainer", { issue: "RVG-1", piece: "A" });
    const g1 = await list();
    const ra = of(g1, "RVG-1", "A"), rb = of(g1, "RVG-1", "B"), rt = of(g1, "RVG-2");
    assert(rows(g1) === "1:RVG-1/A 2:RVG-2 3:RVG-1/B" && ra.behind?.ring === true && rb.behind?.ring === true && ra.behind.front === gb.id && rb.behind.front === ga.id && ra.behind.deep === false && rb.behind.deep === false
        && rt.behind?.ring === false && rt.behind.deep === false && rt.behind.front === ga.id && ra.queued === 1 && rb.queued === 0 && gate(ra) === "queued:RVG-2@2",
      `rows on a ring are ranked on their own, each saying so, and the read ends; a row behind one of them follows it and is its queue (${rows(g1)}; ring ${ra.behind?.ring}/${rb.behind?.ring}/${rt.behind?.ring}; queued ${ra.queued}/${rb.queued})`);
    await clear();

    // --- A front that is not on the list: work nobody claims, and work whose claim is in work. Each such row is ranked on its own and names no front.
    const h1 = await claim("RVH-1"), h2 = await claim("RVH-2"), h3 = await claim("RVH-3");
    await stamp(h1, "maintainer", { issue: "RVH-9", piece: "PR 4" }); await stamp(h2, "maintainer", { issue: "RVH-3" }); await stamp(h3, "work");
    const n1 = await list();
    assert(rows(n1) === "1:RVH-1 2:RVH-2" && counts(n1) === "2=2+0 out 1/0" && n1.items.every((i) => i.behind !== null && i.behind.front === null && i.behind.ring === false && i.behind.deep === false && i.queued === 0)
        && of(n1, "RVH-1").behind?.issue === "RVH-9" && of(n1, "RVH-1").behind?.piece === "PR 4" && of(n1, "RVH-2").behind?.issue === "RVH-3",
      `a row whose stamp names work with no ranked row, unclaimed or in work, is ranked on its own: it keeps the work named and its front is null (${rows(n1)}; ${n1.items.map((i) => `${i.behind?.issue} ${i.behind?.front}`).join(", ")})`);
    await clear();

    // --- The depth. Twelve pieces of one ticket, each behind the one before. The chain is followed 10 links: P0 to P10 stand in order, and P11, an
    // eleventh link back, is ranked on its own and says so.
    const deepClaims: Held[] = [];
    for (let i = 0; i < 12; i++) deepClaims.push(await claim("RVI-1", `P${i}`));
    for (let i = 11; i >= 1; i--) await stamp(deepClaims[i], "maintainer", { piece: `P${i - 1}` });
    await stamp(deepClaims[0], "maintainer");
    const p1 = await list();
    const last = of(p1, "RVI-1", "P11");
    assert(rows(p1) === Array.from({ length: 12 }, (_, i) => `${i + 1}:RVI-1/P${i}`).join(" ") && last.behind?.deep === true && last.behind.ring === false && last.behind.front === deepClaims[10].id
        && p1.items.slice(1, 11).every((i) => i.behind?.deep === false) && of(p1, "RVI-1", "P0").queued === 10 && of(p1, "RVI-1", "P10").queued === 0 && gate(last) === "none",
      `a chain is followed 10 links: eleven rows stand in the chain's order, and the row an eleventh link back is ranked on its own, saying it is past the depth and naming its front (${last.rank}: deep ${last.behind?.deep}; P0 queued ${of(p1, "RVI-1", "P0").queued})`);
    await clear();

    // --- Parked: left out and counted, the holder's stamp beneath it or not. A park lifted, the row is back.
    const j1 = await claim("RVJ-1"), j2 = await claim("RVJ-2");
    await stamp(j1, "maintainer"); await stamp(j2, "maintainer"); await stamp(j1, "parked", { note: "after the release" });
    const pk = await list();
    await stamp(j1, "lifted");
    const pl = await list();
    assert(rows(pk) === "1:RVJ-2" && counts(pk) === "1=1+0 out 0/1" && rows(pl) === "1:RVJ-1 2:RVJ-2" && counts(pl) === "2=2+0 out 0/0",
      `a parked claim is left out and counted, and listed again once the park is lifted (${rows(pk)}; ${counts(pk)}; lifted: ${rows(pl)})`);

    // --- A claim that lapses, or is released, is no row; neither is counted.
    const lapsed = await list({ now: after(new Date().toISOString(), 24 * 8) });
    await db.query(`SELECT release_work_claim($1::uuid, $2, 'merged', false, $3::jsonb)`, [j2.id, j2.token, A]);
    const released = await list();
    assert(rows(lapsed) === "" && counts(lapsed) === "0=0+0 out 0/0" && rows(released) === "1:RVJ-1" && counts(released) === "1=1+0 out 0/0",
      `only a live claim is a row: past its lease's end, or released, it is neither listed nor counted (eight days on: ${counts(lapsed)}; one released: ${rows(released)})`);

    // --- A chain stands at its front's level: a High piece behind a Low front is listed after it, below a Medium row, and the front names it as its key.
    await ticket("RVX-1"); await ticket("RVX-2"); await ticket("RVX-3");
    await put("RVX-1", 1); await put("RVX-2", 4); await put("RVX-3", 3);
    const xLow = await claim("RVX-1", "PR 1"), xHigh = await claim("RVX-2", "PR 1"), xMed = await claim("RVX-3");
    await stamp(xLow, "maintainer"); await stamp(xMed, "maintainer"); await stamp(xHigh, "maintainer", { issue: "RVX-1", piece: "PR 1" });
    const xl = await list({ limit: 100 });
    const xs = xl.items.filter((i) => i.issue.startsWith("RVX-")).map((i) => `${name(i)}@${i.level}`).join(" ");
    assert(xs === "RVX-3@3 RVX-1/PR 1@1 RVX-2/PR 1@4" && gate(of(xl, "RVX-1", "PR 1")) === "queued:RVX-2/PR 1@4" && of(xl, "RVX-2", "PR 1").behind?.front === xLow.id && of(xl, "RVX-1", "PR 1").queued === 1,
      `a chain stands at its front's level: the High piece that waits behind a Low front is listed after it, below the Medium row, and the front names it as its key (${xs}; ${gate(of(xl, "RVX-1", "PR 1"))})`);
    await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'RVX-%'`);

    // --- The claims are the subject: a role that may not read them is refused by the table's name, never answered an empty list.
    await db.exec(`DROP ROLE IF EXISTS ob1_t144_reader; CREATE ROLE ob1_t144_reader NOLOGIN; GRANT USAGE ON SCHEMA public TO ob1_t144_reader`);
    const asReader = async () => {
      try { await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ob1_t144_reader`); await tx.query(`SELECT review_list() AS r`); }); return "listed"; }
      catch (e) { return `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; }
    };
    const none = await asReader();
    await db.exec(`GRANT SELECT ON work_claims TO ob1_t144_reader`);
    const half = await asReader();
    assert(none === "42501: review_list reads work_claims and work_claim_waits, which this role may not: it needs the claims group (migrate.ts --grant gives it)" && half === "42501: review_list reads work_claim_waits, which this role may not: it needs the claims group (migrate.ts --grant gives it)",
      `a role without SELECT on the claims is refused, 42501, naming each table it may not read and the fix (${none}; with work_claims alone: ${half})`);
    // …and a role that reads the claims and not what the score reads is told the groups, the database's own message kept.
    await db.exec(`GRANT SELECT ON work_claim_waits TO ob1_t144_reader`);
    const unscored = await asReader();
    assert(/^42501: review_list scores each claim's ticket as the agenda does, which this role may not \(permission denied for \w+ [\w.]+\): it needs the priority and items groups beside claims \(migrate\.ts --grant gives them\)$/.test(unscored),
      `a role that reads the claims and not what the score reads is refused, 42501, naming the priority and items groups and keeping the database's message (${unscored})`);
    await db.exec(`REVOKE ALL ON work_claims FROM ob1_t144_reader; REVOKE ALL ON work_claim_waits FROM ob1_t144_reader; REVOKE USAGE ON SCHEMA public FROM ob1_t144_reader; DROP ROLE ob1_t144_reader`);

    // --- A re-apply changes no answer.
    const fixed = after(new Date().toISOString(), 1);
    const before = JSON.stringify(await list({ now: fixed }));
    await reapply(file.slice(0, 4));
    assert(JSON.stringify(await list({ now: fixed })) === before && before.includes(j1.id), `a re-apply answers the same list, text for text (${before.length} characters)`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await clear().catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[144]%'`).catch(() => {});
  }
}

console.log("\n[145] Migration 160: an operator's order that ends one caller's listen streams — order_listen_streams_end an operator key's alone, by its agent id (an agent key, a name alone, an unclassified key refused NOT_OPERATOR; no envelope raises); an empty name NO_NAME, one past 512 characters BAD_NAME and one of 512 four-byte characters taken, a reason blank once cleaned NO_REASON, a long one raised; a key that is no operator's told nothing of a name's orders; the order a row with the name as given, the reason and who made it; a second on that name inside the least time TOO_SOON with the first and when the next may be, three seconds short of it still, another name's taken, one made once the least time has passed; the rows history, never changed, removed or truncated, none written for a key that is no operator's or dated ahead of the clock; SECURITY INVOKER not DEFINER, VOLATILE; a re-apply a no-op (SMD-4493)");
{
  const file = files.find((f) => /^\d{3}_listen_stream_orders\.sql$/.test(f)) ?? "no NNN_listen_stream_orders.sql";
  type Order = { id: string; name: string; reason: string; ordered_by: string; ordered_at: string };
  type OrderOut = { ok: boolean; error?: string; kind?: string | null; key?: string; message?: string; order?: Order; least_seconds?: number; again_at?: string; name?: string; last?: { id: string; ordered_by: string; ordered_at: string } };
  const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
  const failure = async (sql: string, params: unknown[] = []) => {
    try { await db.query(sql, params); return "taken"; } catch (e) { return `${String((e as { code?: string }).code ?? "?")} ${String((e as Error).message).split("\n")[0]}`; }
  };
  // An order that raises is an answer of its own here, so a row says what it got and the suite goes on.
  const order = async (name: string | null, reason: string | null, actor: unknown): Promise<OrderOut> => {
    try { return (await one<{ r: OrderOut }>(`SELECT order_listen_streams_end($1, $2, $3::jsonb) AS r`, [name, reason, actor === null ? null : JSON.stringify(actor)])).r; }
    catch (e) { return { ok: false, error: `raised: ${String((e as Error).message).split("\n")[0]}` }; }
  };
  const rows = async () => (await db.query<{ name: string; reason: string; ordered_by: string; agent: string }>(
    `SELECT name, reason, ordered_by, ordered_by_agent_id::text AS agent FROM listen_stream_orders WHERE ordered_by LIKE '[145]%' ORDER BY ordered_at, id`)).rows;

  await db.exec(`SELECT set_agent_kind('[145] op', 'operator'); SELECT set_agent_kind('[145] ag', 'agent'); INSERT INTO ob1_agents (label) VALUES ('[145] plain') ON CONFLICT DO NOTHING`);
  const idOf = async (label: string) => (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).id;
  const OP = { name: "[145] op", agent_id: await idOf("[145] op") };
  const AG = { name: "[145] ag", agent_id: await idOf("[145] ag") };
  const PLAIN = { name: "[145] plain", agent_id: await idOf("[145] plain") };

  // The function: one of the name, SECURITY INVOKER (not DEFINER), VOLATILE, 160's comment; the least time a function of its own; the index by name, newest first.
  const meta = await one<{ d: boolean; v: string; c: string | null }>(
    `SELECT p.prosecdef AS d, p.provolatile AS v, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = 'order_listen_streams_end(text, text, jsonb)'::regprocedure`);
  const least = Number((await one<{ s: number }>(`SELECT ob1_listen_order_least_seconds() AS s`)).s);
  const indexDef = String((await one<{ d: string | null }>(`SELECT pg_get_indexdef(to_regclass('listen_stream_orders_by_name')) AS d`)).d);
  assert(meta.d === false && meta.v === "v" && /[Mm]igration 160 \/ SMD-4493/.test(meta.c ?? "") && (await functionsNamed("order_listen_streams_end")) === 1 && least === 1200 && /\(name, ordered_at DESC, id\)/.test(indexDef),
    `order_listen_streams_end: SECURITY INVOKER, VOLATILE, 160's comment, the only one of the name; the least time between two orders 1,200 s; the index by name, newest first, that the pass's read probes (${meta.d}/${meta.v}/${await functionsNamed("order_listen_streams_end")}/${least}; ${indexDef}; its last definer ${lastDefinerOf("order_listen_streams_end")})`);

  // Who may: an operator key by its agent id; an agent's key, a name alone, an unclassified key, an unknown id, and an agent's id under an operator's name refused NOT_OPERATOR saying what it is; no envelope raises. What it takes: a name, at most 512 characters, and a reason, at most 500 and not blank once cleaned. Nothing written.
  const byAgent = await order("[145] laptop", "nope", AG);
  const byName = await order("[145] laptop", "nope", { name: "[145] op" });
  const byPlain = await order("[145] laptop", "nope", PLAIN);
  const byUnknownId = await order("[145] laptop", "nope", { name: "[145] op", agent_id: "00000000-0000-4000-8000-000000000143" });
  const agentIdUnderOpName = await order("[145] laptop", "nope", { name: "[145] op", agent_id: AG.agent_id });
  // What an operator would be told is wrong with its arguments, a key that is no operator's is not: the gate is asked first.
  const agentNoName = await order("", "   ", AG);
  const agentLongReason = await order("[145] laptop", "r".repeat(501), AG);
  const agentLongName = await order("n".repeat(513), "a reason", AG);
  const keysOf = (o: OrderOut) => Object.keys(o).sort().join(",");
  const noEnvelope = await failure(`SELECT order_listen_streams_end('[145] laptop', 'x', NULL)`);
  const noName = await order("", "a reason", OP);
  const nullName = await order(null, "a reason", OP);
  const longName = await order("n".repeat(513), "a reason", OP);
  const noReason = await order("[145] laptop", "   ", OP);
  // Blank once cleaned, as 115's ob1_work_claim_text cleans: a zero-width space, a soft hyphen, a control character.
  const cleanedAway = await Promise.all([String.fromCharCode(0x200b), String.fromCharCode(0xad), String.fromCharCode(1), ` ${String.fromCharCode(0x2060)} `].map((r) => order("[145] laptop", r, OP)));
  const longReason = await failure(`SELECT order_listen_streams_end('[145] laptop', $1, $2::jsonb)`, ["r".repeat(501), JSON.stringify(OP)]);
  assert(byAgent.ok === false && byAgent.error === "NOT_OPERATOR" && byAgent.kind === "agent" && byAgent.key === "[145] ag"
         && byName.ok === false && byName.error === "NOT_OPERATOR" && byName.kind === null && /named by its name alone$/.test(String(byName.message))
         && byPlain.ok === false && byPlain.error === "NOT_OPERATOR" && byPlain.kind === null && /is unclassified$/.test(String(byPlain.message))
         && byUnknownId.error === "NOT_OPERATOR" && agentIdUnderOpName.error === "NOT_OPERATOR" && agentIdUnderOpName.kind === "agent" && agentNoName.error === "NOT_OPERATOR" && agentLongReason.error === "NOT_OPERATOR" && agentLongName.error === "NOT_OPERATOR"
         && [byAgent, byName, byPlain, byUnknownId, agentIdUnderOpName, agentNoName, agentLongReason, agentLongName].every((a) => keysOf(a) === "error,key,kind,message,ok")
         && /needs a holder: no actor envelope names one/.test(noEnvelope)
         && noName.error === "NO_NAME" && nullName.error === "NO_NAME" && longName.error === "BAD_NAME" && /at most 512 characters; this one has 513/.test(String(longName.message)) && noReason.error === "NO_REASON" && cleanedAway.every((a) => a.error === "NO_REASON") && /^22023 a reason is at most 500 characters/.test(longReason)
         && (await rows()).length === 0,
    `an agent key, a name alone, an unclassified key, an unknown id and an agent's id under an operator's name answer NOT_OPERATOR, before the name or the reason is looked at, a reason or a name too long among them, each answer its error, key, kind and message and no more; no envelope raises; an empty name, or none, is NO_NAME, one of 513 characters BAD_NAME, a reason blank or blank once cleaned NO_REASON and a long one raises 22023, nothing written (${byAgent.error}:${byAgent.kind}, ${byName.kind}, ${byPlain.kind}, ${noName.error}, ${nullName.error}, ${longName.error}, ${noReason.error}, ${longReason.slice(0, 40)}, ${noEnvelope.slice(0, 40)}; ${(await rows()).length} row(s))`);

  // The operator's order: a row with the name as given, whole (a space before it kept, its case kept), the reason with its white space collapsed, who made it, and when the next may be.
  const made = await order(" [145] Laptop", "  its client   is gone ", OP);
  const row = (await rows())[0];
  assert(made.ok === true && made.order?.name === " [145] Laptop" && made.order.reason === "its client is gone" && made.order.ordered_by === "[145] op" && /^[0-9a-f-]{36}$/.test(made.order.id) && made.least_seconds === 1200
         && Date.parse(String(made.again_at)) - Date.parse(made.order.ordered_at) === 1_200_000
         && row?.name === " [145] Laptop" && row.reason === "its client is gone" && row.ordered_by === "[145] op" && row.agent === OP.agent_id && (await rows()).length === 1,
    `an operator's order is a row: the name as given, the reason, the operator by name and agent id, and when the next may be made, 1,200 s on (${JSON.stringify(made.order?.name)}, ${JSON.stringify(row)})`);

  // A second on that name inside the least time is TOO_SOON, with the first and when the next may be, and a key that is no operator's is told nothing of it; another name's, one that differs by a space or a letter's case among them, is taken; three seconds short of the least time it is TOO_SOON still, and once it has passed an order on the first name is taken.
  const again = await order(" [145] Laptop", "again", OP);
  const agentOfOrdered = await order(" [145] Laptop", "again", AG);
  const otherName = await order("[145] Laptop", "another name", OP);
  const otherCase = await order(" [145] laptop", "another case", OP);
  // The first order dated 1,197 s before the clock and then 1,200, by a writer the guard does not see: the table's own trigger put aside for a statement.
  // Dated from the clock as it is moved, so the three seconds are the two statements after's to use, not every statement's since the order was made.
  await db.exec(`ALTER TABLE listen_stream_orders DISABLE TRIGGER listen_stream_orders_history`);
  await db.query(`UPDATE listen_stream_orders SET ordered_at = clock_timestamp() - interval '1197 seconds' WHERE id = $1::uuid`, [made.order!.id]);
  await db.exec(`ALTER TABLE listen_stream_orders ENABLE TRIGGER listen_stream_orders_history`);
  const secondShort = await order(" [145] Laptop", "three seconds short of the least time", OP);
  await db.exec(`ALTER TABLE listen_stream_orders DISABLE TRIGGER listen_stream_orders_history`);
  await db.query(`UPDATE listen_stream_orders SET ordered_at = clock_timestamp() - interval '1200 seconds' WHERE id = $1::uuid`, [made.order!.id]);
  await db.exec(`ALTER TABLE listen_stream_orders ENABLE TRIGGER listen_stream_orders_history`);
  const later = await order(" [145] Laptop", "after the least time", OP);
  // The widest name the table takes: 512 characters of four bytes each, each one different so that nothing compresses, which the index on the name must hold.
  const wide = Array.from({ length: 512 }, (_, i) => String.fromCodePoint(0x20000 + i * 7)).join("");
  const widest = await order(wide, "the widest name", OP);
  assert(again.ok === false && again.error === "TOO_SOON" && again.name === " [145] Laptop" && again.last?.id === made.order!.id && again.last.ordered_by === "[145] op" && again.again_at === made.again_at && again.least_seconds === 1200
         && agentOfOrdered.error === "NOT_OPERATOR" && keysOf(agentOfOrdered) === "error,key,kind,message,ok"
         && /was made [0-9] seconds ago, and the least time between two is 1200:/.test(String(again.message)) && /was made 119[7-9] seconds ago/.test(String(secondShort.message))
         && otherName.ok === true && otherCase.ok === true && secondShort.error === "TOO_SOON" && later.ok === true && later.order?.id !== made.order!.id
         && widest.ok === true && widest.order?.name === wide && (await rows()).length === 5,
    `a second order on the name inside the least time is TOO_SOON with the first and when the next may be made, and an agent's key asked of that name is told NOT_OPERATOR and nothing of the order; a name that differs by a space or a case is another name; 1,197 s on it is TOO_SOON still, each refusal saying how many seconds ago the order was made, and 1,200 s on it is taken; and a name of 512 different four-byte characters is taken whole (${again.error}, ${agentOfOrdered.error}, ${otherName.ok}, ${otherCase.ok}, ${secondShort.error}, ${later.ok}, ${widest.ok}; ${(await rows()).length} rows)`);

  // History: a row is never changed or removed, the table never truncated, and none is written for a key the registry does not classify operator.
  const update = await failure(`UPDATE listen_stream_orders SET reason = 'changed' WHERE id = $1::uuid`, [made.order!.id]);
  const remove = await failure(`DELETE FROM listen_stream_orders WHERE id = $1::uuid`, [made.order!.id]);
  const truncate = await failure(`TRUNCATE listen_stream_orders`);
  const direct = await failure(`INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at) VALUES ('[145] x', 'r', '[145] ag', $1::uuid, now())`, [AG.agent_id]);
  const directUnknown = await failure(`INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at) VALUES ('[145] x', 'r', '[145] op', '00000000-0000-4000-8000-000000000143'::uuid, now())`);
  // An operator's own row written past the function: held to the clock, and to the table's checks, and to nothing of the least time.
  const insertAs = (name: string, reason: string, at: string) => failure(`INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at) VALUES ($1, $2, '[145] op', $3::uuid, ${at})`, [name, reason, OP.agent_id]);
  const ahead = await insertAs("[145] ahead", "r", "now() + interval '10 years'");
  const forEver = await insertAs("[145] ahead", "r", "'infinity'");
  const emptyName = await insertAs("", "r", "now()");
  const blankReason = await insertAs("[145] x", "   ", "now()");
  const longDirect = await insertAs("n".repeat(513), "r", "now()");
  // The clock's rule from both sides: no time at all is refused, a minute's grace is given and no more, and an order asked for on a name whose latest row is dated just ahead is told 0 seconds, never fewer.
  const never = await insertAs("[145] ahead", "r", "'-infinity'");
  const justAhead = await insertAs("[145] grace", "r", "now() + interval '58 seconds'");
  const pastGrace = await insertAs("[145] past grace", "r", "now() + interval '62 seconds'");
  const ofGrace = await order("[145] grace", "after a row dated just ahead", OP);
  const longReasonDirect = await insertAs("[145] x", "r".repeat(501), "now()");
  const makerAs = (maker: string) => failure(`INSERT INTO listen_stream_orders (name, reason, ordered_by, ordered_by_agent_id, ordered_at) VALUES ('[145] x', 'r', $1, $2::uuid, now())`, [maker, OP.agent_id]);
  const blankMaker = await makerAs("  ");
  const longMaker = await makerAs("m".repeat(201));
  const updateName = await failure(`UPDATE listen_stream_orders SET name = name || '!' WHERE id = $1::uuid`, [made.order!.id]);
  const updateTime = await failure(`UPDATE listen_stream_orders SET ordered_at = now() WHERE id = $1::uuid`, [made.order!.id]);
  assert(/^23001 listen_stream_orders is history: UPDATE refused/.test(update) && /^23001 listen_stream_orders is history: DELETE refused/.test(remove) && /^23001 listen_stream_orders is history: TRUNCATE refused/.test(truncate)
         && /^42501 listen_stream_orders: ordered_by_agent_id .* is no key the registry classifies operator/.test(direct) && /^42501 /.test(directUnknown)
         && /^22023 listen_stream_orders: ordered_at .* is no time an order is made at/.test(ahead) && /^22023 /.test(forEver) && /^22023 /.test(never) && justAhead === "taken" && /^22023 /.test(pastGrace)
         && ofGrace.error === "TOO_SOON" && /was made 0 seconds ago/.test(String(ofGrace.message)) && /^23514 /.test(longReasonDirect) && /^23514 /.test(blankMaker) && /^23514 /.test(longMaker) && /^23514 /.test(emptyName) && /^23514 /.test(blankReason) && /^23514 /.test(longDirect)
         && /^23001 /.test(updateName) && /^23001 /.test(updateTime) && (await rows()).length === 6,
    `the orders are history: a change of the reason, the name or the time, a removal and a truncation each refused 23001; a row naming a key that is no operator's or an id the registry does not know refused 42501, one dated more than a minute ahead of the clock, or at no time at all, 22023, where one 58 s ahead is taken, one 62 s ahead is not, and an order then asked for on the first's name is told 0 seconds ago; and an empty name, a blank or long reason, a blank or long maker and a name past 512 characters by the table's own checks (${ahead.slice(0, 30)} | ${emptyName.slice(0, 12)} | ${update.slice(0, 30)} | ${remove.slice(0, 30)} | ${truncate.slice(0, 30)} | ${direct.slice(0, 30)})`);

  // A re-apply is a no-op: one function, the rows as they were, and a third order on the name still too soon.
  await reapply(file);
  const afterReapply = await order(" [145] Laptop", "after a re-apply", OP);
  assert((await functionsNamed("order_listen_streams_end")) === 1 && (await rows()).length === 6 && afterReapply.error === "TOO_SOON",
    `160 applied again is a no-op: one order_listen_streams_end, the six rows kept and the least time still held (${await functionsNamed("order_listen_streams_end")}, ${(await rows()).length}, ${afterReapply.error})`);

  // The section's own rows and agents, removed past the guard that keeps an order for ever.
  await db.exec(`ALTER TABLE listen_stream_orders DISABLE TRIGGER listen_stream_orders_history`);
  await db.exec(`DELETE FROM listen_stream_orders WHERE ordered_by LIKE '[145]%'`);
  await db.exec(`ALTER TABLE listen_stream_orders ENABLE TRIGGER listen_stream_orders_history`);
  await db.exec(`DELETE FROM ob1_agents WHERE label IN ('[145] op', '[145] ag', '[145] plain')`);
}

console.log("\n[146] Migration 161: a stamp's writer folds the case of the piece a claim waits behind, and says an operator's refusal by kind — the same maintainer stamp sent again with its piece in another case is unchanged, one stamp, the row keeping the spelling written, in either order of the two cases; another piece, a new note and a whole ticket are compared as before; a park or a lift by a key that is no operator's answers NOT_OPERATOR with kind, what the registry classifies the key by its agent id (agent, ingested), NULL for a name alone, an unclassified key and an id the registry does not hold, the kind 140's set_work_claim_cap answers the same key, the message 158's; no other answer has the field; every other answer and raise as 158's body gives it; 158 re-applied puts the old rules back and the restore the shipped ones; a re-apply a no-op (SMD-4716)");
{
  type Waiting = { state: string | null; source: string; since: string | null; by: string | null; by_kind: string | null; note: string | null; behind: { issue: string; piece: string | null } | null; under: { state: string; note: string | null } | null };
  type Answer = { outcome: string; code: string | null; message: string | null; claim: { id: string; state: string } | null; waiting: Waiting | null; token: string | null; kind?: string | null };
  const file = files.find((f) => /^\d{3}_claim_waiting_kind\.sql$/.test(f)) ?? "no NNN_claim_waiting_kind.sql";
  const carried = files.find((f) => /^\d{3}_claim_waiting\.sql$/.test(f)) ?? "no NNN_claim_waiting.sql";
  // The file itself first, as [1] applied it: the section runs on its body whatever an earlier section left.
  await reapply(file.slice(0, 4));
  const OP_ID = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d", AG_ID = "6b7c8d9e-0f1a-4b2c-9d3e-4f5a6b7c8d9e", IN_ID = "7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f", UN_ID = "8d9e0f1a-2b3c-4d4e-9f5a-6b7c8d9e0f1a";
  const NO_ID = "9e0f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
  await db.query(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ($1::uuid, '[146] op', 'operator'), ($2::uuid, '[146] a', 'agent'), ($3::uuid, '[146] in', 'ingested'), ($4::uuid, '[146] un', NULL)`, [OP_ID, AG_ID, IN_ID, UN_ID]);
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[146] b', 'agent')`);
  const A = JSON.stringify({ name: "[146] a", agent_id: AG_ID }), B = JSON.stringify({ name: "[146] b" });
  const OP = JSON.stringify({ name: "[146] op", agent_id: OP_ID }), OP_BY_NAME = JSON.stringify({ name: "[146] op" });
  const INGESTED = JSON.stringify({ name: "[146] in", agent_id: IN_ID }), UNCLASSIFIED = JSON.stringify({ name: "[146] un", agent_id: UN_ID }), UNHELD = JSON.stringify({ name: "[146] nobody", agent_id: NO_ID });
  const ans = async (sql: string, params: unknown[]): Promise<Answer> => {
    try { return (await db.query<{ r: Answer }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, code: null, message: null, claim: null, waiting: null, token: null }; }
  };
  const claim = (issue: string, actor: string, piece: string | null = null, lease = 14400) => ans(`SELECT claim_work($1, $2, NULL, $3, NULL, $4::jsonb) AS r`, [issue, piece, lease, actor]);
  const stamp = (id: string | null, state: string | null, actor: string, token: string | null = null, o: { issue?: string | null; piece?: string | null; note?: string | null } = {}) =>
    ans(`SELECT set_work_claim_waiting($1::uuid, $2, $3, $4, $5, $6, $7::jsonb) AS r`, [id, state, token, o.issue ?? null, o.piece ?? null, o.note ?? null, actor]);
  const pieces = async (id: string) => (await db.query<{ p: string | null }>(`SELECT behind_piece AS p FROM work_claim_waits WHERE claim_id = $1::uuid ORDER BY id`, [id])).rows.map((r) => r.p);
  const said = (w: Waiting | null) => w === null ? "null" : `${w.state}/${w.source}${w.behind ? ` behind ${w.behind.issue}${w.behind.piece === null ? "" : ` ${w.behind.piece}`}` : ""}${w.note === null ? "" : ` "${w.note}"`}${w.under ? ` over ${w.under.state}` : ""}`;
  const bodyOf = async () => (await db.query<{ m: string }>(`SELECT md5(prosrc) AS m FROM pg_proc WHERE proname = 'set_work_claim_waiting'`)).rows[0].m;

  // Every answer and raise of the writer but the two this file changes, on claims of its own under SMD-88<run>x: run on
  // this file's body and on 158's, and compared. An id, a time and the run's digit are masked; `kind` is listed apart.
  const battery = async (run: number) => {
    const T = (n: number) => `SMD-88${run}${n}`;
    const out: Answer[] = [];
    const call = async (a: Promise<Answer>) => { const r = await a; out.push(r); return r; };
    const short = await claim(T(1), A), week = await claim(T(2), A, null, 604800), p2 = await claim(T(3), A, "PR 2"), whole = await claim(T(4), A), gone = await claim(T(5), A, null, 604800), done = await claim(T(6), A);
    // No claim; the holder's stamps, written and unchanged.
    await call(stamp("00000000-0000-4000-8000-000000000000", "work", A, short.token)); await call(stamp(null, "work", A, short.token));
    await call(stamp(short.claim!.id, "maintainer", A, short.token, { note: "  PR 12 is green:\tthe word to merge " })); await call(stamp(short.claim!.id, "maintainer", A, short.token, { note: "PR 12 is green: the word to merge" }));
    await call(stamp(short.claim!.id, "maintainer", A, short.token, { note: "another" })); await call(stamp(short.claim!.id, " Work ", A, short.token)); await call(stamp(short.claim!.id, "work", A, short.token));
    // Not the holder: another key, another claim's token, no token, an operator; naming the claim's own piece too.
    await call(stamp(week.claim!.id, "maintainer", B, week.token)); await call(stamp(week.claim!.id, "maintainer", A, short.token)); await call(stamp(week.claim!.id, "maintainer", A, null)); await call(stamp(week.claim!.id, "work", OP, null));
    await call(stamp(p2.claim!.id, "maintainer", B, p2.token, { piece: "PR 2" }));
    // Behind: a piece of its own ticket, another ticket, a piece of one, the same piece of a third ticket, none; each said again in the same spelling.
    for (const o of [{ piece: " PR  1 " }, { piece: "PR 1" }, { issue: `smd-88${run}1` }, { issue: T(1) }, { issue: T(1), piece: "PR 3a" }, { issue: T(1), piece: "PR 3a" }, { issue: T(1), piece: "PR 3b" }, { issue: T(2), piece: "PR 3b" }, {}, {}]) await call(stamp(p2.claim!.id, "maintainer", A, p2.token, o));
    // What raises.
    for (const [state, o, token] of [["done", {}, p2.token], [null, {}, p2.token], ["work", { piece: "PR 1" }, p2.token], ["maintainer", { piece: "Pr 2" }, p2.token], ["maintainer", { issue: T(3) }, p2.token],
      ["maintainer", { piece: " \t " }, p2.token], ["maintainer", { issue: "not a key" }, p2.token], ["maintainer", { note: "x".repeat(501) }, p2.token], ["maintainer", {}, "wc_short"]] as const) await call(stamp(p2.claim!.id, state, A, token, o));
    await call(stamp(whole.claim!.id, "maintainer", A, whole.token, { piece: "PR 1" })); await call(stamp(p2.claim!.id, "parked", OP, null, { issue: T(1) }));
    // The operator's states: refused to every key that is no operator's by its agent id, then parked, stamped beneath, parked again, lifted.
    for (const who of [A, OP_BY_NAME, B, INGESTED, UNCLASSIFIED, UNHELD]) { await call(stamp(p2.claim!.id, "parked", who, who === A ? p2.token : null)); await call(stamp(p2.claim!.id, "lifted", who, null)); }
    await call(stamp(p2.claim!.id, "parked", OP, null, { note: "after the release" })); await call(stamp(p2.claim!.id, "work", A, p2.token)); await call(stamp(p2.claim!.id, "parked", OP, null, { note: "after the release" }));
    await call(stamp(p2.claim!.id, "parked", OP, null, { note: "after the cut" })); await call(stamp(p2.claim!.id, "lifted", OP, null)); await call(stamp(p2.claim!.id, "lifted", OP, null, { note: "again" })); await call(stamp(whole.claim!.id, "lifted", OP, null));
    // A work stamp two days old under a week's lease is read over, and written again; then unchanged.
    await call(stamp(week.claim!.id, "work", A, week.token));
    await db.exec(`ALTER TABLE work_claim_waits DISABLE TRIGGER work_claim_waits_history`);
    await db.query(`UPDATE work_claim_waits SET stamped_at = stamped_at - interval '2 days' WHERE claim_id = $1::uuid`, [week.claim!.id]);
    await db.exec(`ALTER TABLE work_claim_waits ENABLE TRIGGER work_claim_waits_history`);
    await call(stamp(week.claim!.id, "work", A, week.token)); await call(stamp(week.claim!.id, "work", A, week.token));
    // A lapsed claim takes a stamp; an ended one none, the holder's or the operator's.
    await db.query(`UPDATE work_claims SET claimed_at = claimed_at - interval '8 days', expires_at = expires_at - interval '8 days' WHERE id = $1::uuid`, [gone.claim!.id]);
    await call(stamp(gone.claim!.id, "maintainer", A, gone.token));
    await db.query(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb)`, [done.claim!.id, done.token, A]);
    await call(stamp(done.claim!.id, "maintainer", A, done.token)); await call(stamp(done.claim!.id, "parked", OP, null)); await call(stamp(done.claim!.id, "parked", A, null));
    const mask = (s: string | null) => s === null ? null : s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>").replace(/\d{4}-\d\d-\d\d \d\d:\d\dZ/g, "<time>").replace(/SMD-88\d(\d)/g, "SMD-88x$1");
    return out.map((r) => ({
      line: JSON.stringify([mask(r.outcome), r.code, mask(r.message), mask(said(r.waiting)), r.waiting?.by ?? null, r.waiting?.by_kind ?? null, r.claim?.state ?? null, r.token, Object.keys(r).filter((k) => k !== "kind").sort().join()]),
      code: r.code, hasKind: "kind" in r, kind: r.kind ?? null,
    }));
  };

  try {
    // The shape: the file defines set_work_claim_waiting alone, the only function of the name, its signature and
    // volatility 158's, its comment naming both files.
    const fn = (await db.query<{ args: string; v: string; d: boolean; c: string | null }>(`SELECT pg_get_function_identity_arguments(p.oid) AS args, p.provolatile AS v, p.prosecdef AS d, obj_description(p.oid) AS c FROM pg_proc p WHERE p.proname = 'set_work_claim_waiting'`)).rows;
    assert(definedIn(file).join() === "set_work_claim_waiting" && fn.length === 1
        && fn[0].args === "p_claim uuid, p_state text, p_token text, p_behind_issue text, p_behind_piece text, p_note text, p_actor jsonb" && fn[0].v === "v" && fn[0].d === false
        && /Migration 158 \/ SMD-4596; the kind and the case fold, migration \d{3} \/ SMD-4716\.$/.test(fn[0].c ?? ""),
      `the file defines set_work_claim_waiting alone, one function of the name with 158's seven arguments, VOLATILE and not SECURITY DEFINER, its comment naming both files (${file}; ${fn.length}; ${fn[0]?.args})`);

    // The fold: the same maintainer stamp, its piece in another case, is not written again; the row keeps the spelling written.
    const lowFirst = await claim("SMD-8801", A, "PR 2"), upFirst = await claim("SMD-8802", A, "PR 2");
    const f1 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { piece: "pr 1", note: "the word to merge" });
    const f2 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { piece: "PR 1", note: "the word to merge" });
    assert(f1.outcome === "stamped" && f2.outcome === "unchanged" && JSON.stringify(await pieces(lowFirst.claim!.id)) === '["pr 1"]' && f2.waiting!.behind!.piece === "pr 1" && f2.waiting!.since === f1.waiting!.since,
      `the same maintainer stamp sent with its piece as "pr 1" and then "PR 1" answers stamped then unchanged: one stamp, its spelling and its time the first one's (${f1.outcome}, ${f2.outcome}; ${JSON.stringify(await pieces(lowFirst.claim!.id))})`);
    const g1 = await stamp(upFirst.claim!.id, "maintainer", A, upFirst.token, { piece: "PR 1" }), g2 = await stamp(upFirst.claim!.id, "maintainer", A, upFirst.token, { piece: "pr 1" });
    assert(g1.outcome === "stamped" && g2.outcome === "unchanged" && JSON.stringify(await pieces(upFirst.claim!.id)) === '["PR 1"]' && g2.waiting!.behind!.piece === "PR 1",
      `in the other order, "PR 1" and then "pr 1", the second is unchanged too, and the one stamp keeps "PR 1": neither side of the comparison is left unfolded, and the stored spelling is not folded (${g1.outcome}, ${g2.outcome}; ${JSON.stringify(await pieces(upFirst.claim!.id))})`);

    // What is still written: a new note with the piece in another case (stored as sent), another piece, a whole other ticket once and not twice, and no piece.
    const h1 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { piece: "Pr 1", note: "review pass 1 pushed" });
    const h2 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { piece: "PR 3", note: "review pass 1 pushed" });
    const h3 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { issue: "SMD-8802", note: "review pass 1 pushed" }), h4 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { issue: "smd-8802", note: "review pass 1 pushed" });
    const h5 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { issue: "SMD-8802", piece: "pr 1", note: "review pass 1 pushed" }), h6 = await stamp(lowFirst.claim!.id, "maintainer", A, lowFirst.token, { note: "review pass 1 pushed" });
    assert([h1, h2, h3, h4, h5, h6].map((h) => h.outcome).join() === "stamped,stamped,stamped,unchanged,stamped,stamped" && JSON.stringify(await pieces(lowFirst.claim!.id)) === '["pr 1","Pr 1","PR 3",null,"pr 1",null]',
      `a stamp that says something new is written with its own spelling: a new note with the piece as "Pr 1", another piece, a whole other ticket (unchanged when said again, both pieces NULL), a piece of that ticket, and no piece (${[h1, h2, h3, h4, h5, h6].map((h) => h.outcome).join()}; ${JSON.stringify(await pieces(lowFirst.claim!.id))})`);

    // NOT_OPERATOR carries the kind: by the agent id alone, as 140's set_work_claim_cap answers the same key. The message is 158's.
    const who = [["an agent key by its id", A], ["an operator's name alone", OP_BY_NAME], ["an ingested key by its id", INGESTED], ["an unclassified key by its id", UNCLASSIFIED], ["an agent's name alone", B], ["an id the registry does not hold", UNHELD]] as const;
    const parked: Answer[] = [], capKinds: (string | null)[] = [];
    for (const [, actor] of who) {
      parked.push(await stamp(lowFirst.claim!.id, "parked", actor, null));
      const cap = (await db.query<{ r: { ok: boolean; error?: string; kind?: string | null } }>(`SELECT set_work_claim_cap(7, $1::jsonb) AS r`, [actor])).rows[0].r;
      capKinds.push(cap.ok === false && cap.error === "NOT_OPERATOR" && "kind" in cap ? cap.kind ?? null : "140 answered otherwise");
    }
    const kinds = parked.map((p) => ("kind" in p ? p.kind ?? null : "no kind field"));
    assert(parked.every((p) => p.outcome === "refused" && p.code === "NOT_OPERATOR") && kinds[0] === "agent",
      `a park by an agent key named by its agent id answers NOT_OPERATOR with kind "agent" in the database's answer (${JSON.stringify([parked[0].code, kinds[0]])})`);
    assert(kinds[1] === null && kinds[4] === null && "kind" in parked[1] && "kind" in parked[4],
      `a park by an operator's name alone, or an agent's, answers NOT_OPERATOR with kind NULL, the field there: a name lends no kind (${JSON.stringify([kinds[1], kinds[4]])})`);
    assert(kinds[2] === "ingested" && kinds[3] === null && kinds[5] === null,
      `an ingested key by its id answers kind "ingested"; a key the registry holds unclassified, and an id it does not hold, kind NULL (${JSON.stringify([kinds[2], kinds[3], kinds[5]])})`);
    assert(JSON.stringify(kinds) === JSON.stringify(capKinds) && JSON.stringify(capKinds) === '["agent",null,"ingested",null,null,null]',
      `each kind is the one 140's set_work_claim_cap answers the same key: 140's rule (${JSON.stringify(kinds)} | ${JSON.stringify(capKinds)})`);
    const lifted = await stamp(lowFirst.claim!.id, "lifted", A, null), opPark = await stamp(lowFirst.claim!.id, "parked", OP, null), opLift = await stamp(lowFirst.claim!.id, "lifted", OP, null);
    const notYours = await stamp(lowFirst.claim!.id, "work", B, lowFirst.token), none = await stamp("00000000-0000-4000-8000-000000000000", "parked", A, null);
    assert(/; \[146\] a is agent$/.test(parked[0].message ?? "") && /; \[146\] op is named by its name alone$/.test(parked[1].message ?? "") && /; \[146\] in is ingested$/.test(parked[2].message ?? "") && /; \[146\] un is unclassified$/.test(parked[3].message ?? "")
        && lifted.code === "NOT_OPERATOR" && lifted.kind === "agent" && opPark.outcome === "stamped" && opLift.outcome === "stamped"
        && [f1, f2, opPark, opLift, notYours, none].every((a) => !("kind" in a)) && notYours.code === "CLAIM_NOT_YOURS" && none.code === "CLAIM_NOT_FOUND",
      `the message is worded as 158 worded it; a lift is refused with the kind too; an operator's key by its agent id parks and lifts; no other answer has the field: stamped, unchanged, CLAIM_NOT_YOURS, CLAIM_NOT_FOUND (${parked[0].message?.slice(-22)}; ${lifted.code}/${lifted.kind}; ${opPark.outcome}, ${opLift.outcome})`);

    // Nothing else moved: the battery on this file's body, then on 158's re-applied, then on the shipped body restored.
    const shippedBody = await bodyOf();
    const on161 = await battery(1);
    await reapply(carried.slice(0, 4));
    const body158 = await bodyOf();
    const on158 = await battery(2);
    // 158's own rules, while its body stands: the piece compared exactly, and no kind in the answer.
    const old = await claim("SMD-8803", A, "PR 2");
    const o1 = await stamp(old.claim!.id, "maintainer", A, old.token, { piece: "pr 1" }), o2 = await stamp(old.claim!.id, "maintainer", A, old.token, { piece: "PR 1" }), o3 = await stamp(old.claim!.id, "parked", A, null);
    const restored = await restoreShipped("set_work_claim_waiting");
    const backBody = await bodyOf();
    const r1 = await stamp(old.claim!.id, "maintainer", A, old.token, { piece: "pr 1" }), r2 = await stamp(old.claim!.id, "parked", A, null);
    const lines = (b: Awaited<ReturnType<typeof battery>>) => b.map((r) => r.line);
    const differ = on161.map((r, i) => (r.line === on158[i]?.line ? null : `${i}: ${r.line.slice(0, 120)} | ${on158[i]?.line.slice(0, 120)}`)).filter((d) => d !== null);
    assert(on161.length === on158.length && on161.length >= 55 && differ.length === 0 && new Set(lines(on161)).size >= 30,
      `every other answer and raise of the writer is the same text on this file's body and on 158's, an id, a time and the run's ticket digit masked, the kind field apart: ${on161.length} calls (${differ.slice(0, 2).join(" ;; ") || "none differs"})`);
    const codes = (b: Awaited<ReturnType<typeof battery>>) => [...new Set(b.map((r) => r.code ?? "none"))].sort().join();
    assert(codes(on161) === "CLAIM_NOT_FOUND,CLAIM_NOT_YOURS,CLAIM_RELEASED,NOT_OPERATOR,none" && on161.every((r) => r.hasKind === (r.code === "NOT_OPERATOR")) && on158.every((r) => !r.hasKind)
        && JSON.stringify(on161.filter((r) => r.code === "NOT_OPERATOR").map((r) => r.kind)) === JSON.stringify(["agent", "agent", null, null, null, null, "ingested", "ingested", null, null, null, null]),
      `the calls reach each of the writer's four refusals; on this file's body the kind field is on every NOT_OPERATOR answer, a park's and a lift's, and on no other, and on 158's body on none (${codes(on161)}; ${on161.filter((r) => r.hasKind).length} with kind, ${on158.filter((r) => r.hasKind).length} on 158's)`);
    assert(body158 !== shippedBody && o1.outcome === "stamped" && o2.outcome === "stamped" && JSON.stringify(await pieces(old.claim!.id)).startsWith('["pr 1","PR 1"') && o3.code === "NOT_OPERATOR" && !("kind" in o3) && /; \[146\] a is agent$/.test(o3.message ?? ""),
      `158 re-applied puts its own body back: the same stamp in another case is written again, and NOT_OPERATOR has no kind field, the message the same (${o1.outcome}, ${o2.outcome}; ${JSON.stringify(Object.keys(o3).sort())})`);
    assert(backBody === shippedBody && r1.outcome === "unchanged" && r2.code === "NOT_OPERATOR" && r2.kind === "agent" && JSON.stringify(await pieces(old.claim!.id)) === '["pr 1","PR 1"]',
      `the restore puts the shipped body back, the stamp in another case unchanged and the kind answered; the two rows 158's body wrote are kept (${restored}; ${r1.outcome}; ${r2.kind})`);

    // A re-apply is a no-op: the body, every stamp and the answers as they were.
    const all = async () => JSON.stringify((await db.query(`SELECT w.id, w.claim_id, w.state, w.behind_issue, w.behind_piece, w.note, w.stamped_at FROM work_claim_waits w JOIN work_claims c ON c.id = w.claim_id WHERE c.issue LIKE 'SMD-88%' ORDER BY w.id`)).rows);
    const kept = await all();
    await reapply(file.slice(0, 4));
    const a1 = await stamp(old.claim!.id, "maintainer", A, old.token, { piece: "Pr 1" }), a2 = await stamp(old.claim!.id, "lifted", INGESTED, null);
    assert((await bodyOf()) === shippedBody && (await all()) === kept && a1.outcome === "unchanged" && a2.code === "NOT_OPERATOR" && a2.kind === "ingested" && (await functionsNamed("set_work_claim_waiting")) === 1,
      `a re-apply is a no-op: one function with the same body, every stamp kept, and the writer answers as before (${JSON.parse(kept).length} stamps; ${a1.outcome}; ${a2.kind})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    // The shipped writer, whatever happened above, for the sections after; then the claims with their stamps, and the agents.
    await db.exec(`ALTER TABLE work_claim_waits ENABLE TRIGGER work_claim_waits_history`).catch(() => {});
    await restoreShipped("set_work_claim_waiting");
    await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'SMD-88%'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[146]%'`).catch(() => {});
  }
}

console.log("\n[147] Migration 162: a thought's entity mentions take a role, and a caller who states them goes on the thought's log — thought_entities.mention_role (four roles, NULL a plain mention) and record_thought_entities reading an entity's role: an unknown one refused before anything is written, an entity named twice keeping the higher confidence then the first role, a structured pass re-roling its own row, the same set twice writing nothing; record_thought_mentions records a caller's set under source:api:<source> (a set: fewer removes the rest; an extraction never replaces it; another source's row stands; the names gated), locks the row, and appends one mentions event under the caller only when the set moved; its refusals; the action CHECK admits the four; the fold's order leaves the events out (095's body re-applied lets one in and the replay raises), a replay rebuilds the row; the row and the supersession lock held; no aliases from a caller, nor its spelling; a withdrawal re-queues the recorded key's succeeded claim, and nothing else; a merge takes an emptied key's lineage row; a merge keeps the caller's row over an extraction's, and a re-gate reaches a caller's names; a forget's redaction turns their names into the marker (139's body re-applied leaves them); thought_changes lists and filters them; the shape; a re-apply a no-op (SMD-3339)");
{
  type J = Record<string, any>;
  const file = files.find((f) => /^\d{3}_thought_mentions\.sql$/.test(f)) ?? "no NNN_thought_mentions.sql";
  // The file itself first, as [1] applied it: the section runs on its bodies whatever an earlier section left.
  await reapply(file.slice(0, 4));
  const AG = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
  await db.query(`INSERT INTO ob1_agents (canonical_agent_id, label, kind) VALUES ($1::uuid, '[147] caller', 'agent')`, [AG]);
  const CALLER = { name: "[147] caller", via: "rest", agent_id: AG };
  // Captured through upsert_thought, as a server captures: its capture event carries what a fold projects.
  const thought = async (content: string) =>
    (await db.query<{ r: { id: string } }>(`SELECT upsert_thought($1, $2::jsonb) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, actor: { name: "[147] capturer" } })])).rows[0].r.id;
  const rtm = async (id: string, source: string, mentions: unknown, actor: unknown = CALLER) =>
    (await db.query<{ r: J }>(`SELECT record_thought_mentions($1::uuid, $2, $3::jsonb, $4::jsonb) AS r`, [id, source, JSON.stringify(mentions), JSON.stringify(actor)])).rows[0].r;
  const rte = async (id: string, key: string, ents: unknown[]) =>
    (await db.query<{ r: J }>(`SELECT record_thought_entities($1::uuid, $2, $3::jsonb, '[]'::jsonb, NULL, NULL) AS r`, [id, key, JSON.stringify(ents)])).rows[0].r;
  const mentionRows = async (id: string) => (await db.query<{ name: string; type: string; role: string | null; key: string; agent: string | null; xmin: string }>(
    `SELECT en.name, en.entity_type AS type, m.mention_role AS role, m.extraction_key AS key, m.canonical_agent_id::text AS agent, m.xmin::text AS xmin
       FROM thought_entities m JOIN ob1_entities en ON en.id = m.entity_id WHERE m.thought_id = $1::uuid ORDER BY en.name`, [id])).rows;
  const events = async (id: string) => (await db.query<{ action: string; actor_name: string | null; agent: string | null; origin: string | null; diff: J }>(
    `SELECT action, actor_name, canonical_agent_id::text AS agent, origin, diff FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq`, [id])).rows;
  const audits = async () => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM thought_audit`)).rows[0].n;
  const refusedMsg = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return (e as Error).message; } };
  const ids: string[] = [];
  try {
    // The shape: the column and its CHECK, the action CHECK, seven functions naming 162 (one new, six carried).
    const col = (await db.query<{ t: string; n: string }>(`SELECT data_type AS t, is_nullable AS n FROM information_schema.columns WHERE table_name = 'thought_entities' AND column_name = 'mention_role'`)).rows[0];
    const checks = (await db.query<{ n: string; d: string }>(`SELECT conname AS n, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid IN ('thought_entities'::regclass, 'thought_audit'::regclass) AND contype = 'c' AND (conname LIKE '%mention_role%' OR pg_get_constraintdef(oid) ~ 'capture') ORDER BY 1`)).rows;
    assert(col?.t === "text" && col.n === "YES" && checks.length === 2 && checks[0].n === "thought_audit_action_check" && /'mentions'/.test(checks[0].d) && /'author'.*'recipient'.*'cc'.*'participant'/.test(checks[1].d),
      `mention_role is a nullable text column held to the four roles, and thought_audit has one action CHECK admitting mentions (${JSON.stringify(checks)})`);
    const named = (await db.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
      WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') ~ '162 / SMD-3339' ORDER BY 1`)).rows.map((r) => r.n);
    assert(JSON.stringify(named) === JSON.stringify(["apply_entity_type_gate", "merge_entities", "ob1_audit_redacted_diff", "ob1_thought_events_in_order", "record_thought_entities", "record_thought_mentions", "thought_changes"]),
      `seven functions name 162: one new, six carried (${named.join(", ")})`);

    // The role through record_thought_entities, under a source system's key.
    const t0 = await thought("[147] a ticket naming its people");
    ids.push(t0);
    const r0 = await rte(t0, "source:linear", [{ name: "[147] Ana", type: "person", role: "Author ", confidence: 0.5 }, { name: "[147] Ana", type: "person", role: "cc", confidence: 0.5 },
                                                { name: "[147] Ben", type: "person", role: "participant", confidence: 0.4 }, { name: "[147] Ben", type: "person", confidence: 0.9 }]);
    let rows = await mentionRows(t0);
    assert(r0.ok === true && rows.map((r) => `${r.name}:${r.role}`).join() === "[147] Ana:author,[147] Ben:null",
      `an entity named twice keeps the higher confidence, then the first role (author before cc), a role trimmed and folded (${JSON.stringify(rows.map((r) => [r.name, r.role]))})`);
    const xmin0 = rows.map((r) => r.xmin).join();
    await rte(t0, "source:linear", [{ name: "[147] Ana", type: "person", role: "author", confidence: 0.5 }, { name: "[147] Ben", type: "person", confidence: 0.9 }]);
    assert((await mentionRows(t0)).map((r) => r.xmin).join() === xmin0, "the same set again writes no row");
    const r0b = await rte(t0, "source:linear", [{ name: "[147] Ana", type: "person", role: "recipient", confidence: 0.5 }, { name: "[147] Ben", type: "person", confidence: 0.9 }]);
    rows = await mentionRows(t0);
    assert(r0b.mentions === 1 && rows.find((r) => r.name === "[147] Ana")?.role === "recipient" && rows.find((r) => r.name === "[147] Ben")?.xmin === xmin0.split(",")[1],
      `another role for its own standing row rewrites that row alone, counted as a mention written (${JSON.stringify(r0b)})`);
    const msg0 = await refusedMsg(`SELECT record_thought_entities($1::uuid, 'source:linear', '[{"name":"[147] Cy","type":"person","role":"boss"}]'::jsonb)`, [t0]);
    assert(/an entity's role is one of author, recipient, cc, participant, or null; got boss/.test(msg0) && (await mentionRows(t0)).length === 2,
      `an unknown role is refused before anything is written (${msg0.slice(0, 120)})`);
    await rte(t0, "extract:m@p147", [{ name: "[147] Ana", type: "person", role: "author" }, { name: "[147] Dot", type: "tool" }]);
    rows = await mentionRows(t0);
    assert(rows.find((r) => r.name === "[147] Ana")?.role === "recipient" && rows.find((r) => r.name === "[147] Ana")?.key === "source:linear" && rows.find((r) => r.name === "[147] Dot")?.key === "extract:m@p147",
      `an extraction naming the source's entity leaves its row and its role (${JSON.stringify(rows.map((r) => [r.name, r.key, r.role]))})`);

    // record_thought_mentions: the caller's set, the event under its key.
    const t1 = await thought("[147] Email from Ana to Ben, cc Cy, about Atlas");
    ids.push(t1);
    const SET = [{ name: "[147] Ana", type: "person", role: "author", confidence: 1 }, { name: "[147] Ben", type: "person", role: "recipient", confidence: 1 }, { name: "[147] Cy", type: "person", role: "cc" }];
    const upd = async (id: string) => (await db.query<{ u: string }>(`SELECT updated_at::text AS u FROM thoughts WHERE id = $1::uuid`, [id])).rows[0].u;
    const upd0 = await upd(t1);
    const a1 = await rtm(t1, "gmail-header", SET);
    let evs = (await events(t1)).filter((e) => e.action === "mentions");
    rows = await mentionRows(t1);
    assert(a1.ok === true && a1.added === 3 && a1.removed === 0 && a1.changed === 0 && a1.mentions === 3 && typeof a1.event === "string" && a1.key === "source:api:gmail-header"
        && evs.length === 1 && evs[0].actor_name === "[147] caller" && evs[0].agent === AG && evs[0].origin === "rest"
        && evs[0].diff.key === "source:api:gmail-header" && evs[0].diff.added.map((e: J) => `${e.name}:${e.role}`).join() === "[147] Ana:author,[147] Ben:recipient,[147] Cy:cc" && !("removed" in evs[0].diff) && !("changed" in evs[0].diff)
        && rows.every((r) => r.key === "source:api:gmail-header" && r.agent === AG),
      `the first call adds three under source:api:gmail-header, each row carrying the caller's agent id, and appends one mentions event naming the caller, its door and the three (${JSON.stringify(a1)})`);
    const n1 = await audits(), x1 = rows.map((r) => r.xmin).join();
    const a2 = await rtm(t1, "gmail-header", SET);
    assert(a2.ok === true && a2.added === 0 && a2.removed === 0 && a2.changed === 0 && a2.event === null && (await audits()) === n1 && (await mentionRows(t1)).map((r) => r.xmin).join() === x1,
      `the same set again writes no row and appends no event (${JSON.stringify(a2)})`);
    const a3 = await rtm(t1, "gmail-header", [SET[0], { ...SET[1], role: "cc" }]);
    evs = (await events(t1)).filter((e) => e.action === "mentions");
    const last = evs[evs.length - 1].diff;
    assert(a3.added === 0 && a3.removed === 1 && a3.changed === 1 && a3.mentions === 2 && evs.length === 2 && !("added" in last)
        && last.changed[0].name === "[147] Ben" && last.changed[0].role.before === "recipient" && last.changed[0].role.after === "cc" && last.removed[0].name === "[147] Cy",
      `a re-role and a drop: one event saying which (${JSON.stringify(last)})`);
    const a3c = await rtm(t1, "gmail-header", [{ ...SET[0], confidence: 0.7 }, { ...SET[1], role: "cc" }]);
    const lastc = (await events(t1)).filter((e) => e.action === "mentions").at(-1)!.diff;
    const anaConf = (await db.query<{ c: string }>(`SELECT m.confidence::text AS c FROM thought_entities m JOIN ob1_entities en ON en.id = m.entity_id WHERE m.thought_id = $1::uuid AND en.name = '[147] Ana'`, [t1])).rows[0]?.c;
    assert(a3c.changed === 1 && a3c.added === 0 && a3c.removed === 0 && anaConf === "0.70" && lastc.changed?.length === 1 && lastc.changed[0].name === "[147] Ana"
        && lastc.changed[0].confidence.before === 1 && lastc.changed[0].confidence.after === 0.7 && lastc.changed[0].role.before === "author" && lastc.changed[0].role.after === "author",
      `another confidence for a stated mention is a change: the row takes it and the event says it, the role unmoved (review pass 1: it was dropped) (${JSON.stringify(lastc)})`);
    assert((await upd(t1)) === upd0, "the thought's row is unmoved by every call: updated_at as captured");
    const a4 = await rtm(t1, "gmail-header", []);
    assert(a4.removed === 2 && a4.mentions === 0 && (await mentionRows(t1)).length === 0, `an empty set clears the source's mentions (${JSON.stringify(a4)})`);
    await rtm(t1, "gmail-header", SET);

    // Other passes beside it: an extraction never replaces it, another source's row stands, the caller takes over an extracted row.
    await rte(t1, "extract:m@p147", [{ name: "[147] Ana", type: "person" }, { name: "[147] Atlas", type: "project" }]);
    rows = await mentionRows(t1);
    assert(rows.find((r) => r.name === "[147] Ana")?.key === "source:api:gmail-header" && rows.find((r) => r.name === "[147] Ana")?.role === "author" && rows.some((r) => r.name === "[147] Atlas" && r.key === "extract:m@p147"),
      "an extraction adds its own mentions and leaves the caller's");
    await rte(t1, "source:linear", [{ name: "[147] Dot", type: "tool" }]);
    const a5 = await rtm(t1, "gmail-header", [...SET, { name: "[147] Atlas", type: "project", role: "participant" }, { name: "[147] Dot", type: "tool" }]);
    rows = await mentionRows(t1);
    assert(a5.added === 1 && a5.held_elsewhere === 1 && rows.find((r) => r.name === "[147] Atlas")?.key === "source:api:gmail-header" && rows.find((r) => r.name === "[147] Dot")?.key === "source:linear",
      `the caller naming an extracted entity takes its row over; another source's row stands, counted held_elsewhere (${JSON.stringify(a5)})`);
    const other = await rtm(t1, "authorship", [{ name: "[147] Ana", type: "person", role: "author" }]);
    assert(other.added === 0 && other.held_elsewhere === 1, `another of the caller's sources on the same entity is held elsewhere too: one row per (thought, entity) (${JSON.stringify(other)})`);

    // The gate: a caller's names are an extraction's, not a source system's.
    const t2 = await thought("[147] a second thought");
    ids.push(t2);
    const g = await rtm(t2, "gmail-header", [{ name: "SMD-147", type: "person" }, { name: "2026", type: "topic" }, { name: "[147] Ana", type: "person", role: "author" }]);
    rows = await mentionRows(t2);
    const sameAna = (await db.query<{ n: number }>(`SELECT count(DISTINCT entity_id)::int AS n FROM thought_entities WHERE thought_id = ANY($1::uuid[]) AND entity_id IN (SELECT id FROM ob1_entities WHERE name = '[147] Ana')`, [[t0, t1, t2]])).rows[0].n;
    assert(g.refused === 1 && g.retyped === 1 && rows.some((r) => r.name === "SMD-147" && r.type === "project") && !rows.some((r) => r.name === "2026") && sameAna === 1,
      `a caller's names go through the gate (a number refused, a ticket id retyped to project) and one name and type resolve to one entity across the source's, the caller's and the extraction's thoughts (${JSON.stringify(g)})`);

    // Refusals: nothing written, no event.
    const n2 = await audits(), rows2 = JSON.stringify(await mentionRows(t1));
    const bad: [J, string, number | undefined][] = [
      [await rtm(t1, "Gmail", SET), "BAD_SOURCE", undefined],
      [await rtm(t1, "api:gmail", SET), "BAD_SOURCE", undefined],
      [await rtm(t1, "x".repeat(64), SET), "BAD_SOURCE", undefined],
      [await rtm(t1, "gmail-header", { a: 1 }), "BAD_MENTIONS", undefined],
      [await rtm(t1, "gmail-header", [SET[0], { name: "X", type: "person", mention_role: "author" }]), "BAD_MENTIONS", 1],
      [await rtm(t1, "gmail-header", [{ name: "X", type: "person", role: "boss" }]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", [{ name: " ", type: "person" }]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", [{ name: "X", type: "animal" }]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", [{ name: "X", type: "person", confidence: "high" }]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", [{ name: "X", type: "person", aliases: [1] }]), "BAD_MENTIONS", 0],
      // Review pass 5: no aliases at all — they would fold into the shared entity, recorded in no event.
      [await rtm(t1, "gmail-header", [SET[0], { name: "X", type: "person", aliases: ["Y"] }]), "BAD_MENTIONS", 1],
      [await rtm(t1, "gmail-header", ["X"]), "BAD_MENTIONS", 0],
      [await rtm(t1, "gmail-header", Array.from({ length: 201 }, (_, i) => ({ name: `P${i}`, type: "person" }))), "BAD_MENTIONS", undefined],
      [await rtm("00000000-0000-4000-8000-000000000147", "gmail-header", SET), "NOT_FOUND", undefined],
    ];
    const wrong = bad.filter(([r, code, index]) => r.ok !== false || r.error !== code || r.index !== index);
    assert(wrong.length === 0 && (await audits()) === n2 && JSON.stringify(await mentionRows(t1)) === rows2,
      `each malformed call is refused by its code, BAD_MENTIONS naming the first faulty mention's place, and none writes a row or an event (${wrong.map(([r]) => JSON.stringify(r)).join("; ") || `${bad.length} refused`})`);
    const scalar = await refusedMsg(`SELECT record_thought_mentions($1::uuid, 'gmail-header', '[]'::jsonb, '"[147] caller"'::jsonb)`, [t1]);
    assert(/p_actor must be a JSON object, got string/.test(scalar), `a scalar actor is refused by name (${scalar.slice(0, 80)})`);
    const fourth = await refusedMsg(`SELECT ob1_append_thought_event($1::uuid, 'mention', NULL, '{}'::jsonb, NULL)`, [t1]);
    assert(/thought_audit_action_check/.test(fourth), `an action outside the four is refused by the CHECK (${fourth.slice(0, 100)})`);

    // thought_changes lists them, filters by them, and names its lists.
    const ch = (await db.query<{ action: string; head: string; changed: string[] | null; present: boolean }>(
      `SELECT action, head, changed, present FROM thought_changes(NULL, NULL, '[147] caller', NULL, ARRAY['mentions'], 201)`)).rows;
    assert(ch.length >= 6 && ch.every((c) => c.action === "mentions" && c.present && /^\[147\] (Email from Ana|a second thought)/.test(c.head))
        && ch.some((c) => JSON.stringify(c.changed) === '["changed","removed"]') && ch.some((c) => JSON.stringify(c.changed) === '["added"]'),
      `thought_changes filters by mentions: each with the thought's current text and the lists it holds (${JSON.stringify(ch.map((c) => c.changed))})`);
    const unfiltered = (await db.query<{ n: number }>(`SELECT count(*) FILTER (WHERE action = 'mentions')::int AS n FROM thought_changes(NULL, NULL, '[147] caller', NULL, NULL, 201)`)).rows[0].n;
    assert(unfiltered === ch.length, `…and lists them unfiltered (${unfiltered})`);
    const tcMsg = await refusedMsg(`SELECT * FROM thought_changes(NULL, NULL, NULL, NULL, ARRAY['mention'])`);
    assert(/unknown action mention; the actions are capture, update, delete and mentions/.test(tcMsg), `a misspelt action is refused, the four named (${tcMsg.slice(0, 100)})`);

    // The fold: the order leaves the events out, and a replay rebuilds the row; 095's body lets them in and the replay raises.
    const order = async () => (await db.query<{ id: string; action: string }>(`SELECT id, action FROM ob1_thought_events_in_order($1::uuid[])`, [[t1]])).rows;
    const whole = (await db.query<{ n: number }>(`SELECT count(*) FILTER (WHERE action = 'mentions')::int AS n FROM ob1_thought_events_in_order(NULL)`)).rows[0].n;
    const ord = await order();
    assert(ord.length >= 1 && ord.every((e) => e.action !== "mentions") && whole === 0, `the fold's order leaves the mentions events out, a list and the whole log alike (${ord.length} events)`);
    const image = async () => JSON.stringify((await db.query(`SELECT id, content, content_fingerprint, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts WHERE id = $1::uuid`, [t1])).rows);
    const replay = async (evs: { id: string }[]) => {
      await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER USER`);
      await db.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [t1]);
      await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER USER`);
      for (const e of evs) await db.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [e.id]);
    };
    const before = await image();
    let replayMsg = "";
    const differing = (a: string, b: string) => { const x = JSON.parse(a)[0] ?? {}, y = JSON.parse(b)[0] ?? {}; return Object.keys({ ...x, ...y }).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k])).map((k) => `${k}: ${JSON.stringify(y[k])} → ${JSON.stringify(x[k])}`).join("; "); };
    try { await db.exec("BEGIN"); await replay(ord); const after = await image(); replayMsg = after === before ? "same" : `differs: ${differing(after, before)}`; } catch (e) { replayMsg = (e as Error).message; } finally { await db.exec("ROLLBACK"); }
    assert(replayMsg === "same" && (await image()) === before, `a replay of the thought's events in the fold's order rebuilds its row, updated_at included (${replayMsg.slice(0, 400)})`);
    await reapply("095");
    const ord095 = await order();
    let raised = "";
    try { await db.exec("BEGIN"); await replay(ord095); } catch (e) { raised = (e as Error).message; } finally { await db.exec("ROLLBACK"); }
    assert(ord095.some((e) => e.action === "mentions") && /unknown action mentions/.test(raised),
      `mutant: 095's order re-applied lets the mentions events in, and the replay raises on the first (${raised.slice(0, 100)})`);
    await restoreShipped("ob1_thought_events_in_order");
    assert((await order()).every((e) => e.action !== "mentions"), "the restore puts 162's order back");

    // The redaction: a mentions event's names become the marker and its entity ids null, the key, types and roles
    // kept; 139's body leaves the names.
    const sample = { key: "source:api:x", added: [{ entity_id: "e1", type: "person", name: "Ana", role: "author" }], removed: [{ entity_id: "e2", type: "tool", name: "Dot", role: null }],
                     changed: [{ entity_id: "e3", type: "person", name: "Ben", role: { before: "recipient", after: "cc" } }] };
    const redact = async () => (await db.query<{ d: J }>(`SELECT ob1_audit_redacted_diff($1::jsonb, 'mentions') AS d`, [JSON.stringify(sample)])).rows[0].d;
    const red = await redact();
    assert(JSON.stringify(red) === JSON.stringify({ key: "source:api:x", added: [{ name: "[forgotten]", role: "author", type: "person", entity_id: null }],
                                                    changed: [{ name: "[forgotten]", role: { after: "cc", before: "recipient" }, type: "person", entity_id: null }],
                                                    removed: [{ name: "[forgotten]", role: null, type: "tool", entity_id: null }] }),
      `the redaction turns every entity name in added, removed and changed into the marker and nulls its entity id — an entity another thought mentions outlives the forget (review pass 1) — the key, types and roles kept (${JSON.stringify(red)})`);
    await reapply("139");
    const red139 = await redact();
    assert(JSON.stringify(red139).includes('"Ana"'), "mutant: 139's body re-applied leaves the names (its tombstone arm reads no lists)");
    await restoreShipped("ob1_audit_redacted_diff");
    assert(JSON.stringify(await redact()) === JSON.stringify(red), "the restore puts 162's redaction back");
    const fg = await refusedMsg(`SELECT forget_thought($1::uuid, '{"name": "[147] op"}'::jsonb, false)`, [t1]);
    const left = (await events(t1)).filter((e) => e.action === "mentions");
    const leftText = JSON.stringify(left.map((e) => e.diff));
    const anaLives = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ob1_entities WHERE name = '[147] Ana'`)).rows[0].n;
    assert(fg === "" && left.length >= 4 && !leftText.match(/"\[147\] (Ana|Ben|Cy|Atlas)"/) && leftText.includes("[forgotten]") && !/"entity_id":"[0-9a-f-]{36}"/.test(leftText) && anaLives === 1,
      `forgetting the thought redacts its mentions events' names and entity ids in the log, though Ana, mentioned by another thought, outlives it (${fg.slice(0, 120) || `${left.length} events redacted`})`);

    // The carried writer matters: 141's body re-applied reads no role.
    const t3 = await thought("[147] a third thought");
    ids.push(t3);
    await reapply("141");
    const r141 = await rtm(t3, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
    const rows141 = await mentionRows(t3);
    const role141 = rows141.length === 0 ? "no row" : rows141[0].role;
    await restoreShipped("record_thought_entities");
    assert(r141.added === 1 && role141 === null, `mutant: 141's body re-applied writes the mention with no role (${role141})`);
    await rtm(t3, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
    assert((await mentionRows(t3))[0]?.role === "author", "the restore puts 162's writer back: the same set now takes its role, a change of role");

    // The row lock (review pass 2: nothing held it): an identical repeat writes no row, so only the writer's FOR NO KEY
    // UPDATE marks the thought's row.
    let mine: boolean | string = "unread";
    let review: boolean | string = "unread";
    try {
      await db.exec("BEGIN");
      const again = await rtm(t3, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
      mine = again.added === 0 && again.changed === 0
        // The lock is taken in a subtransaction (the bounded wait's EXCEPTION block, review pass 5), so the row is marked
        // by its id: at or above this transaction's own, where an earlier transaction's lock is below it.
        ? (await db.query<{ m: boolean }>(`SELECT xmax::text::bigint >= pg_current_xact_id()::xid::text::bigint AS m FROM thoughts WHERE id = $1::uuid`, [t3])).rows[0].m
        : `the repeat wrote: ${JSON.stringify(again)}`;
      // Review pass 3: the supersession lock, which forget_thought and delete_thought take first, held too.
      // One connection, so every advisory lock listed is this transaction's (PGlite lists them with no pid).
      review = (await db.query<{ h: boolean }>(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
                                                  AND objid::bigint = (hashtext('ob1:supersession-review')::bigint & 4294967295)) AS h`)).rows[0].h;
    } finally { await db.exec("ROLLBACK"); }
    assert(mine === true, `the writer locks the thought's row before it reads the set, as update_thought does: an identical repeat leaves the row marked by an id of its transaction's own, a subtransaction's (${mine})`);
    assert(review === true, `…and holds the supersession advisory lock, so a forget or a delete, which take it first, never runs beside it: a forget locks entities before the thoughts it touches, and deadlocked against a statement holding one of those thoughts (review pass 3) (${review})`);

    // A merge keeps 053's rule (review pass 2): the caller's row on a thought stands over the extraction's, with its role.
    const t4 = await thought("[147] Bobby wrote to Robert");
    ids.push(t4);
    await rte(t4, "extract:m@p147", [{ name: "[147] Robert", type: "person", confidence: 0.6 }]);
    await rtm(t4, "gmail-header", [{ name: "[147] Bobby", type: "person", role: "author" }]);
    const robert = (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE name = '[147] Robert'`)).rows[0].id;
    const bobby = (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE name = '[147] Bobby'`)).rows[0].id;
    const lineageBefore = (await db.query<{ k: string }>(`SELECT produced_by AS k FROM derivations WHERE artifact_kind = 'entities' AND artifact_id = $1::uuid ORDER BY 1`, [t4])).rows.map((r) => r.k).join();
    const mg = (await db.query<{ r: J }>(`SELECT merge_entities($1::uuid, $2::uuid) AS r`, [robert, bobby])).rows[0].r;
    const after = await mentionRows(t4);
    const lineageAfter = (await db.query<{ k: string }>(`SELECT produced_by AS k FROM derivations WHERE artifact_kind = 'entities' AND artifact_id = $1::uuid ORDER BY 1`, [t4])).rows.map((r) => r.k).join();
    assert(mg.ok === true && mg.mentions_moved === 1 && after.length === 1 && after[0].name === "[147] Robert" && after[0].key === "source:api:gmail-header" && after[0].role === "author"
        && lineageBefore === "extract:m@p147,source:api:gmail-header" && lineageAfter === "source:api:gmail-header",
      `a merge onto an entity the extraction mentions on the thought keeps the caller's row, its key and role, and the extraction's lineage row goes with its last mention (${JSON.stringify(after)}; ${lineageBefore} → ${lineageAfter})`);

    // A re-gate reaches a caller's names (review pass 2): a caller's mention shields no entity, a source system's does.
    const t5 = await thought("[147] a thought naming a year");
    ids.push(t5);
    await db.query(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('topic', '2031', normalize_entity_name('2031')), ('topic', '2032', normalize_entity_name('2032'))`);
    await db.query(`INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key)
                    SELECT $1::uuid, id, 0.5, CASE name WHEN '2031' THEN 'source:api:gmail-header' ELSE 'source:linear' END FROM ob1_entities WHERE name IN ('2031', '2032') AND entity_type = 'topic'`, [t5]);
    const gated = (await db.query<{ r: J }>(`SELECT apply_entity_type_gate() AS r`)).rows[0].r;
    const left2 = (await db.query<{ n: string }>(`SELECT name AS n FROM ob1_entities WHERE name IN ('2031', '2032') ORDER BY 1`)).rows.map((r) => r.n).join();
    assert(gated.ok === true && gated.refused_entities >= 1 && left2 === "2032",
      `apply_entity_type_gate refuses a name a caller's mention held (2031) and leaves one a source system's holds (2032) (${left2}; ${JSON.stringify(gated)})`);
    await db.query(`DELETE FROM thought_entities WHERE thought_id = $1::uuid`, [t5]);
    await db.exec(`DELETE FROM ob1_entities WHERE name = '2032' AND entity_type = 'topic'`);

    // Any withdrawal re-queues the extraction (review passes 5 to 7): the extraction may have named the entity, and
    // its row is gone with the caller's, taken over or dropped under 053's rule while the caller held the entity.
    // Only the recorded key's succeeded claim; a pending, a failed or a retired key's claim is left.
    const keyWas = (await db.query<{ v: string }>(`SELECT value AS v FROM ob1_config WHERE key = 'entity_extraction_key'`)).rows[0]?.v ?? null;
    await db.query(`INSERT INTO ob1_config (key, value) VALUES ('entity_extraction_key', 'extract:m@p147') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    try {
      const t6 = await thought("[147] Ana's note, extracted");
      ids.push(t6);
      const claimOf = async (key: string) => (await db.query<{ s: string; a: number }>(`SELECT status AS s, attempt_count AS a FROM thought_work_claims WHERE thought_id = $1::uuid AND work_type = $2`, [t6, key])).rows[0];
      // 016's trigger pooled the capture under the recorded key already; both claims set succeeded, as an extraction
      // under each key leaves them.
      await db.query(`INSERT INTO thought_work_claims (thought_id, work_type, status, finished_at) VALUES ($1::uuid, 'extract:m@p147', 'succeeded', now()), ($1::uuid, 'extract:old@p1', 'succeeded', now())
                      ON CONFLICT (thought_id, work_type) DO UPDATE SET status = 'succeeded', finished_at = now(), ttl_expires_at = NULL`, [t6]);
      await rte(t6, "extract:m@p147", [{ name: "[147] Ana", type: "person" }]);
      const took = await rtm(t6, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }, { name: "[147] Only Caller", type: "person" }]);
      const tookEv = (await events(t6)).filter((x) => x.action === "mentions").at(-1)!.diff;
      const tookRows = await mentionRows(t6);
      // Withdrawing the mention only the caller held re-queues all the same, the retired key's claim left (review
      // pass 7: nothing kept tells it from one the extraction named).
      const callerOnly = await rtm(t6, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
      const afterCallerOnly = await claimOf("extract:m@p147"), oldAfter = await claimOf("extract:old@p1");
      // A claim already pending is not touched again: the second withdrawal re-queues nothing.
      const withdrawn = await rtm(t6, "gmail-header", []);
      const claim = await claimOf("extract:m@p147");
      assert(took.added === 2 && took.took_over === 1 && took.requeued === 0 && tookRows.find((r) => r.name === "[147] Ana")?.key === "source:api:gmail-header"
          && tookEv.added.find((x: J) => x.name === "[147] Ana")?.took_over === "extract:m@p147" && !("took_over" in tookEv.added.find((x: J) => x.name === "[147] Only Caller"))
          && callerOnly.removed === 1 && callerOnly.requeued === 1 && afterCallerOnly?.s === "pending" && oldAfter?.s === "succeeded"
          && withdrawn.removed === 1 && withdrawn.requeued === 0 && claim?.s === "pending" && (await mentionRows(t6)).length === 0,
        `a statement taking the extraction's row over says so (took_over); a withdrawal sends the recorded key's succeeded claim back to the pool, the retired key's left, and one already pending is not touched (${JSON.stringify([took.took_over, callerOnly.requeued, withdrawn.requeued, afterCallerOnly, oldAfter, claim])})`);
      // A failed claim is the operator's to return: a withdrawal leaves it.
      await db.query(`UPDATE thought_work_claims SET status = 'failed', attempt_count = 3, last_error = 'boom', finished_at = now() WHERE thought_id = $1::uuid AND work_type = 'extract:m@p147'`, [t6]);
      await rte(t6, "extract:m@p147", [{ name: "[147] Ana", type: "person" }]);
      await rtm(t6, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
      const again = await rtm(t6, "gmail-header", []);
      const failed = await claimOf("extract:m@p147");
      assert(again.removed === 1 && again.requeued === 0 && failed?.s === "failed" && failed.a === 3,
        `a withdrawal leaves a failed claim failed, its attempts counted (${JSON.stringify([again.requeued, failed])})`);
      // Review pass 7: the caller first, the extraction after — its Ana dropped under 053's rule — then the withdrawal:
      // the extraction ran while the caller held Ana, so it may have named her, and goes back to the pool.
      const t8 = await thought("[147] Ana wrote first, extracted after");
      ids.push(t8);
      await rtm(t8, "gmail-header", [{ name: "[147] Ana", type: "person", role: "author" }]);
      await rte(t8, "extract:m@p147", [{ name: "[147] Ana", type: "person" }, { name: "[147] Launch", type: "project" }]);
      await db.query(`INSERT INTO thought_work_claims (thought_id, work_type, status, finished_at) VALUES ($1::uuid, 'extract:m@p147', 'succeeded', clock_timestamp())
                      ON CONFLICT (thought_id, work_type) DO UPDATE SET status = 'succeeded', finished_at = clock_timestamp(), ttl_expires_at = NULL`, [t8]);
      const late = await rtm(t8, "gmail-header", []);
      const lateClaim = (await db.query<{ s: string }>(`SELECT status AS s FROM thought_work_claims WHERE thought_id = $1::uuid AND work_type = 'extract:m@p147'`, [t8])).rows[0];
      assert(late.removed === 1 && late.requeued === 1 && lateClaim?.s === "pending",
        `a withdrawal after an extraction that ran while the caller held the entity re-queues it, whichever wrote first (review pass 7) (${JSON.stringify([late.requeued, lateClaim])})`);
    } finally {
      if (keyWas === null) await db.exec(`DELETE FROM ob1_config WHERE key = 'entity_extraction_key'`);
      else await db.query(`UPDATE ob1_config SET value = $1 WHERE key = 'entity_extraction_key'`, [keyWas]);
    }

    // A merge takes a key's lineage row with its last row on the thought, whatever the key (review pass 7).
    const t9 = await thought("[147] Bob and Robert, two sources");
    ids.push(t9);
    await rtm(t9, "gmail-header", [{ name: "[147] Bob Builder", type: "person" }]);
    await rtm(t9, "cal", [{ name: "[147] Robert Builder", type: "person" }]);
    const keysOn = async () => (await db.query<{ k: string }>(`SELECT produced_by AS k FROM derivations WHERE artifact_kind = 'entities' AND artifact_id = $1::uuid ORDER BY 1`, [t9])).rows.map((r) => r.k).join();
    const lineageWas = await keysOn();
    const robertId = (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE name = '[147] Robert Builder'`)).rows[0].id;
    const bobId = (await db.query<{ id: string }>(`SELECT id::text FROM ob1_entities WHERE name = '[147] Bob Builder'`)).rows[0].id;
    await db.query(`SELECT merge_entities($1::uuid, $2::uuid)`, [robertId, bobId]);
    const lineageNow = await keysOn();
    assert(lineageWas === "source:api:cal,source:api:gmail-header" && lineageNow === "source:api:cal" && (await mentionRows(t9)).map((r) => r.key).join() === "source:api:cal",
      `a merge dropping a source's last row on a thought takes that key's lineage row with it (${lineageWas} → ${lineageNow})`);

    // A caller's pass adds no alias to a shared entity, its spelling included (review pass 6).
    const aliasesOf = async (name: string) => (await db.query<{ a: string[] }>(`SELECT aliases AS a FROM ob1_entities WHERE name = $1`, [name])).rows[0]?.a ?? null;
    const t7 = await thought("[147] a thought naming Ana in another case");
    ids.push(t7);
    const aliasBefore = JSON.stringify(await aliasesOf("[147] Ana"));
    const spelt = await rtm(t7, "gmail-header", [{ name: "[147] ANA", type: "person", role: "author" }]);
    assert(spelt.added === 1 && JSON.stringify(await aliasesOf("[147] Ana")) === aliasBefore && (await mentionRows(t7))[0]?.name === "[147] Ana",
      `a caller's other spelling resolves to the entity and adds no alias to it (${aliasBefore} → ${JSON.stringify(await aliasesOf("[147] Ana"))})`);

    // The lists the operation's schema reads (SMD-3339 PR 2; server-portable/mentions.ts): its types are 016's and the
    // extractor's, its roles the column's CHECK, in order. test-rest-sql [35] holds the schema itself to 162, case by case.
    const roleCheck = (await db.query<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'thought_entities_mention_role_check'`)).rows[0]?.d ?? "";
    assert(JSON.stringify(MENTION_TYPES) === JSON.stringify(ENTITY_TYPES) && JSON.stringify([...roleCheck.matchAll(/'([a-z]+)'/g)].map((m) => m[1])) === JSON.stringify(MENTION_ROLES),
      `mentions.ts's types are entities.ts's, its roles the column's CHECK's in order (its bounds are held to 162 in test-rest-sql [35]) (${JSON.stringify(MENTION_TYPES)} | ${roleCheck})`);

    // A re-apply is a no-op: one action CHECK, one writer of each name, t3's rows and the log's length as they were.
    const state = async () => JSON.stringify([(await db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'thought_audit'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ 'capture'`)).rows,
      await functionsNamed("record_thought_mentions"), await functionsNamed("record_thought_entities"), await mentionRows(t3), await audits()]);
    const kept = await state();
    await reapply(file.slice(0, 4));
    assert((await state()) === kept, `a re-apply is a no-op: one action CHECK, one writer of each name, the third thought's rows and the log's length as they were (${kept.slice(0, 120)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await restoreShipped("record_thought_entities", "ob1_thought_events_in_order", "ob1_audit_redacted_diff", "thought_changes").catch(() => {});
    await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER USER`).catch(() => {});
    await db.query(`DELETE FROM thoughts WHERE id = ANY($1::uuid[])`, [ids]).catch(() => {});
    await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER USER`).catch(() => {});
    await db.exec(`DELETE FROM ob1_entities e WHERE (e.name LIKE '[147]%' OR e.name = 'SMD-147') AND NOT EXISTS (SELECT 1 FROM thought_entities m WHERE m.entity_id = e.id)`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[147]%'`).catch(() => {});
  }
}

console.log("\n[148] Migration 163: the settled parts' listing — list_settled_parts lists the parts in one status (NULL: every status), oldest judged first and ties by id, each as its row holds it with who decided it, both thoughts as they are now with their first 200 characters and whether the text goes on beyond them, whether each text has moved, its trust and the thought that supersedes it now, its newest successor, and the whole-thought proposal on its pair, one the pass itself settled marked as the pass's with the settle's note; each quote shown in its thought's text with the context asked for either side and whether the text goes on beyond it, at the text's edges and at its first place as whole words (ob1_quote_place, held to the pass's own rule), read as the part's identity reads a statement where the text holds it in other capitals or spacing; a text that has not moved since the part was judged is not judged again (ob1_part_quote_place), and one that has moved is said to have lost a quote it no longer holds as whole words, a letter or a digit standing beside one of its ends (one that goes on past a punctuation mark is still held: SMD-4638); the statement read in the holder's text and the showing words in the other's; one pass's by its key; a keyset cursor of two values with page_key and remaining, a partial one refused by name; the page capped at 200 and the context at 500; the index on (status, judged_at, id); a re-apply a no-op (SMD-4446)");
{
  const file = files.find((f) => f.endsWith("_parts_listing.sql")) ?? "no _parts_listing.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const SIG = "list_settled_parts(text, int, text, timestamptz, uuid, int)";
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  // settle_stale_part's file comes with the parts' own (CARRIES): it amends three of the catalog comments that file
  // writes, and restored without it they stood as that file left them to the suite's end (review pass 5, which
  // named the function here; review pass 6 put the rule in the helper, for every restore that reaches the file).
  const restored148 = await restoreShipped("list_settled_parts", "record_settled_part", "review_settled_part", "record_supersession_proposal", "update_thought");
  // What 154 adds to the comments 151 writes, read as the restore leaves them: the files it ran are printed only.
  const comments148 = await one<{ t: string | null; s: string | null }>(`SELECT obj_description('settled_parts'::regclass, 'pg_class') AS t,
    col_description('settled_parts'::regclass, (SELECT attnum::int FROM pg_attribute WHERE attrelid = 'settled_parts'::regclass AND attname = 'status')) AS s`);
  // Two of this section's thoughts begin with white space (the row that reads a page's own fingerprint): the
  // cleanup reads past it. Left standing, their part's lineage row fails the next section's restore of an older
  // file, whose CHECK on a lineage row's kind names no part.
  const MINE = `btrim(content, E' \n\t') LIKE '[148]%'`;
  await db.exec(`DELETE FROM thoughts WHERE ${MINE}`);
  await db.exec(`SELECT set_agent_kind('[148] op', 'operator'); INSERT INTO ob1_agents (label) VALUES ('[148] late') ON CONFLICT DO NOTHING`);

  try {
    // The shape: one function, STABLE and SECURITY INVOKER, its columns in order, its comment, its four sentinels,
    // and the index; and the two helpers it asks, beside it.
    const meta = await one<{ d: boolean; v: string; cols: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v,
        array_to_string(array(SELECT n FROM unnest(p.proargnames, p.proargmodes) AS u(n, m) WHERE m = 't'), ',') AS cols FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const body = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
    const COLS = "id,status,holder,statement,shown_by,word,word_group,reason,judge_key,judged_at,reviewed_at,review_note,reviewed_by,reviewed_by_agent,reviewed_by_kind,reviewed_by_kind_now,"
      + "older_id,older_created_at,older_head,older_head_more,older_edited,older_trust,older_superseded_by,newer_id,newer_created_at,newer_head,newer_head_more,newer_edited,newer_trust,newer_superseded_by,"
      + "statement_in_text,statement_before,statement_after,statement_more_before,statement_more_after,shown_by_in_text,shown_by_before,shown_by_after,shown_by_more_before,shown_by_more_after,"
      + "whole_id,whole_status,whole_verdict,whole_superseding_id,whole_by_pass,whole_note,page_key,remaining";
    // The helper the listing asks where a text says a quote: one function, this file's, IMMUTABLE and PARALLEL SAFE, in plpgsql.
    const PLACE_SIG = "ob1_quote_place(text, text)";
    const place = await one<{ d: boolean; v: string; par: string; lang: string; src: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v, p.proparallel AS par, l.lanname AS lang, p.prosrc AS src
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = $1::regprocedure`, [PLACE_SIG]);
    const placeComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [PLACE_SIG])).c ?? "";
    // …and the one a part's reader asks (review pass 3): a text the part was judged at is not judged again.
    const PART_PLACE_SIG = "ob1_part_quote_place(text, text, boolean)";
    const partPlace = await one<{ d: boolean; v: string; par: string; lang: string; src: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v, p.proparallel AS par, l.lanname AS lang, p.prosrc AS src
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = $1::regprocedure`, [PART_PLACE_SIG]);
    const partPlaceComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [PART_PLACE_SIG])).c ?? "";
    const index = (await one<{ d: string | null }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'settled_parts_listing_idx'`))?.d ?? "";
    assert((await functionsNamed("list_settled_parts")) === 1 && meta.d === false && meta.v === "s" && meta.cols === COLS
        && new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(comment) && /ob1:parts-listing/.test(body) && /ob1:a-quote-is-read-as-the-identity-reads-it/.test(body)
        && /ob1:a-page-reads-each-thought-once/.test(body) && /ob1:each-place-is-asked-once/.test(body)
        // What no row of results can show, read from the source: the fold is made in the list of the subquery that
        // selects the page's thoughts, kept whole, so it is not repeated at each of its readers and no thought outside
        // the page is folded. (That the places are asked once a row, and that the page keeps its order, were read
        // from the source too until review pass 2: rows below hold both by behaviour.)
        && /lower\(regexp_replace\(t\.content, '\\s\+', ' ', 'g'\)\) AS folded,[^;]*?\n\s+OFFSET 0\) y\n/.test(body)
        // The pass's settle marker is one string here too, as in rebuild_derived and the settle ([61]).
        && body.split(`review_note LIKE '${PASS_SETTLED_PREFIX}%'`).length === 2
        && (await functionsNamed("ob1_quote_place")) === 1 && place.d === false && place.v === "i" && place.par === "s" && place.lang === "plpgsql"
        && /ob1:a-quote-stands-as-whole-words/.test(place.src) && /ob1:an-end-the-pass-took-in-is-not-asked/.test(place.src) && new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(placeComment)
        && (await functionsNamed("ob1_part_quote_place")) === 1 && partPlace.d === false && partPlace.v === "i" && partPlace.par === "s" && partPlace.lang === "plpgsql"
        && /ob1:a-text-the-part-was-judged-at-is-not-judged-again/.test(partPlace.src) && new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(partPlaceComment)
        && /ON (public\.)?settled_parts USING btree \(status, judged_at, id\)$/.test(index),
      `one list_settled_parts, STABLE and SECURITY INVOKER, its ${COLS.split(",").length} columns in order, its comment naming ${NUM}, the four sentinels and the pass's settle marker once, the fold in a subquery kept whole, the index on (status, judged_at, id); one ob1_quote_place, IMMUTABLE, PARALLEL SAFE and SECURITY INVOKER in plpgsql, with its two sentinels and its comment, and one ob1_part_quote_place beside it, declared alike, with its sentinel and its comment (${meta.d}/${meta.v}; ${place.d}/${place.v}/${place.par}/${place.lang}; ${index.slice(-60)})`);

    type Row = {
      id: string; status: string; holder: string; statement: string; shown_by: string; word: string; word_group: string; reason: string; judge_key: string; review_note: string | null;
      judged_at: Date | string; reviewed_at: Date | string | null; older_head_more: boolean; newer_head_more: boolean;
      reviewed_by: string | null; reviewed_by_agent: boolean; reviewed_by_kind: string | null; reviewed_by_kind_now: string | null;
      older_id: string; older_created_at: Date | string; older_head: string; older_edited: boolean; older_trust: string | null; older_superseded_by: string | null;
      newer_id: string; newer_created_at: Date | string; newer_head: string; newer_edited: boolean; newer_trust: string | null; newer_superseded_by: string | null;
      statement_in_text: boolean; statement_before: string | null; statement_after: string | null; statement_more_before: boolean | null; statement_more_after: boolean | null;
      shown_by_in_text: boolean; shown_by_before: string | null; shown_by_after: string | null; shown_by_more_before: boolean | null; shown_by_more_after: boolean | null;
      whole_id: string | null; whole_status: string | null; whole_verdict: string | null; whole_superseding_id: string | null; whole_by_pass: boolean | null; whole_note: string | null; page_key: string; remaining: string | number;
    };
    const JUDGE = "consolidate:stub+writer@p4d6", OTHER = "consolidate:other+writer@p4d6", PAGED = "consolidate:paged+writer@p4d6";
    const list = (status: string | null, limit: number | null, key: string | null, o: { after?: (string | null)[]; context?: number | null } = {}) =>
      q<Row>(`SELECT * FROM list_settled_parts($1::text, $2::int, $3::text, $4::timestamptz, $5::uuid, $6::int)`,
        [status, limit, key, o.after?.[0] ?? null, o.after?.[1] ?? null, o.context === undefined ? 12 : o.context]);
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer" });
    type T = { id: string };
    const cap = async (content: string, at: number, trust?: string) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp", ...(trust ? { trust } : {}) }, embedding_model: EMBEDDING_MODEL }), unit(at)])).r.id;
    const edit = async (id: string, content: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [id, content])).r;
    const PART = (n: number) => `record_settled_part($1::uuid, $2::uuid, $${n}, $${n + 1}, $${n + 2}, $${n + 3}, $${n + 4}, $${n + 5}, content_fingerprint_of((SELECT content FROM thoughts WHERE id = $1::uuid)), content_fingerprint_of((SELECT content FROM thoughts WHERE id = $2::uuid)), '${RECIPE}'::jsonb)`;
    type Rec = { action?: string; id?: string };
    const made = (r: Rec) => { if (r.action !== "recorded" || !r.id) throw new Error(`not recorded: ${JSON.stringify(r)}`); return r.id; };
    // One part, a statement of its own.
    const part = async (o: string, n: string, holder: string, statement: string, shown: string, word: string, reason: string, key = JUDGE) =>
      made((await one<{ r: Rec }>(`SELECT ${PART(3)} AS r`, [o, n, holder, statement, shown, word, reason, key])).r);

    const O1 = await cap("[148] The exporter ships on Friday. The count stands at 40. The review is open. Once more: The count stands at 40.", 90);
    const N1 = await cap("[148] the exporter shipped on Thursday; the count is 52 now; the review closed on Monday", 91);
    const O2 = await cap("[148] rota: Ana covers Monday; the pager is with Ben", 92);
    const N2 = await cap("[148] rota changed: Cy covers Monday; the pager went to Dee", 93);
    const pA = await part(O1, N1, "older", "The exporter ships on Friday", "the exporter shipped on Thursday", "implements", "[148] reason A");
    const pB = await part(O1, N1, "older", "The count stands at 40", "the count is 52 now", "updates", "[148] reason B");
    const pC = await part(O1, N1, "newer", "the review closed on Monday", "The review is open", "corrects", "[148] reason C");
    const pD = await part(O2, N2, "older", "Ana covers Monday", "Cy covers Monday", "revises", "[148] reason D");
    const pE = await part(O2, N2, "older", "the pager is with Ben", "the pager went to Dee", "withdraws", "[148] reason E", OTHER);
    const byId = (rows: Row[]) => new Map(rows.map((r) => [r.id, r]));

    // Each part as its row holds it, and both thoughts as they are: the default lists the pending ones.
    const first = byId(await list("pending", 50, JUDGE));
    const a = first.get(pA)!, b = first.get(pB)!, c = first.get(pC)!, d = first.get(pD)!;
    assert(first.size === 4 && !first.has(pE) && a.status === "pending" && a.holder === "older" && a.statement === "The exporter ships on Friday" && a.shown_by === "the exporter shipped on Thursday"
        && a.word === "implements" && a.word_group === "done_or_settled" && c.word_group === "no_longer_holds" && a.reason === "[148] reason A" && a.judge_key === JUDGE
        && a.reviewed_by === null && a.reviewed_by_agent === false && a.reviewed_by_kind === null && a.reviewed_by_kind_now === null
        && a.older_id === O1 && a.newer_id === N1 && d.older_id === O2 && d.newer_id === N2 && a.older_head === "[148] The exporter ships on Friday. The count stands at 40. The review is open. Once more: The count stands at 40."
        && a.newer_head.startsWith("[148] the exporter shipped on Thursday") && !a.older_edited && !a.newer_edited && a.whole_id === null && a.whole_status === null,
      `the pending parts of one pass, each as its row holds it: the holder, both quotes, the word and its group, the reason and the key, no reviewer, and both thoughts with their heads, neither moved, no whole-thought proposal (${first.size} listed)`);

    // A quote in its text: the context asked for either side, at the text's edges, and the first place of a statement
    // the text says twice. The statement is read in the holder's text and the showing words in the other's.
    assert(a.statement_in_text && a.statement_before === "[148] " && a.statement_after === ". The count "
        && a.shown_by_in_text && a.shown_by_before === "[148] " && a.shown_by_after === "; the count "
        && b.statement_before === " on Friday. " && b.statement_after === ". The review"
        && c.holder === "newer" && c.statement_in_text && c.statement_before === " is 52 now; " && c.statement_after === ""
        && c.shown_by_in_text && c.shown_by_before === "ands at 40. " && c.shown_by_after === ". Once more:"
        // Whether the text goes on beyond each context: not before one that starts the text, nor after one that ends it.
        && a.statement_more_before === false && a.statement_more_after === true && c.statement_more_before === true && c.statement_more_after === false && c.shown_by_more_before === true && c.shown_by_more_after === true,
      `each quote in its thought's text with twelve characters either side, and whether the text goes on beyond them: at the text's start, at its end (an empty context), a statement said twice at its first place, and a newer holder's statement read in the newer text with its showing words in the older (${JSON.stringify([a.statement_before, a.statement_after, b.statement_before, c.statement_before, c.statement_after, c.shown_by_before, a.statement_more_before, a.statement_more_after, c.statement_more_after])})`);

    // The context's bounds: 120 for NULL, none at zero or below, 500 at most.
    const LONG_O = await cap(`[148] ${"x".repeat(700)} the long statement stands here ${"y".repeat(700)}`, 94);
    const LONG_N_TEXT = `[148] the long statement was withdrawn ${"z".repeat(300)}`;
    const LONG_N = await cap(LONG_N_TEXT, 95);
    const pL = await part(LONG_O, LONG_N, "older", "the long statement stands here", "the long statement was withdrawn", "withdraws", "[148] reason L");
    const ctx = async (context: number | null) => { const r = byId(await list("pending", 50, JUDGE, { context })).get(pL)!; return `${r.statement_before?.length}/${r.statement_after?.length}`; };
    assert((await ctx(null)) === "120/120" && (await ctx(0)) === "0/0" && (await ctx(-5)) === "0/0" && (await ctx(7)) === "7/7" && (await ctx(500)) === "500/500" && (await ctx(5000)) === "500/500",
      `the context is 120 characters either side for NULL, none at zero or below, as many as asked up to 500, and 500 past that (${await ctx(null)}, ${await ctx(0)}, ${await ctx(7)}, ${await ctx(5000)})`);
    // A thought's head is its first 200 characters, each side's own.
    const longRow = byId(await list("pending", 50, JUDGE)).get(pL)!;
    assert(longRow.older_head === `[148] ${"x".repeat(194)}` && longRow.newer_head === LONG_N_TEXT.slice(0, 200) && longRow.older_head.length === 200 && longRow.newer_head.length === 200
        // …and whether the text goes on beyond it is said beside it (review pass 4): both of these do, and neither thought of the first pair.
        && longRow.older_head_more === true && longRow.newer_head_more === true && a.older_head_more === false && a.newer_head_more === false,
      `each thought's head is its own first 200 characters, with whether its text goes on beyond them (${longRow.older_head.length}, ${longRow.newer_head.length}; ${longRow.older_head_more}/${longRow.newer_head_more}, ${a.older_head_more}/${a.newer_head_more})`);

    // A text edited in capitals and spacing alone still holds the statement as the part's identity reads it: not
    // edited by its fingerprint, in the text, and no context, the row's own characters being no longer there.
    await edit(O2, "[148] rota:  ANA   covers monday; the pager is with Ben");
    const folded = byId(await list("pending", 50, JUDGE)).get(pD)!;
    assert(!folded.older_edited && folded.statement_in_text && folded.statement_before === null && folded.statement_after === null && folded.statement_more_before === null && folded.statement_more_after === null
        && folded.shown_by_in_text && folded.shown_by_before === "ta changed: ",
      `a text edited in capitals and spacing alone: not edited by its fingerprint, the statement still in the text as the identity reads it, with no context and no word of more text; the other quote as before (${folded.older_edited}, ${folded.statement_in_text}, ${folded.statement_before}, ${folded.statement_more_before})`);
    // An edit that takes the showing words out of the newer text: that side reads edited and its quote gone, and
    // the statement's side is as it was.
    await edit(N1, "[148] the exporter shipped on Thursday; the count was corrected; the review closed on Monday");
    const moved = byId(await list("pending", 50, JUDGE));
    assert(moved.get(pB)!.newer_edited && !moved.get(pB)!.older_edited && !moved.get(pB)!.shown_by_in_text && moved.get(pB)!.shown_by_before === null && moved.get(pB)!.statement_in_text && moved.get(pB)!.statement_before === " on Friday. "
        && moved.get(pA)!.newer_edited && moved.get(pA)!.shown_by_in_text && moved.get(pA)!.shown_by_before === "[148] ",
      `an edit that takes one quote out of the newer text: every part of the pair reads that side edited, the quote that left is said gone with no context, and one still there is shown (${moved.get(pB)!.shown_by_in_text}, ${moved.get(pA)!.shown_by_in_text})`);

    // The statuses: a decision leaves the pending listing and joins its own, with who decided it; NULL lists every
    // status; a word that is no status lists nothing. The reviewer's kind is the one recorded at the decision, and
    // the registry's now beside it for a key classified after it decided.
    const agent = async (label: string) => (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).id;
    const decide = async (id: string, decision: string, label: string, note: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT review_settled_part($1::uuid, $2, $3, $4::jsonb, true) AS r`, [id, decision, note, JSON.stringify({ name: label, agent_id: await agent(label) })])).r;
    await decide(pA, "reject", "[148] op", "[148] not settled");
    await decide(pC, "accept", "[148] late", "[148] agreed");
    await db.exec(`SELECT set_agent_kind('[148] late', 'agent')`);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const rejected = await list("rejected", 50, JUDGE), accepted = await list("accepted", 50, JUDGE), pending = await list("pending", 50, JUDGE), every = await list(null, 50, JUDGE);
    assert(rejected.length === 1 && rejected[0].id === pA && rejected[0].reviewed_by === "[148] op" && rejected[0].reviewed_by_agent === true && rejected[0].reviewed_by_kind === "operator" && rejected[0].review_note === "[148] not settled"
        && accepted.length === 1 && accepted[0].id === pC && accepted[0].reviewed_by === "[148] late" && accepted[0].reviewed_by_agent === true && accepted[0].reviewed_by_kind === null && accepted[0].reviewed_by_kind_now === "agent"
        && pending.map((r) => r.id).sort().join() === [pB, pD, pL].sort().join() && every.length === 5 && (await list("nonsense", 50, JUDGE)).length === 0,
      `a rejected part is listed under rejected with its reviewer, kind and note, an accepted one with the registry's kind now where its key was classified after it decided; pending lists the rest, NULL all five, and a word that is no status none (${rejected.length}/${accepted.length}/${pending.length}/${every.length})`);
    // Review pass 4. When a part was decided is its own column's: the row's own time on a decided part, and none
    // on an undecided one. No suite read the value through the function, whose columns come by position, and the
    // judged time given twice passed them all: an undecided part then carried a time, and a decided one the day
    // it was judged. Each time is compared where it is stored.
    const timed = await q<{ status: string; decided: boolean | null; judged: boolean }>(`SELECT l.status, l.reviewed_at = s.reviewed_at AS decided, l.judged_at = s.judged_at AS judged
        FROM list_settled_parts(NULL::text, 50, $1::text, NULL::timestamptz, NULL::uuid, 12) l JOIN settled_parts s ON s.id = l.id`, [JUDGE]);
    assert(timed.length === 5 && timed.every((r) => r.judged === true && r.decided === (r.status === "pending" ? null : true)) && timed.filter((r) => r.decided === true).length === 2
        && pending.every((r) => r.reviewed_at === null) && rejected[0].reviewed_at !== null && accepted[0].reviewed_at !== null,
      `when a part was decided is the row's own time, read through the listing: on the two decided parts, and none on the three undecided (${timed.map((r) => `${r.status} ${r.decided}`).sort().join(", ")})`);

    // One pass's parts by its key exactly; NULL lists every pass.
    const others = await list("pending", 50, OTHER);
    const both = (await list("pending", 200, null)).filter((r) => r.reason.startsWith("[148]"));
    assert(others.length === 1 && others[0].id === pE && both.length === 4 && (await list("pending", 50, "consolidate:stub")).length === 0,
      `the judge key selects one pass's parts exactly, a prefix of a key none, and NULL every pass (${others.length}, ${both.length})`);

    // The whole-thought proposal on a part's pair: none, then pending with its verdict, then accepted with the
    // thought that stands.
    const whole = String((await one<{ id: string }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.8, '[148] whole', 0.9, $3::text) AS id`, [O2, N2, JUDGE])).id);
    // Two proposals that each share one thought with the first pair and are not its own: a part names neither.
    for (const [o, n] of [[O1, N2], [O2, N1]]) await db.query(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.7, '[148] another pair', 0.9, $3::text)`, [o, n, JUDGE]);
    const besideRows = await list("pending", 50, JUDGE);
    const beside = byId(besideRows);
    await db.query(`SELECT review_supersession_proposal($1::uuid, 'accept', NULL, NULL, NULL, true)`, [whole]);
    const besideAccepted = byId(await list("pending", 50, JUDGE));
    assert(beside.get(pD)!.whole_id === whole && beside.get(pD)!.whole_status === "pending" && beside.get(pD)!.whole_verdict === "newer_supersedes_older" && beside.get(pD)!.whole_superseding_id === null
        && beside.get(pB)!.whole_id === null && besideRows.length === 3 && besideAccepted.get(pD)!.whole_status === "accepted" && besideAccepted.get(pD)!.whole_superseding_id === N2
        // No reviewer's decision is the pass's settle, and a pair with no proposal says neither.
        && beside.get(pD)!.whole_by_pass === false && besideAccepted.get(pD)!.whole_by_pass === false && beside.get(pB)!.whole_by_pass === null
        // The accept made the newer thought supersede the older: the older side names it, and nothing supersedes the newer.
        && beside.get(pD)!.older_superseded_by === null && besideAccepted.get(pD)!.older_superseded_by === N2 && besideAccepted.get(pD)!.newer_superseded_by === null,
      `a part names the whole-thought proposal on its own pair, pending with its verdict and then accepted with the thought that stands, which its older side then names as what supersedes it; a proposal on a pair that shares only one of its thoughts is not its own, and lists no part twice (${beside.get(pD)!.whole_status} → ${besideAccepted.get(pD)!.whole_status}; ${besideRows.length} listed; ${besideAccepted.get(pD)!.older_superseded_by === N2})`);

    // The order and the cursor: 207 rows of one pass, written by hand with their times, three times shared by many
    // rows so ties fall inside pages and across their edges. Each row once, oldest first and ties by id, as this
    // row's own sort of the times and ids gives them; remaining counts from each page's first row on.
    await db.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at)
                    SELECT $1::uuid, $2::uuid, 'older', '[148] paged statement ' || g, '[148] shown ' || g, 'updates', '[148] paged', 'fp-o', 'fp-n', $3::text,
                           timestamptz '2026-10-01 00:00:00.123456+00' + make_interval(secs => (g % 3))
                      FROM generate_series(1, 207) g`, [O1, N1, PAGED]);
    const stored = await q<{ id: string; us: string }>(`SELECT id::text AS id, (extract(epoch FROM judged_at) * 1000000)::bigint::text AS us FROM settled_parts WHERE judge_key = $1`, [PAGED]);
    const order = stored.sort((x, y) => (BigInt(x.us) < BigInt(y.us) ? -1 : BigInt(x.us) > BigInt(y.us) ? 1 : x.id < y.id ? -1 : 1)).map((r) => r.id);
    const walk = async (limit: number, status: string | null = "pending") => {
      const seen: string[] = [], remainings: number[] = [];
      let after: string[] | undefined;
      for (let n = 0; n < 100; n++) {
        const rows = await list(status, limit, PAGED, { after });
        seen.push(...rows.map((r) => r.id));
        remainings.push(rows.length ? Number(rows[0].remaining) : 0);
        if (!rows.length || Number(rows[0].remaining) <= rows.length) break;
        after = JSON.parse(rows[rows.length - 1].page_key) as string[];
      }
      return { seen, remainings };
    };
    const w200 = await walk(1000), w7 = await walk(7);
    assert(order.length === 207 && new Set(stored.map((r) => r.us)).size === 3 && w200.seen.join() === order.join() && w200.remainings.join() === "207,7",
      `a page is 200 rows at most, whatever is asked: every row once, oldest judged first and ties by id, in two pages, remaining 207 then 7 (${w200.remainings.join()})`);
    assert(w7.seen.join() === order.join() && new Set(w7.seen).size === 207 && w7.remainings[0] === 207 && w7.remainings.at(-1)! <= 7,
      `pages of 7: every row once, in order, across ${w7.remainings.length} pages whose edges fall inside ties on judged_at`);
    // Review pass 2. The page's own ORDER BY, held by behaviour. With nested loops off the join gives the page's rows
    // in another order, and both walks still give every row once in the listing's order. (A row read the ORDER BY
    // from the function's source, on the ground that no plan this suite can make reorders the page. This setting
    // makes one: with the ORDER BY taken out, both walks fail here and pass above.)
    let o200: Awaited<ReturnType<typeof walk>> | null = null, o7: Awaited<ReturnType<typeof walk>> | null = null;
    await db.exec(`SET enable_nestloop = off`);
    try { o200 = await walk(1000); o7 = await walk(7); } catch { /* the row fails */ } finally { await db.exec(`RESET enable_nestloop`); }
    assert(o200 !== null && o7 !== null && o200.seen.join() === order.join() && o200.remainings.join() === "207,7" && o7.seen.join() === order.join(),
      `the page's rows come in the listing's order under a plan that joins them in another: both walks again with nested loops off (${o200?.remainings.join() ?? "threw"})`);
    // Review pass 4. The page is chosen by time and then id, whatever the plan reads it from. Every walk above lists
    // one status, which the index hands over already tied by id, so the page's own tie by id was held by nothing:
    // without it a walk of every status, which no index orders, skipped the rows a tie placed before its cursor.
    const all200 = await walk(1000, null), all7 = await walk(7, null);
    assert(all200.seen.join() === order.join() && all200.remainings.join() === "207,7" && all7.seen.join() === order.join() && new Set(all7.seen).size === 207,
      `a walk of every status gives each row once, oldest judged first and ties by id, in pages of 200 and of 7 (${all200.seen.length} and ${new Set(all7.seen).size} of 207; ${all200.remainings.join()})`);
    // …and what a call that names neither gets: the pending parts, 20 a page, with 120 characters either side.
    const byDefault = await q<{ status: string; remaining: string | number }>(`SELECT status, remaining FROM list_settled_parts()`);
    const pendingInAll = (await one<{ c: number }>(`SELECT count(*)::int AS c FROM settled_parts WHERE status = 'pending'`)).c;
    const [ctxDefault] = await q<{ b: number; a: number }>(`SELECT char_length(statement_before) AS b, char_length(statement_after) AS a FROM list_settled_parts('pending', 50, $1::text) WHERE id = $2::uuid`, [JUDGE, pL]);
    assert(byDefault.length === 20 && byDefault.every((r) => r.status === "pending") && Number(byDefault[0]?.remaining) === pendingInAll && pendingInAll > 207 && ctxDefault?.b === 120 && ctxDefault.a === 120,
      `a call that names neither a status, a size nor a context lists the pending parts and counts no other, 20 of them, with 120 characters either side of a quote (${byDefault.length} of ${byDefault[0]?.remaining}, ${pendingInAll} pending; ${ctxDefault?.b}/${ctxDefault?.a})`);
    // …and each quote's place is asked once a row. The helper is replaced by a copy that counts its calls and gives
    // the shipped helper's answer, declared as the shipped one is so the planner treats it alike. A page of rows
    // whose quotes their texts do not hold asks twice a row for the places and twice for the fold's arm, and no
    // more. (A row read the subquery's OFFSET 0 from the source: with it taken out the places are asked again at
    // each of their readers.)
    let calls = -1, counted = 0;
    await db.exec(`CREATE SEQUENCE calls_148; ALTER FUNCTION ob1_quote_place(text, text) RENAME TO ob1_quote_place_shipped;
      CREATE FUNCTION ob1_quote_place(p_text text, p_quote text) RETURNS int LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $f$ BEGIN PERFORM nextval('calls_148'); RETURN ob1_quote_place_shipped(p_text, p_quote); END $f$`);
    try {
      counted = (await list("pending", 20, PAGED)).length;
      calls = Number((await one<{ n: string }>(`SELECT last_value::text AS n FROM calls_148`)).n);
    } catch { /* the row fails */ } finally {
      await db.exec(`DROP FUNCTION ob1_quote_place(text, text); ALTER FUNCTION ob1_quote_place_shipped(text, text) RENAME TO ob1_quote_place; DROP SEQUENCE calls_148`);
    }
    // Review pass 7. "The shipped helper is back" asked only that one function has the name, which the counting copy
    // has too: with the restore taken out of the finally the row passed, the copy under the name, the shipped body
    // beside it under another and the sequence standing. The row asks what it says: the name holds the shipped body,
    // by its sentinel, and neither leaving stands.
    const back = await one<{ shipped: boolean | null; copy: boolean; seq: boolean }>(`SELECT (SELECT bool_and(p.prosrc LIKE '%ob1:a-quote-stands-as-whole-words%') FROM pg_proc p WHERE p.proname = 'ob1_quote_place') AS shipped,
        to_regprocedure('ob1_quote_place_shipped(text, text)') IS NOT NULL AS copy, to_regclass('calls_148') IS NOT NULL AS seq`);
    assert(counted === 20 && calls === 4 * counted && (await functionsNamed("ob1_quote_place")) === 1 && back.shipped === true && back.copy === false && back.seq === false,
      `a page asks where each quote stands once a row: ${calls} calls of the helper for ${counted} rows whose two quotes their texts do not hold, two for the places and two for the fold's arm, and the shipped helper is back under its name, by its sentinel, with neither the counting copy nor its sequence left (${back.shipped}/${back.copy}/${back.seq})`);
    const [top] = await list("pending", 1, PAGED), dflt = await list("pending", null, PAGED), least = await list("pending", 0, PAGED);
    const key0 = JSON.parse(top.page_key) as string[];
    assert(top.id === order[0] && key0.length === 2 && /^2026-10-01 00:00:0[0-2]\.123456\+00$/.test(key0[0]) && key0[1] === top.id && dflt.length === 20 && least.length === 1,
      `page_key holds the row's two values as text, judged_at to the microsecond and the id; a NULL limit lists 20 and a limit below one lists one (${top.page_key}; ${dflt.length}, ${least.length})`);
    // A partial cursor is refused by name, with its code, whichever value is missing.
    const refusal = async (after: (string | null)[]) => list("pending", 5, PAGED, { after }).then(() => "listed", (e: unknown) => `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message}`);
    const PARTIAL = "22023: list_settled_parts: the after-cursor is two values, p_after_judged_at and p_after_id, both set or neither";
    assert((await refusal([key0[0], null])) === PARTIAL && (await refusal([null, key0[1]])) === PARTIAL,
      `a cursor of one value is refused by name, whichever is missing (${await refusal([key0[0], null])})`);

    // Review pass 1. Where a text says a quote is one rule, ob1_quote_place: the pass's (consolidate.ts's
    // holdsWords: no letter or digit on either side), held here to places counted by hand. A first place inside a
    // word sends it on to a later one, by a pattern in which no character of the quote is the pattern's own: each
    // case with a mark in it has a wrong place an unescaped mark would find. Review pass 2: an end that is a mark
    // the pass takes into a run untested (an emphasis mark, a link's bracket before, the parenthesis closing its
    // target after) is not asked what stands beside it. Review pass 5: by the quote's one character, so an opening
    // bracket or a closing parenthesis of no link is not asked either; every other end is. (The cases were also held to a copy
    // of the pass's rule written out here, which read code points where the pass reads UTF-16 units and took no
    // case through the pass's functions: the row after this one asks the pass itself.)
    const placeOf = async (t: string | null, quote: string | null) => (await one<{ at: number | null }>(`SELECT ob1_quote_place($1::text, $2::text) AS at`, [t, quote])).at;
    const PLACES: [string | null, string | null, number][] = [
      ["It is compatible with PostgreSQL 16.", "compatible with PostgreSQL 16", 7], ["incompatible with postgresql 16", "compatible with postgresql 16", 0],
      ["the count is 52", "the count is 5", 0], ["The count is 5", "The count is 5", 1], ["Untested on staging; later tested on staging.", "tested on staging", 28],
      ["the cost (est.) is $5.00 [approx] now", "cost (est.) is $5.00 [approx]", 5], ["x(b) and (b)", "(b)", 10], ["v1.2 and 1x2 and 1.2", "1.2", 18],
      ["ab\\d and \\d", "\\d", 10], ["ab{2} then b{2}", "b{2}", 12], ["ab? no: b?", "b?", 9], ["xone\nline and one\nline", "one\nline", 15],
      // A mark the pass takes in untested, at an end: not asked. Any other end is: a full stop before a digit, a per cent sign.
      ["Config: we set retry_count to 5 for the exporter.", "_count to 5", 21], ["Config: we set retry_count to 52 for the exporter.", "_count to 5", 0],
      ["the cost (est.)imated today", "the cost (est.)", 1], ["a[b]c and [b]", "[b]", 11], ["a[b] and [b]", "[b]", 2],
      ["It is un**locked** door stays shut", "**locked** door stays", 9], ["see[the form](https://x.example/f)s here", "[the form](https://x.example/f)", 4],
      ["a `code`x and b", "`code`", 3], ["a`code` and b", "`code`", 2], ["x~~gone~~y", "~~gone~~", 2], ["snake_case_name here", "_case_", 6], ["**bold**ly said", "**bold**", 1],
      ["the count is 5.2 now, was 5. then", "is 5.", 0], ["the count is 5.2 now, it is 5. then", "is 5.", 26], ["it is 80%x and 80% y", "80%", 16],
      // No quote, and no text: 0, never NULL, and an empty quote is found nowhere, a text of one space and an empty text included.
      ["x", "", 0], [" ", "", 0], ["", "", 0], ["", "x", 0], [null, "x", 0], ["abc", null, 0], [null, null, 0], ["It is done.x", "done.", 0], ["It is done. Next", "done.", 7], ["snake_case_name here", "case", 7],
      ["two  spaces here", "two  spaces", 1], ["line one\nline two", "one\nline", 6], ["the 100% rule and 100%", "100%", 5], ["aaa aa a", "a", 8],
      // The later place is the first that stands as whole words, not the last (review pass 3: a greedy lead before the quote passed every case here).
      ["xab ab ab", "ab", 5],
      ["end of text", "text", 8], ["Start here", "Start", 1],
      // Review pass 7, four terms no case held. A digit before a quote's place, the first and a later one: every case
      // with something before a quote put a letter there, and "letters alone" for either class passed. And a later
      // place beside an end the pass took in: that end is not asked there either. The cases above with such an end
      // are found at their first place, or hold nothing beside that end at the later one, so a later place asked
      // beside both ends whatever the quote's ends are passed too.
      ["10 of them and 0 of them", "0 of them", 16], ["a[b]c and x[b]", "[b]", 12], ["x(b) and (b)c", "(b)", 10],
      // Letters and digits beyond ASCII, as this database's locale classes them (the file's header says which).
      ["déjà vu", "jà", 0], ["il a déjà vu", "déjà", 6], ["число 5 и число 52", "число 5", 1], ["число 52 и число 5", "число 5", 12],
    ];
    const placed: string[] = [];
    for (const [t, quote, want] of PLACES) {
      const at = await placeOf(t, quote);
      if (at !== want) placed.push(`${JSON.stringify(quote)} in ${JSON.stringify(t)}: ${at}, wanted ${want}`);
    }
    assert(placed.length === 0,
      `ob1_quote_place gives where a text first says a quote as whole words: ${PLACES.length} cases, among them a quote inside a longer word or number, a digit before its place, a later place past one inside a word, marks a pattern would read as its own, an end that is a mark the pass takes in beside a letter, at a first place and at a later one, a line break, NULL and empty arguments, and letters beyond ASCII (${placed.length ? placed.join("; ") : "all as wanted"})`);

    // Review pass 2. The helper is held to the pass's own code. For a text and a quote as a model types it, the run
    // the pass records (evidenceIn, then ownWords) is found by the helper in the text it was taken from, at the run's
    // own place. The first case is the review's: the pass took an identifier's underscore into the run, which then
    // began on a mark beside a letter, and the listing said of the unmoved text "no longer in its text". Since
    // SMD-4529 the pass takes in only markup its fold dropped, so the run is `count to 5`, after the underscore. That
    // case is recorded as a part and listed.
    const RUNS: [string, string, string][] = [
      ["[148] Config: we set retry_count to 5 for the exporter.", "count to 5", "count to 5"],
      ["[148] It is **done** now, and stays so.", "done", "**done**"],
      ["[148] The __bold__ claim stands.", "bold claim", "__bold__ claim"],
      ["[148] Run `make all` first, then test.", "make all", "`make all`"],
      ["[148] The [status page](https://x.example/s) is green today.", "status page is green", "[status page](https://x.example/s) is green"],
      ["[148] See the [status page](https://x.example/s)", "the status page", "the [status page](https://x.example/s)"],
      ["[148] The rate is 80% this week.", "rate is 80%", "rate is 80%"],
      ["[148] The count is 5 today.", "The count is 5", "The count is 5"],
    ];
    const runs: string[] = [];
    for (const [t, typed, want] of RUNS) {
      const run = evidenceIn(typed, t) ? ownWords(typed, t) : null;
      const at = run === null ? null : await placeOf(t, run);
      if (run !== want || at !== [...t.slice(0, t.indexOf(want))].length + 1) runs.push(`${JSON.stringify(typed)} in ${JSON.stringify(t)}: the pass records ${JSON.stringify(run)}, the helper finds it at ${at}`);
    }
    const RO = await cap(RUNS[0][0], 110), RN = await cap("[148] the retry count was raised to 8 for the exporter", 111);
    const pRun = await part(RO, RN, "older", RUNS[0][2], "raised to 8", "updates", "[148] reason run");
    const ran = byId(await list("pending", 50, JUDGE)).get(pRun)!;
    assert(runs.length === 0 && !ran.older_edited && ran.statement_in_text && ran.statement_before === "e set retry_" && ran.statement_after === " for the exp",
      `every run the pass records from these ${RUNS.length} texts is found by the helper where the text holds it, a run that begins or ends on a mark the pass took in among them; and a part recorded with the first case's run is listed in its unmoved text, with its context (${runs.length ? runs.join("; ") : `${ran.statement_in_text}: ${JSON.stringify(ran.statement_before)}`})`);

    // Review pass 3. A text the part was judged at is not judged again (ob1_part_quote_place). The helper asks the
    // database's classes what stands beside a quote, and the pass asks its own: a vowel sign or a circled letter is a
    // letter to one and not to the other, so the helper said of a text nobody had edited that it no longer held a run
    // the pass had recorded from it. It was the third seam between the two rules in three passes, so the two are no
    // longer asked to agree where the pass has answered. Held by hand first, on cases no class decides: an unmoved
    // text's quote is placed where its characters stand, at a whole-words place where there is one and at the first
    // place otherwise; a moved text's, and that of a text not known to be unmoved, by the helper alone.
    const partPlaceOf = async (t: string | null, quote: string | null, movedSince: boolean | null) =>
      (await one<{ at: number | null }>(`SELECT ob1_part_quote_place($1::text, $2::text, $3::boolean) AS at`, [t, quote, movedSince])).at;
    const PART_PLACES: [string | null, string | null, boolean | null, number][] = [
      ["the count is 52", "the count is 5", false, 1], ["the count is 52", "the count is 5", true, 0], ["the count is 52", "the count is 5", null, 0],
      ["the count is 52, and the count is 5", "the count is 5", false, 22], ["the count is 52, and the count is 5", "the count is 5", true, 22],
      ["The count is 5", "The count is 5", false, 1], ["The count is 5", "The count is 5", true, 1], ["incompatible", "compatible", false, 3], ["abc", "x", false, 0], ["abc", "x", true, 0],
      // No quote, and no text: 0, never NULL. An empty quote stands nowhere, though position() finds one at 1.
      ["x", "", false, 0], [" ", "", false, 0], ["", "", false, 0], [null, "x", false, 0], ["abc", null, false, 0], [null, null, null, 0],
    ];
    const partPlaced: string[] = [];
    for (const [t, quote, movedSince, want] of PART_PLACES) {
      const at = await partPlaceOf(t, quote, movedSince);
      if (at !== want) partPlaced.push(`${JSON.stringify(quote)} in ${JSON.stringify(t)}, moved ${movedSince}: ${at}, wanted ${want}`);
    }
    // Then by the pass's own code, on the three runs the review found: each is placed in its unmoved text where the
    // run stands, whatever the helper says of it under this database's classes, and a moved text gets the helper's
    // answer. What the helper says is in the row's message, and is no part of the row: the classes are the locale's.
    const SEAMS: [string, string][] = [
      ["[148] ระบบนี้ดีมากแล้ว ใช้งานได้", "มากแล้ว"], ["[148] यह काम पूरा हो गया है", "काम पूर"], [`[148] see note ${String.fromCodePoint(0x24b6)}the count is 5`, "the count is 5"],
    ];
    const seams: string[] = [], helperSaid: (number | null)[] = [];
    for (const [t, typed] of SEAMS) {
      const run = evidenceIn(typed, t) ? ownWords(typed, t) : null;
      const helper = run === null ? null : await placeOf(t, run);
      const unmoved = run === null ? null : await partPlaceOf(t, run, false), movedAt = run === null ? null : await partPlaceOf(t, run, true);
      helperSaid.push(helper);
      if (run !== typed || unmoved !== [...t.slice(0, t.indexOf(typed))].length + 1 || movedAt !== helper) seams.push(`${JSON.stringify(typed)} in ${JSON.stringify(t)}: the pass records ${JSON.stringify(run)}, placed at ${unmoved} unmoved and ${movedAt} moved, the helper ${helper}`);
    }
    assert(partPlaced.length === 0 && seams.length === 0,
      `ob1_part_quote_place does not judge again a text the part was judged at: ${PART_PLACES.length} cases by hand (an unmoved text's quote at a whole-words place where there is one, else where its characters first stand; a moved text's, and one not known to be unmoved, by the helper alone; 0 for no quote or no text), and the ${SEAMS.length} runs the pass records beside a vowel sign or a circled letter, each placed in its own unmoved text (${partPlaced.concat(seams).join("; ") || `the helper alone says ${helperSaid.join(", ")} of them here`})`);
    // …and by the listing: a part whose statement is such a run is listed in its unmoved text, with its context.
    const TO = await cap(SEAMS[0][0], 112), TN = await cap("[148] the system was switched off in May", 113);
    const pT = await part(TO, TN, "older", SEAMS[0][1], "switched off in May", "updates", "[148] reason seam");
    const seamRow = byId(await list("pending", 100, JUDGE)).get(pT)!, seamAt = SEAMS[0][0].indexOf(SEAMS[0][1]);
    assert(!seamRow.older_edited && seamRow.statement_in_text && seamRow.statement_before === SEAMS[0][0].slice(seamAt - 12, seamAt) && seamRow.statement_after === SEAMS[0][0].slice(seamAt + SEAMS[0][1].length)
        && seamRow.statement_more_before === true && seamRow.statement_more_after === false,
      `a part whose statement the pass took after a vowel sign is listed in its unmoved text, with the context either side (${seamRow.statement_in_text}: ${JSON.stringify([seamRow.statement_before, seamRow.statement_after])})`);
    // Each quote is read by its own text's flag, whichever thought holds the statement. Four quotes that each stand
    // inside a longer number in their own text, which no class reads as whole words. All four are shown while neither
    // text has moved. An edit of the older text alone asks that text's two again, which it does not say, and leaves
    // the newer text's two as they were. An edit of the newer text's capitals alone is no move by the fingerprint:
    // its two quotes stay in the text as the identity reads them, with no context, their own characters being gone.
    const MO = await cap("[148] seam: the count is 52 in the ledger, and the tally is 70 too", 114);
    const MN = await cap("[148] seam: the count rose to 60 by June, and the tally fell to 31", 115);
    const pM1 = await part(MO, MN, "older", "the count is 5", "the count rose to 6", "updates", "[148] reason M1");
    const pM2 = await part(MO, MN, "newer", "the tally fell to 3", "the tally is 7", "corrects", "[148] reason M2");
    const quotesOf = async (id: string) => {
      const r = byId(await list("pending", 100, JUDGE)).get(id)!;
      return JSON.stringify([r.statement_in_text, r.statement_before, r.statement_after, r.shown_by_in_text, r.shown_by_before, r.shown_by_after]);
    };
    const m1 = await quotesOf(pM1), m2 = await quotesOf(pM2);
    await edit(MO, "[148] seam: the count is 52 in the ledger, and the tally is 70 too (checked)");
    const m1o = await quotesOf(pM1), m2o = await quotesOf(pM2);
    await edit(MN, "[148] seam: THE COUNT rose to 60 by June, and THE TALLY fell to 31");
    const m1n = await quotesOf(pM1), m2n = await quotesOf(pM2), mEdited = byId(await list("pending", 100, JUDGE)).get(pM1)!;
    assert(m1 === JSON.stringify([true, "[148] seam: ", "2 in the led", true, "[148] seam: ", "0 by June, a"]) && m2 === JSON.stringify([true, "y June, and ", "1", true, "ledger, and ", "0 too"])
        && m1o === JSON.stringify([false, null, null, true, "[148] seam: ", "0 by June, a"]) && m2o === JSON.stringify([true, "y June, and ", "1", false, null, null])
        && m1n === JSON.stringify([false, null, null, true, null, null]) && m2n === JSON.stringify([true, null, null, false, null, null]) && mEdited.older_edited && !mEdited.newer_edited,
      `each quote is read by its own text's flag: four quotes inside longer numbers are shown in place while neither text has moved, the older text's two are asked again and found gone once it is edited, an older holder's statement and a newer holder's showing words, and the newer text's two stay through an edit of its capitals alone, read through the fold with no context (${m1} → ${m1o} → ${m1n}; ${m2} → ${m2o} → ${m2n})`);
    // Review pass 3, what no row held. Each side's capture time is its own thought's: no row read either column, and
    // the two swapped passed. And who decided: a decision that names a reviewer and no agent says no agent (the
    // column read from the name passed).
    const dated = async (content: string, at: string) =>
      (await one<{ id: string }>(`INSERT INTO thoughts (content, content_fingerprint, metadata, created_at) VALUES ($1, content_fingerprint_of($1), '{}', $2::timestamptz) RETURNING id::text`, [content, at])).id;
    const DO = await dated("[148] dated: the gate opens at nine", "2030-01-02T03:04:05Z"), DN = await dated("[148] dated: the gate now opens at ten", "2030-06-07T08:09:10Z");
    const pDt = await part(DO, DN, "older", "the gate opens at nine", "the gate now opens at ten", "updates", "[148] reason dated");
    const datedRow = byId(await list("pending", 100, JUDGE)).get(pDt)!;
    await db.query(`SELECT review_settled_part($1::uuid, 'reject', '[148] by a name alone', $2::jsonb, true)`, [pDt, JSON.stringify({ name: "[148] a name alone" })]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const nameless = byId(await list("rejected", 50, JUDGE)).get(pDt);
    // Review pass 4. The registry's kind now is read for a recorded agent alone. The name above is one the registry
    // does not hold, so it read no kind with the guard or without it; this one the registry classifies (the
    // section's operator), and a decision under it that named no agent has no kind now either. (Without the guard
    // the registry's reading of the bare label came back: an operator, beside "no agent recorded".)
    const pDn = await part(DO, DN, "older", "opens at nine", "opens at ten", "updates", "[148] reason a held name");
    await db.query(`SELECT review_settled_part($1::uuid, 'reject', '[148] by a held name alone', $2::jsonb, true)`, [pDn, JSON.stringify({ name: "[148] op" })]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const heldName = byId(await list("rejected", 50, JUDGE)).get(pDn);
    const registrySays = (await one<{ k: string | null }>(`SELECT ob1_registry_kind(NULL::uuid, '[148] op') AS k`)).k;
    assert(new Date(datedRow.older_created_at).toISOString() === "2030-01-02T03:04:05.000Z" && new Date(datedRow.newer_created_at).toISOString() === "2030-06-07T08:09:10.000Z"
        && nameless?.reviewed_by === "[148] a name alone" && nameless.reviewed_by_agent === false && nameless.reviewed_by_kind === null && nameless.reviewed_by_kind_now === null
        && heldName?.reviewed_by === "[148] op" && heldName.reviewed_by_agent === false && heldName.reviewed_by_kind_now === null && registrySays === "operator",
      `each side's capture time is its own thought's, and a decision that names a reviewer and no agent is listed with the name and no agent, and with no kind now though the registry classifies that name (${new Date(datedRow.older_created_at).toISOString()}, ${new Date(datedRow.newer_created_at).toISOString()}; ${nameless?.reviewed_by}/${nameless?.reviewed_by_agent}; ${heldName?.reviewed_by}: now ${heldName?.reviewed_by_kind_now}, the registry of the name ${registrySays})`);
    // Review pass 6. The kind now is the deciding agent's own, read by its id alone. Asked by the id and else by the
    // name the row recorded, a key that decided unclassified, was renamed, and whose old name a new key then took
    // and was classified under, read as the new key's kind: "classified after it decided", of a key nobody had
    // classified. And the restore above brought 154 with 151, by the helper's own table.
    await db.exec(`INSERT INTO ob1_agents (label) VALUES ('[148] renamed') ON CONFLICT DO NOTHING`);
    const pRn = await part(DO, DN, "older", "gate opens at nine", "gate now opens at ten", "updates", "[148] reason a key renamed since");
    await decide(pRn, "reject", "[148] renamed", "[148] by a key renamed since");
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const renamedId = await agent("[148] renamed");
    await db.query(`UPDATE ob1_agents SET label = '[148] renamed away' WHERE canonical_agent_id = $1::uuid`, [renamedId]);
    await db.exec(`SELECT set_agent_kind('[148] renamed', 'operator')`);
    const reused = byId(await list("rejected", 50, JUDGE)).get(pRn);
    const nameSays = (await one<{ k: string | null }>(`SELECT ob1_registry_kind(NULL::uuid, '[148] renamed') AS k`)).k;
    const idSays = (await one<{ k: string | null }>(`SELECT ob1_registry_kind($1::uuid, NULL) AS k`, [renamedId])).k;
    await db.query(`SELECT set_agent_kind('[148] renamed away', 'agent')`);
    const classified = byId(await list("rejected", 50, JUDGE)).get(pRn);
    assert(reused?.reviewed_by === "[148] renamed" && reused.reviewed_by_agent === true && reused.reviewed_by_kind === null && reused.reviewed_by_kind_now === null
        && nameSays === "operator" && idSays === null && (await agent("[148] renamed")) !== renamedId
        && classified?.reviewed_by_kind === null && classified.reviewed_by_kind_now === "agent"
        && /\(settle_stale_part, migration 154\)/.test(comments148.t ?? "") && /\(settle_stale_part, migration 154\)/.test(comments148.s ?? ""),
      `the kind now is the deciding agent's own, by its id: a key that decided unclassified and was renamed reads no kind though another key holds its old name and a kind, and its own kind once it is classified (now ${reused?.reviewed_by_kind_now}, the registry of the name ${nameSays}, of the id ${idSays}; then ${classified?.reviewed_by_kind_now}); and a restore of the parts' file brings 154's sentence back to the table's and the status column's comments (${restored148})`);
    // 151's CHECK names the four statuses the reader's one list holds (part-listing.ts's PART_STATUSES, from which
    // the selection's words are made): a status added to one and not the other fails here.
    const { PART_STATUSES } = await import("../server-portable/part-listing.ts");
    const statusCheck = (await one<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'settled_parts_status_check'`))?.d ?? "";
    assert([...statusCheck.matchAll(/'([a-z]+)'::text/g)].map((m) => m[1]).join() === PART_STATUSES.join() && PART_STATUSES.length === 4,
      `151's CHECK on a part's status names the reader's four, in its order (${statusCheck})`);
    // PR 3a-2, review pass 4. A whole-thought proposal's statuses and verdicts are the store's two lists, from which
    // the settled parts' value, the proposals' selection and the proposals tool's input are made: the table's own CHECKs name
    // the same words, read here as 151's is above. (The lists were compared with words typed in a test, and the
    // status CHECK read by a pattern that a fifth word also matches: a status added by a later file passed.)
    const { PROPOSAL_STATUS_WORDS, PROPOSAL_VERDICT_WORDS } = await import("../server-portable/store.ts");
    const wholeChecks = (await q<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'supersession_proposals'::regclass AND contype = 'c'`)).map((r) => r.d);
    const wordsOf = (column: string) => [...(wholeChecks.find((d) => new RegExp(`^CHECK \\(\\(${column} = ANY \\(`).test(d)) ?? "").matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
    assert([...wordsOf("status")].sort().join() === [...PROPOSAL_STATUS_WORDS].sort().join() && wordsOf("status").length === 4
        && [...wordsOf("verdict")].sort().join() === [...PROPOSAL_VERDICT_WORDS].sort().join() && wordsOf("verdict").length === 3,
      `the proposals' CHECKs on a status and on a verdict name the store's two lists of them, no word more and none fewer (${wordsOf("status").join()}; ${wordsOf("verdict").join()})`);
    // PR 3a-2, review pass 6. A part's eight words and its two groups are the pass's list and the listing's
    // (PART_WORDS, PART_GROUP_WORDS), which this cut's value, its block and its tool's description read; the
    // description's row takes the first four words for one group and the last four for the other, by position. 151's
    // CHECK names the same eight in the list's order, and its generated column files them so. (No row compared them:
    // a group added by a later file reached the reply as null, and a list reordered turned the description's row red
    // with a sentence that files words under the wrong group.)
    const { PART_WORDS } = await import("../server-portable/consolidate-decide.ts");
    const { PART_GROUP_WORDS } = await import("../server-portable/part-listing.ts");
    const wordCheck = (await one<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'settled_parts_word'`))?.d ?? "";
    const groupExpr = (await one<{ e: string }>(`SELECT pg_get_expr(d.adbin, d.adrelid) AS e FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                                                  WHERE d.adrelid = 'settled_parts'::regclass AND a.attname = 'word_group'`))?.e ?? "";
    const quoted = (t: string) => [...t.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
    // The column's CASE, an arm a group: the words of its WHEN, then the group of its THEN.
    const arms = [...groupExpr.matchAll(/WHEN (.*?) THEN '([a-z_]+)'::text/g)].map((m) => ({ group: m[2], words: quoted(m[1]) }));
    assert(quoted(wordCheck).join() === PART_WORDS.join() && PART_WORDS.length === 8
        && arms.map((a) => a.group).join() === Object.keys(PART_GROUP_WORDS).join() && arms.length === 2
        && arms[0].words.join() === PART_WORDS.slice(0, 4).join() && arms[1].words.join() === PART_WORDS.slice(4).join(),
      `151's CHECK on a part's word names the pass's eight in its order, and its group column files the first four under the listing's first group and the last four under its second (${quoted(wordCheck).join()}; ${arms.map((a) => `${a.group}: ${a.words.join(" ")}`).join("; ")})`);

    // The listing asks ob1_quote_place's rule of each text as it stands. A context that reaches its text's edge exactly
    // is not cut; a statement the text says first inside a longer word is shown at its first place as whole words.
    const WO = await cap("[148] It is Compatible with PostgreSQL 16 on the fleet. The count is 5 today. Untested on staging; later tested on staging.", 96);
    const WN = await cap("[148] the fleet moved to PostgreSQL 17 and the count rose", 97);
    const pW1 = await part(WO, WN, "older", "Compatible with PostgreSQL 16", "moved to PostgreSQL 17", "updates", "[148] reason W1");
    const pW2 = await part(WO, WN, "older", "The count is 5", "the count rose", "updates", "[148] reason W2");
    const pW3 = await part(WO, WN, "older", "tested on staging", "the fleet moved", "resolves", "[148] reason W3");
    const words = byId(await list("pending", 50, JUDGE));
    assert(words.get(pW1)!.statement_in_text && words.get(pW1)!.statement_before === "[148] It is " && words.get(pW1)!.statement_more_before === false && words.get(pW1)!.statement_more_after === true
        && words.get(pW3)!.statement_in_text && words.get(pW3)!.statement_before === "ging; later " && words.get(pW3)!.statement_after === "." && words.get(pW3)!.statement_more_before === true && words.get(pW3)!.statement_more_after === false
        && words.get(pW2)!.shown_by_in_text && words.get(pW2)!.shown_by_after === "" && words.get(pW2)!.shown_by_more_after === false,
      `a context of twelve characters that reaches its text's start exactly is not said to be cut, and a statement the text says first inside a longer word is shown at its first place as whole words (${JSON.stringify([words.get(pW1)!.statement_before, words.get(pW1)!.statement_more_before, words.get(pW3)!.statement_before, words.get(pW3)!.statement_after])})`);
    // An edit that runs a quote on into a letter or a digit takes it out of the text, read through the fold (the
    // capitals moved too) and read exactly (the other side's digits); one still there as a whole word, in other
    // capitals, stays. (One an edit continues past a punctuation mark is still held, "5" in "5,000": SMD-4638.)
    await edit(WO, "[148] It is Incompatible with PostgreSQL 16 on the fleet. THE count is 52 today. Untested on staging; later Tested on staging.");
    await edit(WN, "[148] the fleet moved to PostgreSQL 170 and the count rose");
    const inside = byId(await list("pending", 50, JUDGE));
    assert(inside.get(pW1)!.older_edited && !inside.get(pW1)!.statement_in_text && inside.get(pW1)!.statement_before === null && !inside.get(pW2)!.statement_in_text
        && inside.get(pW3)!.statement_in_text && inside.get(pW3)!.statement_before === null
        && inside.get(pW1)!.newer_edited && !inside.get(pW1)!.shown_by_in_text && inside.get(pW1)!.shown_by_before === null && inside.get(pW1)!.shown_by_more_before === null
        && inside.get(pW2)!.shown_by_in_text && inside.get(pW2)!.shown_by_after === "" && inside.get(pW3)!.shown_by_in_text,
      `a statement an edit left inside a longer word ("Incompatible") or number ("52") is no longer in its text, read through the fold, nor are showing words an edit ran on into a number ("170"), read exactly; a statement still there as whole words in other capitals stays, with no context (${[inside.get(pW1)!.statement_in_text, inside.get(pW2)!.statement_in_text, inside.get(pW3)!.statement_in_text, inside.get(pW1)!.shown_by_in_text].join("/")})`);

    // Whether the text goes on beyond a context is the listing's word, said at each edge: the context as long as
    // what lies beside the quote is whole, and one character shorter is cut.
    const EO = await cap("[148] ab The edge statement cd", 98), EN = await cap("[148] the edge statement was withdrawn", 99);
    const pEdge = await part(EO, EN, "older", "The edge statement", "the edge statement was withdrawn", "withdraws", "[148] reason edge");
    const edge = async (context: number) => {
      const r = byId(await list("pending", 50, JUDGE, { context })).get(pEdge)!;
      return JSON.stringify([r.statement_before, r.statement_more_before, r.statement_after, r.statement_more_after, r.shown_by_before, r.shown_by_more_before, r.shown_by_after, r.shown_by_more_after]);
    };
    assert((await edge(9)) === JSON.stringify(["[148] ab ", false, " cd", false, "[148] ", false, "", false]) && (await edge(8)) === JSON.stringify(["148] ab ", true, " cd", false, "[148] ", false, "", false])
        && (await edge(6)) === JSON.stringify(["8] ab ", true, " cd", false, "[148] ", false, "", false])
        // Review pass 5: one character short of what stands before the showing words (the flag was read at 6 and at 3).
        && (await edge(5)) === JSON.stringify(["] ab ", true, " cd", false, "148] ", true, "", false])
        && (await edge(3)) === JSON.stringify(["ab ", true, " cd", false, "8] ", true, "", false]) && (await edge(2)) === JSON.stringify(["b ", true, " c", true, "] ", true, "", false])
        && (await edge(0)) === JSON.stringify(["", true, "", true, "", true, "", false]),
      `more text is said before a context that stops short of the text's start and after one that stops short of its end, and not at a context that reaches the edge exactly, for either quote and whatever its length; with no context asked for, wherever text stands beside the quote (9: ${await edge(9)}; 6: ${await edge(6)}; 2: ${await edge(2)})`);
    // The fold a quote is read through is its own text's: an older holder's statement in the older text and its
    // showing words in the newer, a newer holder's the other way round. Three of the four here are held by their own
    // text as the fold reads it alone, by neither text exactly nor by the other text's fold; the older holder's
    // statement still stands in its text exactly, and is shown there.
    const pEdgeN = await part(EO, EN, "newer", "the edge statement was withdrawn", "ab The edge", "corrects", "[148] reason edge N");
    await edit(EN, "[148] THE  edge statement was withdrawn");
    await edit(EO, "[148] AB  The edge statement cd");
    const sides = byId(await list("pending", 50, JUDGE));
    const eo = sides.get(pEdge)!, en = sides.get(pEdgeN)!;
    assert(eo.statement_in_text && eo.statement_before === "[148] AB  " && eo.shown_by_in_text && eo.shown_by_before === null
        && en.holder === "newer" && en.statement_in_text && en.statement_before === null && en.shown_by_in_text && en.shown_by_before === null && !eo.older_edited && !eo.newer_edited,
      `each quote is read through the fold of its own text, whichever thought holds the statement: an older holder's showing words in the newer text's fold, and a newer holder's statement in the newer text's and its showing words in the older's (${[eo.statement_in_text, eo.shown_by_in_text, en.statement_in_text, en.shown_by_in_text].join("/")})`);

    // Review pass 3. Whether text follows a context is counted on the text as it stands, its length taken once a
    // thought: the older text holds two spaces now, which its fold reads as one, and three characters follow the
    // statement. A length taken from the fold said none followed a context of two.
    assert((await edge(2)) === JSON.stringify(["  ", true, " c", true, null, null, null, null]) && (await edge(3)) === JSON.stringify(["B  ", true, " cd", false, null, null, null, null]),
      `more text is said after a context by the text's own length, not its fold's: three characters follow the statement in a text with a run of two spaces, more than a context of two and no more than one of three (${await edge(2)}; ${await edge(3)})`);

    // Each side's trust, and the thought that supersedes it now, a third thought among them: its newest successor by
    // capture time, the one 068's pointer holds and every read of a thought names (review pass 2: the listing named
    // the first, as the proposals' listing does, 094). A part's pair says nothing of a thought outside it.
    const IO = await cap("[148] a page an importer copied in says the gate is open", 100, "ingested"), IN = await cap("[148] the gate was closed on Monday", 101);
    const pI = await part(IO, IN, "older", "the gate is open", "the gate was closed on Monday", "updates", "[148] reason I");
    const trustOf = async (id: string) => (await one<{ t: string | null }>(`SELECT metadata->>'trust' AS t FROM thoughts WHERE id = $1::uuid`, [id])).t;
    // Each superseder with an id of this row's choosing, so the newest by capture time has neither the lowest id nor
    // the highest, and it is the first of the three written.
    const later = async (id: string, content: string, at: string, supersedes: string) =>
      (await one<{ id: string }>(`INSERT INTO thoughts (id, content, content_fingerprint, metadata, created_at, supersedes) VALUES ($1::uuid, $2, content_fingerprint_of($2), '{}', $3::timestamptz, $4::uuid) RETURNING id::text`, [id, content, at, supersedes])).id;
    const none = byId(await list("pending", 50, JUDGE)).get(pI)!;
    const third = await later("14100000-0000-4000-8000-000000000002", "[148] a third thought that replaces the page", "2031-06-01T00:00:00Z", IO);
    const one3 = byId(await list("pending", 50, JUDGE)).get(pI)!;
    const earlier = await later("14100000-0000-4000-8000-000000000003", "[148] an earlier thought that replaced the page first", "2031-01-01T00:00:00Z", IO);
    await later("14100000-0000-4000-8000-000000000001", "[148] a thought between the two that replaces the page too", "2031-03-01T00:00:00Z", IO);
    const two3 = byId(await list("pending", 50, JUDGE)).get(pI)!;
    const pointer = (await one<{ n: string | null }>(`SELECT new_id::text AS n FROM ob1_superseded_by WHERE old_id = $1::uuid`, [IO]))?.n ?? null;
    assert(none.older_trust === "ingested" && none.older_trust === (await trustOf(IO)) && none.newer_trust === (await trustOf(IN)) && none.newer_trust !== "ingested"
        && none.older_superseded_by === null && none.newer_superseded_by === null && one3.older_superseded_by === third && two3.older_superseded_by === third && third !== earlier
        && pointer === third && two3.newer_superseded_by === null,
      `each side carries its thought's trust, ingested for outside text, and the thought that supersedes it now: here a third thought outside the pair, which is still the one named once two earlier captures name the side too, their ids running another way, as the brain's own pointer names it (${none.older_trust}/${none.newer_trust}; ${one3.older_superseded_by === third}, ${two3.older_superseded_by === third}, the pointer ${pointer === third})`);

    // Review pass 3. Two superseders captured at one instant: the higher id, as 068's rule orders them (capture time
    // then id, both descending), and as the brain's own pointer names it. The id's term was held by no row.
    const fourth = await later("14100000-0000-4000-8000-000000000004", "[148] a fourth thought that replaces the page at the third's own instant", "2031-06-01T00:00:00Z", IO);
    const tie3 = byId(await list("pending", 100, JUDGE)).get(pI)!;
    const pointerAtTie = (await one<{ n: string | null }>(`SELECT new_id::text AS n FROM ob1_superseded_by WHERE old_id = $1::uuid`, [IO]))?.n ?? null;
    assert(tie3.older_superseded_by === fourth && pointerAtTie === fourth && fourth !== third,
      `of two superseders captured at one instant the listing names the one with the higher id, as the brain's own pointer does (${tie3.older_superseded_by === fourth}, the pointer ${pointerAtTie === fourth})`);

    // A whole-thought proposal the pass itself settled (067's marker) is marked as the pass's: no reviewer made
    // that rejection. A reviewer's is not, though its note holds the marker's words further in.
    const SO = await cap("[148] the valve is open, the engineer noted", 102), SN = await cap("[148] the valve was shut in May", 103);
    const pS = await part(SO, SN, "older", "the valve is open", "the valve was shut in May", "updates", "[148] reason S");
    const propose = async (o: string, n: string) => String((await one<{ id: string }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.8, '[148] whole', 0.9, $3::text) AS id`, [o, n, JUDGE])).id);
    const sWhole = await propose(SO, SN);
    const wholeOf = async (id: string) => { const r = byId(await list(null, 200, JUDGE)).get(id)!; return `${r.whole_status}/${r.whole_by_pass}`; };
    const wholeNoteOf = async (id: string) => byId(await list(null, 200, JUDGE)).get(id)!.whole_note;
    const pendingWhole = await wholeOf(pS), pendingNote = await wholeNoteOf(pS);
    // The pass settles a stale proposal only (067): a forced rebuild of the newer thought sets it stale, and the part with it.
    await db.query(`SELECT rebuild_derived($1::uuid, 'operator: force', false, NULL, true)`, [SN]);
    // Review pass 3. A stale part is listed under stale, and not under pending: one status is one status.
    const staleIds = (await list("stale", 100, JUDGE)).map((r) => r.id), pendingIds = (await list("pending", 100, JUDGE)).map((r) => r.id);
    const settledBy = (await one<{ r: { ok?: boolean; settled?: boolean } }>(`SELECT settle_supersession_proposal($1::uuid, $2::text, $3::jsonb, $4::text, content_fingerprint_of((SELECT content FROM thoughts WHERE id = $5::uuid)), content_fingerprint_of((SELECT content FROM thoughts WHERE id = $6::uuid)), '{"deterministic": false}'::jsonb) AS r`,
      [sWhole, `${PASS_SETTLED_PREFIX} no conflict found again at ${JUDGE}`, JSON.stringify({ name: "[148] op", agent_id: await agent("[148] op") }), JUDGE, SO, SN])).r;
    const wWhole = await propose(WO, WN);
    await db.query(`SELECT review_supersession_proposal($1::uuid, 'reject', $2, NULL, NULL, false)`, [wWhole, `[148] a reviewer's no, not ${PASS_SETTLED_PREFIX} a person's`]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const settledWhole = await wholeOf(pS), settledNote = await wholeNoteOf(pS);
    // A later rebuild sets the pass's own rejection stale again (067): no longer a settle. And the mark is a
    // rejection's alone: an accept whose note begins with the marker, which the function takes from a raw caller, is
    // a decision, not the pass's settle.
    await db.query(`SELECT rebuild_derived($1::uuid, 'operator: force', false, NULL, true)`, [SN]);
    const reopenedWhole = await wholeOf(pS), reopenedNote = await wholeNoteOf(pS);
    await db.query(`SELECT review_supersession_proposal($1::uuid, 'accept', $2, NULL, NULL, true)`, [sWhole, `${PASS_SETTLED_PREFIX} a raw caller's accept under the marker`]);
    // A reviewer's rejection with no note at all says no settle, not nothing.
    const eWhole = await propose(EO, EN);
    await db.query(`SELECT review_supersession_proposal($1::uuid, 'reject', NULL, NULL, NULL, false)`, [eWhole]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const acceptedWhole = await wholeOf(pS), underMarkerNote = await wholeNoteOf(pS);
    const acceptedNote = (await one<{ n: string | null }>(`SELECT review_note AS n FROM supersession_proposals WHERE id = $1::uuid`, [sWhole])).n ?? "";
    assert(pendingWhole === "pending/false" && settledBy.settled === true && settledWhole === "rejected/true" && reopenedWhole === "stale/false"
        && acceptedWhole === "accepted/false" && acceptedNote.startsWith(PASS_SETTLED_PREFIX) && (await wholeOf(pW2)) === "rejected/false" && (await wholeOf(pEdge)) === "rejected/false" && (await wholeOf(pI)) === "null/null",
      `a whole-thought proposal the pass itself settled is marked as the pass's, and no longer once a rebuild has set it stale again, nor when it is accepted under a note that begins with the marker; a reviewer's rejection is not, with a note that holds the marker's words further in or with none; a pending one is not, and a pair with none says neither (${pendingWhole} → ${settledWhole} → ${reopenedWhole} → ${acceptedWhole}; ${await wholeOf(pW2)}; ${await wholeOf(pEdge)}; ${await wholeOf(pI)})`);

    // Review pass 3. The settle's own note comes with the mark, as the pass wrote it: it says why, and the listing
    // read it for the marker and dropped it. No other proposal's note comes: not a pending one's, a reopened one's,
    // an accept's under the marker, nor a reviewer's rejection whose note holds the marker's words further in.
    assert(settledNote === `${PASS_SETTLED_PREFIX} no conflict found again at ${JUDGE}` && pendingNote === null && reopenedNote === null && underMarkerNote === null
        && (await wholeNoteOf(pW2)) === null && (await wholeNoteOf(pEdge)) === null && (await wholeNoteOf(pI)) === null,
      `a whole the pass itself settled comes with the settle's note, whole; a pending proposal, one a rebuild reopened, an accept under the marker, a reviewer's rejection and a pair with no proposal come with none (${settledNote}; ${[pendingNote, reopenedNote, underMarkerNote, await wholeNoteOf(pW2)].join("/")})`);
    assert(staleIds.includes(pS) && !pendingIds.includes(pS) && !staleIds.includes(pB) && pendingIds.includes(pB),
      `a part a rebuild set stale is listed under stale and not under pending, and a pending one the other way (${staleIds.length} stale, ${pendingIds.length} pending)`);

    // A page reads each thought once and takes its fingerprint by 016's rule from its own fold: a text whose white
    // space and capitals the fold changes, at both ends too, reads unmoved, and its quote is shown in it.
    const raw = async (content: string) => (await one<{ id: string }>(`INSERT INTO thoughts (content, content_fingerprint, metadata) VALUES ($1, content_fingerprint_of($1), '{}') RETURNING id::text`, [content])).id;
    const FO = await raw("  [148]\tThe  Lantern\n is LIT in Été  "), FN = await raw("\n[148] the lantern\twent out\n");
    const pF = await part(FO, FN, "older", "The  Lantern", "went out", "updates", "[148] reason F");
    const folds = byId(await list("pending", 50, JUDGE)).get(pF)!;
    assert(!folds.older_edited && !folds.newer_edited && folds.statement_in_text && folds.statement_before === "  [148]\t" && folds.statement_more_before === false
        && folds.shown_by_in_text && folds.shown_by_after === "\n" && folds.shown_by_more_after === false,
      `a text with white space at both ends, a tab, a line break and capitals reads unmoved by the page's own fingerprint of it, 016's rule, and its quotes are shown in it as it stands (${folds.older_edited}/${folds.newer_edited}; ${JSON.stringify([folds.statement_before, folds.shown_by_after])})`);

    // Review pass 3. A quote is folded as its text is, its own runs of white space among them: the text wrapped
    // again and set in other capitals, which is no move by the fingerprint, still holds a statement recorded with
    // two spaces in it. (The quote's own collapse was held by no row: every folded statement here had single spaces.)
    await edit(FO, "[148] THE LANTERN is lit in Été");
    const rewrapped = byId(await list("pending", 100, JUDGE)).get(pF)!;
    assert(!rewrapped.older_edited && rewrapped.statement === "The  Lantern" && rewrapped.statement_in_text && rewrapped.statement_before === null,
      `a statement recorded with a run of two spaces is still in its text once the text is wrapped again, read through the fold of both (${rewrapped.older_edited}, ${rewrapped.statement_in_text}, ${rewrapped.statement_before})`);
    // Review pass 4. The showing words are folded by the same rule, in their own arm: the row above reads the
    // statement's alone, and the other arm with the quote's white space left as it came passed every row.
    const BKO = await raw("[148] the beacon is lit"), BKN = await raw("[148] the beacon\twent  out at dawn");
    const pSh = await part(BKO, BKN, "older", "the beacon is lit", "went  out", "updates", "[148] reason shown fold");
    const shownPlain = byId(await list("pending", 100, JUDGE)).get(pSh)!;
    await edit(BKN, "[148] THE BEACON went out at dawn");
    const shownFold = byId(await list("pending", 100, JUDGE)).get(pSh)!;
    assert(shownPlain.shown_by_in_text && shownPlain.shown_by_before === " the beacon\t" && !shownFold.newer_edited && shownFold.shown_by === "went  out" && shownFold.shown_by_in_text && shownFold.shown_by_before === null
        && shownFold.statement_in_text && shownFold.statement_before === "[148] ",
      `showing words recorded with a run of two spaces are still in their text once it is wrapped again, read through the fold of both (${shownFold.newer_edited}, ${shownFold.shown_by_in_text}, ${shownFold.shown_by_before})`);
    // Review pass 7. White space at a quote's own ends, which 151's CHECK admits and a raw caller's row can carry.
    // The listing's catalog comment says a quote is read with "white space at either end folded", and no row held
    // it: with the trim taken out of either arm every row passed. What the listing does with such a quote, as it
    // stands. In a text that has not moved it is shown where its characters stand, its own spaces among them. Once
    // the text has moved it is asked for whole words as recorded, which a letter beside its space fails; then it is
    // read through the fold, its ends trimmed, and is still in its text, with no context, though the text holds its
    // characters as they were. The pass writes no such run since SMD-4529 (a run never starts or ends on white
    // space); whether the store refuses a raw caller's is SMD-5350.
    const ENDS_O = await cap("[148] ends: plan the count stands at 40 now, and the rest", 136), ENDS_N = await cap("[148] ends: status the count is 52 by June", 137);
    const pEnds = await part(ENDS_O, ENDS_N, "older", " the count stands at 40 ", " the count is 52 ", "updates", "[148] reason ends");
    const endsUnmoved = await quotesOf(pEnds);
    await edit(ENDS_O, "[148] ends: plan the count stands at 40 now, and the rest (checked)");
    await edit(ENDS_N, "[148] ends: status the count is 52 by June (checked)");
    const endsRow = byId(await list("pending", 100, JUDGE)).get(pEnds), endsMoved = await quotesOf(pEnds);
    assert(endsRow?.statement === " the count stands at 40 " && endsRow.shown_by === " the count is 52 "
        && endsUnmoved === JSON.stringify([true, "] ends: plan", "now, and the", true, "ends: status", "by June"])
        && endsRow.older_edited && endsRow.newer_edited && endsMoved === JSON.stringify([true, null, null, true, null, null]),
      `a statement and showing words recorded with white space at both ends are shown in their unmoved texts where their characters stand, and once each text has moved are read through the fold with the white space at either end folded: still in their texts, with no context (${endsUnmoved} → ${endsMoved})`);
    // Review pass 4. Whether a thought's text goes on beyond its head, at the edge: a text of 200 characters does
    // not, and one of 201 does, by the text's own length (the longer one holds a run of two spaces, so its fold
    // is 200 long: the fold's length said nothing followed).
    const H200 = `[148] exact ${"e".repeat(188)}`, H201 = `[148] exactly  ${"f".repeat(186)}`;
    const HO = await raw(H200), HN = await raw(H201);
    const pH = await part(HO, HN, "older", "exact", "exactly", "updates", "[148] reason head");
    const heads = byId(await list("pending", 100, JUDGE)).get(pH)!;
    assert(H200.length === 200 && H201.length === 201 && heads.older_head === H200 && heads.older_head_more === false && heads.newer_head === H201.slice(0, 200) && heads.newer_head_more === true,
      `a thought of 200 characters is all in its head, and one of 201 goes on beyond it (${heads.older_head.length}: ${heads.older_head_more}; ${heads.newer_head.length}: ${heads.newer_head_more})`);
    // Review pass 5. Each side's flag at both lengths: the row above puts the 200 on the older side and the 201 on the
    // newer alone, so a newer text of exactly 200 said to go on, and an older one of 201 said not to, each passed.
    const HEAD_O2 = await raw(`[148] exactly  ${"g".repeat(186)}`), HEAD_N2 = await raw(`[148] exact ${"h".repeat(188)}`);
    const pHead2 = await part(HEAD_O2, HEAD_N2, "older", "exactly", "exact", "updates", "[148] reason head twin");
    const heads2 = byId(await list("pending", 100, JUDGE)).get(pHead2);
    assert(heads2?.older_head.length === 200 && heads2.older_head_more === true && heads2.newer_head.length === 200 && heads2.newer_head_more === false,
      `…and the other way round: an older thought of 201 characters goes on beyond its head, and a newer one of 200 does not (${heads2?.older_head_more}; ${heads2?.newer_head_more})`);
    // Review pass 5. The newer side's trust and superseder: the rows above give both to the older side alone, and
    // with the newer side's two columns read as NULL every row passed. Its showing words stand at another place than
    // the statement, with nine characters after them: what follows them is counted from their own place.
    const GATE_N_TEXT = "[148] a later page an importer copied in says the gate is shut, for now";
    const GATE_O = await cap("[148] the gate was open on Friday", 130), GATE_N = await cap(GATE_N_TEXT, 131, "ingested");
    const pGate = await part(GATE_O, GATE_N, "older", "the gate was open on Friday", "the gate is shut", "updates", "[148] reason gate");
    const gateLater = await later("14100000-0000-4000-8000-000000000009", "[148] a thought that replaces the later page", "2031-08-01T00:00:00Z", GATE_N);
    const gate = async (context: number) => byId(await list("pending", 100, JUDGE, { context })).get(pGate);
    const mirrored = await gate(12), follows = GATE_N_TEXT.length - (GATE_N_TEXT.indexOf("the gate is shut") + "the gate is shut".length);
    assert(mirrored?.newer_trust === "ingested" && mirrored.older_trust === (await trustOf(GATE_O)) && mirrored.older_trust !== "ingested"
        && mirrored.newer_superseded_by === gateLater && mirrored.older_superseded_by === null
        && follows === 9 && (await gate(follows))?.shown_by_more_after === false && (await gate(follows - 1))?.shown_by_more_after === true,
      `the newer side carries its own trust and the thought that supersedes it, as the older side does, and what follows the showing words is counted from their own place (${mirrored?.older_trust}/${mirrored?.newer_trust}; ${mirrored?.newer_superseded_by === gateLater}; ${follows} follow)`);
    // Review pass 5. A quote at its text's first character: every other text here begins "[148] " ahead of its quote,
    // and twelve readings of a place of 1 as no place passed. Both quotes here begin their texts; 22 characters
    // follow the showing words, so a context of 21 is cut and one of 22 reaches the text's end.
    const KILN_O = await cap("[148] the kiln is hot today", 132), KILN_N = await cap("[148] the kiln cooled by noon, and the rest", 133);
    const pKiln = await part(KILN_O, KILN_N, "older", "[148] the kiln is hot", "[148] the kiln cooled", "updates", "[148] reason first");
    const kiln = async (context: number) => {
      const r = byId(await list("pending", 100, JUDGE, { context })).get(pKiln);
      return JSON.stringify(r ? [r.statement_in_text, r.statement_before, r.statement_more_before, r.statement_after, r.statement_more_after, r.shown_by_in_text, r.shown_by_before, r.shown_by_more_before, r.shown_by_after, r.shown_by_more_after] : "not listed");
    };
    assert((await kiln(12)) === JSON.stringify([true, "", false, " today", false, true, "", false, " by noon, an", true])
        && (await kiln(21)) === JSON.stringify([true, "", false, " today", false, true, "", false, " by noon, and the res", true])
        && (await kiln(22)) === JSON.stringify([true, "", false, " today", false, true, "", false, " by noon, and the rest", false]),
      `a quote that begins its text is in it, with an empty context before it that is not cut, and what follows it is cut or whole by the text's own length (${await kiln(12)})`);
    // …and through the fold: each text written again in other capitals still says its quote, from its first character.
    await edit(KILN_O, "[148] THE KILN is hot today");
    await edit(KILN_N, "[148] THE KILN cooled by noon, and the rest");
    assert((await kiln(12)) === JSON.stringify([true, null, null, null, null, true, null, null, null, null]),
      `…and one its text holds from its first character in other capitals is in its text too, with no context (${await kiln(12)})`);
    // Review pass 5. A moved text is read as it is written, through 016's fold of capitals and white space alone, and
    // not through the fold of markup and typography the pass reads a quote by: an edit that only sets one word of the
    // statement in bold reads as having taken the statement out. Said in the file's header; SMD-5351 is the cure.
    const VANE_O = await cap("[148] the vane points north today", 134), VANE_N = await cap("[148] the vane was turned south at noon", 135);
    const pVane = await part(VANE_O, VANE_N, "older", "the vane points north", "the vane was turned south", "updates", "[148] reason vane");
    await edit(VANE_O, "[148] the **vane** points north today");
    const vane = byId(await list("pending", 100, JUDGE)).get(pVane);
    assert(vane?.older_edited === true && vane.statement_in_text === false && vane.statement_before === null && vane.shown_by_in_text === true && vane.newer_edited === false,
      `a statement whose text an edit only re-marked, one word set in bold, reads as no longer in its text: a moved text is read by its characters and 016's fold, not by the pass's fold of markup (${vane?.older_edited}, ${vane?.statement_in_text})`);

    // Review pass 2. The page's fingerprint is 016's rule written out, a measured trade, and nothing held the copy to
    // the function. Texts a fold could read another way each read unmoved against content_fingerprint_of's own
    // answer, which the part's write takes. A later file that changes what the function folds fails this row until
    // the listing is redefined with it: by the function's own source, read here (review pass 4: the eight texts
    // alone passed for five of eleven changed folds a reviewer tried, curly quotes and a soft hyphen among them,
    // which none of the eight holds).
    const fpSource = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'content_fingerprint_of(text)'::regprocedure`)).s).trim();
    const AWKWARD = ["[148] lantern a\u00a0no-break space", "[148] lantern zero\u200bwidth", "[148] lantern narrow\u202fno-break", "[148] lantern composed \u00e9t\u00e9", "[148] lantern decomposed e\u0301te\u0301", "[148] lantern form\ffeed and line\u2028separator", "[148] lantern \u3000ideographic space\u3000", "[148] lantern CAPITALS \t and\n breaks  "];
    const misread: string[] = [];
    for (const [i, t] of AWKWARD.entries()) {
      const ao = await raw(t), an = await raw(`[148] the lantern went out, ${i}`);
      const pa = await part(ao, an, "older", "lantern", "went out", "updates", `[148] reason awkward ${i}`);
      const r = byId(await list("pending", 100, JUDGE)).get(pa);
      if (!r || r.older_edited || r.newer_edited) misread.push(JSON.stringify(t));
    }
    assert(misread.length === 0 && fpSource === FINGERPRINT_RULE,
      `the page's own fingerprint agrees with content_fingerprint_of on ${AWKWARD.length} texts a fold could read another way, a no-break space, a zero-width space, composed and decomposed letters and an ideographic space among them, and the function is the one the copy was written from, its source word for word (${misread.length ? `read as moved: ${misread.join(", ")}` : "each unmoved"}; its last definer ${lastDefinerOf("content_fingerprint_of")}; ${fpSource === FINGERPRINT_RULE ? "the rule as copied" : fpSource.slice(0, 120)})`);

    // A re-apply is a no-op: one function of each name, the index as it was, the listing the same.
    const before = JSON.stringify(await list(null, 50, JUDGE));
    const again = await reapply(file.slice(0, 4));
    assert(again === file && (await functionsNamed("list_settled_parts")) === 1 && (await functionsNamed("ob1_quote_place")) === 1 && (await functionsNamed("ob1_part_quote_place")) === 1 && JSON.stringify(await list(null, 50, JUDGE)) === before
        && (await one<{ c: number }>(`SELECT count(*)::int AS c FROM pg_indexes WHERE tablename = 'settled_parts' AND indexname = 'settled_parts_listing_idx'`)).c === 1,
      `a re-apply is a no-op: one listing, one of each helper, one index, the listing as it was (${again})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    // The parts go with their thoughts (151's cascade), and their lineage rows with them.
    await db.exec(`DELETE FROM thoughts WHERE ${MINE}`);
    const left = (await one<{ c: number }>(`SELECT (SELECT count(*) FROM thoughts WHERE content LIKE '%[148]%')::int + (SELECT count(*) FROM settled_parts WHERE reason LIKE '[148]%')::int AS c`)).c;
    assert(left === 0, `the section leaves no thought and no part of its own behind (${left})`);
    await db.exec(`DELETE FROM ob1_agents WHERE label IN ('[148] op', '[148] late', '[148] renamed', '[148] renamed away')`);
  }
}

console.log("\n[149] Migration 164: the settled parts that stand on a thought — settled_parts_on gives, for each thought asked for, its accepted parts whose statement its text still says, read as the part's identity reads a statement; the first few of each in the order the text says them, with how many stand in all; each with its own words and the other thought of the pair; a pending, rejected or stale part on no read, and a statement edited out of its thought on none; through an index on the holder for accepted rows (SMD-4446 PR 3c)");
{
  const file = files.find((f) => f.endsWith("_parts_on_thoughts.sql")) ?? "no _parts_on_thoughts.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const SIG = "settled_parts_on(uuid[], int)";
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await restoreShipped("settled_parts_on", "record_settled_part", "review_settled_part", "update_thought");
  await db.exec(`DELETE FROM thoughts WHERE content LIKE '[149]%'`);
  await db.exec(`SELECT set_agent_kind('[149] op', 'operator')`);

  try {
    // The shape, a cell for each thing held, so a failure names its cell. Review pass 4: one assert of some
    // twenty-four conjuncts stood here, its message naming none, and half of them pinned the source's text for what
    // the read costs and answers: how often a helper's name stands in it, that position( does not, two MATERIALIZED,
    // one call written out, the literal 500. A body that answered and cost the same failed them, and a comment
    // naming a helper would have. Those are out: the cost is held by counting calls, below, and the answers by the
    // rows. What stays is what no row can see: the catalog's facts, the sentinels, and the two clauses a plan is
    // read from, which PGlite's planner (it runs with enable_seqscan off) would not show.
    const meta = await one<{ d: boolean; v: string; cols: string; cfg: string | null }>(`SELECT p.prosecdef AS d, p.provolatile AS v, array_to_string(p.proconfig, ',') AS cfg,
        array_to_string(array(SELECT n FROM unnest(p.proargnames, p.proargmodes) AS u(n, m) WHERE m = 't'), ',') AS cols FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const body = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
    const COLS = "holder_id,id,statement,shown_by,word,word_group,other_is,other_id,other_created_at,other_trust,other_head,judged_at,accepted_at,holder_edited,shown_by_in_text,place,total";
    const index = (await one<{ d: string | null }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'settled_parts_accepted_holder_idx'`))?.d ?? "";
    const cells: [string, boolean][] = [
      ["one function", (await functionsNamed("settled_parts_on")) === 1],
      ["SECURITY INVOKER", meta.d === false],
      ["STABLE", meta.v === "s"],
      [`its ${COLS.split(",").length} columns in order`, meta.cols === COLS],
      [`its comment naming ${NUM}`, new RegExp(`Migration ${NUM} / SMD-4446\\.$`).test(comment) && comment.includes(`(${NUM}, SMD-4446)`)],
      ["the three sentinels", /ob1:parts-on-a-thought/.test(body) && /ob1:a-holder-is-read-once/.test(body) && /ob1:a-part-shows-while-its-thought-says-it/.test(body)],
      // Planned once a connection, and 098's bound on a lock's wait (review pass 4), in the order the file sets them.
      ["its two settings", meta.cfg === "plan_cache_mode=force_generic_plan,lock_timeout=200ms"],
      ["the index on the holder for accepted rows", /ON (public\.)?settled_parts USING btree \(holder_id\) WHERE \(status = 'accepted'(::text)?\)$/.test(index)],
      // The read asks the index's own terms: the status and the holder, and nothing that would read the rest of the table.
      ["the read asking by that index's terms", /WHERE s\.status = 'accepted' AND s\.holder_id = ANY\(p_ids\)/.test(body)],
      // …and gives its rows in one order: by thought, then where its text says each, then the part's id.
      ["its rows in one order", /ORDER BY g\.holder_id, g\.place, g\.id;\s*END\s*$/.test(body)],
    ];
    const broken = cells.filter(([, held]) => !held).map(([name]) => name);
    assert(broken.length === 0,
      `one settled_parts_on: ${cells.map(([name]) => name).join(", ")} (${broken.length ? `NOT SO: ${broken.join("; ")}` : "each holds"}; ${meta.d}/${meta.v}/${meta.cfg}; ${index.slice(-70)})`);

    // Review pass 4. The read looks for a quote through 016's fold written out, and takes "moved" from 016's
    // function: one rule in two places, as in 163's listing, which [148] holds the same way. Every fold in the body
    // is by the rule's own pattern, and the function is the one the copies were written from, its source word for
    // word. A later file that changes what the function folds fails here until this read is redefined with it (no
    // row of this section or of [20cz] failed for one the fourth code review simulated).
    const code = stripSqlComments(body);
    const folds = code.split("regexp_replace(").length - 1, byRule = code.split(", '\\s+', ' ', 'g')").length - 1;
    const ruleSource = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'content_fingerprint_of(text)'::regprocedure`)).s).trim();
    assert(folds === 4 && byRule === folds && ruleSource === FINGERPRINT_RULE,
      `the fold the read writes out is the one content_fingerprint_of says "moved" by: four folds in the body, each by the rule's own pattern, and the function the one the read was written from, its source word for word (${folds} folds, ${byRule} by the pattern; its last definer ${lastDefinerOf("content_fingerprint_of")}; ${ruleSource === FINGERPRINT_RULE ? "the rule as copied" : ruleSource.slice(0, 120)})`);

    type Row = {
      holder_id: string; id: string; statement: string; shown_by: string; word: string; word_group: string; other_is: string; other_id: string; other_created_at: Date | string | null;
      other_trust: string | null; other_head: string; judged_at: Date | string | null; accepted_at: Date | string | null; holder_edited: boolean; shown_by_in_text: boolean; place: number; total: number;
    };
    const on = (ids: (string | null)[] | null, per?: number | null) =>
      per === undefined ? q<Row>(`SELECT * FROM settled_parts_on($1::uuid[])`, [ids]) : q<Row>(`SELECT * FROM settled_parts_on($1::uuid[], $2::int)`, [ids, per]);
    const JUDGE = "consolidate:stub+writer@p4d6";
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer" });
    type T = { id: string };
    const cap = async (content: string, at: number, event?: Record<string, unknown>) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, embedding_model: EMBEDDING_MODEL, ...(event ? { event } : {}) }), unit(at)])).r.id;
    const edit = async (id: string, content: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [id, content])).r;
    type Rec = { action?: string; id?: string };
    const part = async (o: string, n: string, holder: string, statement: string, shown: string, word: string) => {
      const r = (await one<{ r: Rec }>(`SELECT record_settled_part($1::uuid, $2::uuid, $3, $4, $5, $6, '[149] a reason', $7, content_fingerprint_of((SELECT content FROM thoughts WHERE id = $1::uuid)), content_fingerprint_of((SELECT content FROM thoughts WHERE id = $2::uuid)), $8::jsonb) AS r`,
        [o, n, holder, statement, shown, word, JUDGE, RECIPE])).r;
      if (r.action !== "recorded" || !r.id) throw new Error(`not recorded: ${JSON.stringify(r)}`);
      return r.id;
    };
    const OP = (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = '[149] op'`)).id;
    const decide = async (id: string, decision: string) => {
      const r = (await one<{ r: { ok?: boolean; status?: string } }>(`SELECT review_settled_part($1::uuid, $2, '[149] a note', $3::jsonb, true) AS r`, [id, decision, JSON.stringify({ name: "[149] op", agent_id: OP })])).r;
      await db.exec(`SELECT set_config('ob1.actor', '', false)`);
      if (r.ok !== true) throw new Error(`not decided: ${JSON.stringify(r)}`);
    };

    // One pair, the older thought holding four statements and the newer one; the parts recorded out of the order the
    // older text says them, so the read's order is the text's and not the rows'.
    const O1 = await cap("[149] The exporter ships on Friday. The count stands at 40. The review is open. The budget is 10k. Once more: The count stands at 40.", 90);
    const N1 = await cap("[149] the exporter shipped on Thursday; the count is 52 now; the review closed on Monday; the budget went to 12k", 91, { trust: "ingested" });
    const pCount = await part(O1, N1, "older", "The count stands at 40", "the count is 52 now", "updates");
    const pShip = await part(O1, N1, "older", "The exporter ships on Friday", "the exporter shipped on Thursday", "implements");
    const pReview = await part(O1, N1, "older", "The review is open", "the review closed on Monday", "resolves");
    const pBudget = await part(O1, N1, "older", "The budget is 10k", "the budget went to 12k", "revises");
    const pNewer = await part(O1, N1, "newer", "the budget went to 12k", "The budget is 10k", "corrects");

    // Before any decision: a pending part is on no read.
    const none = await on([O1, N1], 50);
    await decide(pCount, "accept"); await decide(pShip, "accept"); await decide(pNewer, "accept"); await decide(pBudget, "reject");
    const first = await on([O1, N1], 50);
    const mine = first.filter((r) => r.holder_id === O1), theirs = first.filter((r) => r.holder_id === N1);
    const [ship, count] = mine;
    // Review pass 5: a cell for each thing held, as the shape row above has them since review pass 4. One assert
    // joined these twenty-seven conditions under a message that named none: a body wrong in any one column failed
    // it with the passing run's words.
    const newerPart = theirs[0];
    const firstCells: [string, boolean][] = [
      ["none on any read before an accept", none.length === 0],
      ["two on the older thought and one on the newer", mine.length === 2 && theirs.length === 1],
      ["a pending and a rejected part on none", !first.some((r) => r.id === pReview || r.id === pBudget)],
      ["the first part its own words", ship !== undefined && ship.id === pShip && ship.statement === "The exporter ships on Friday" && ship.shown_by === "the exporter shipped on Thursday"],
      ["its word and its group", ship !== undefined && ship.word === "implements" && ship.word_group === "done_or_settled"],
      ["the other thought: which of the pair, its id and its trust", ship !== undefined && ship.other_is === "newer" && ship.other_id === N1 && ship.other_trust === "ingested"],
      ["the other thought's first words", ship !== undefined && ship.other_head === "[149] the exporter shipped on Thursday; the count is 52 now; the review closed on Monday; the budget went to 12k"],
      ["its three times given", ship !== undefined && ship.other_created_at !== null && ship.judged_at !== null && ship.accepted_at !== null],
      ["its two flags", ship !== undefined && ship.holder_edited === false && ship.shown_by_in_text === true],
      ["how many stand on its thought", ship !== undefined && Number(ship.total) === 2],
      ["a newer holder's part names the older thought, with no trust given", newerPart !== undefined && newerPart.id === pNewer && newerPart.other_is === "older" && newerPart.other_id === O1 && newerPart.other_trust === null],
      ["…its group and its total", newerPart !== undefined && newerPart.word_group === "no_longer_holds" && Number(newerPart.total) === 1],
      // Review pass 1: whether a NEWER holder's text has moved is read against the newer fingerprint (no row read it).
      ["…and its own text is not said edited", newerPart !== undefined && newerPart.holder_edited === false && newerPart.shown_by_in_text === true],
    ];
    const firstBroken = firstCells.filter(([, held]) => !held).map(([name]) => name);
    assert(firstBroken.length === 0,
      `with none accepted, none on any read; then the accepted parts alone, a pending and a rejected one on none: each with its own words, its word and group, the other thought of the pair (which it is, its trust, its first words), its times, and how many stand on its thought; a newer holder's part names the older as the other, and its own text is not said edited (${firstBroken.length ? `NOT SO: ${firstBroken.join("; ")}` : "each holds"}; ${none.length} → ${mine.length} + ${theirs.length})`);

    // The order is the text's: the exporter (said first) before the count, though the count's row is the older; a
    // statement the text says twice stands at its first place.
    assert(count.id === pCount && Number(ship.place) === "[149] ".length + 1 && Number(count.place) === "[149] The exporter ships on Friday. ".length + 1 && Number(ship.place) < Number(count.place),
      `the parts of one thought come in the order its text says them, not the order they were recorded in, and a statement said twice stands at its first place (${ship.place}, ${count.place})`);

    // A stale part is on no read either: a rebuild's mark says it is to be judged again.
    await db.query(`UPDATE settled_parts SET status = 'stale' WHERE id = $1::uuid`, [pReview]);
    const withStale = await on([O1], 50);
    await db.query(`UPDATE settled_parts SET status = 'pending' WHERE id = $1::uuid`, [pReview]);
    await decide(pReview, "accept");
    const three = await on([O1], 50);
    assert(withStale.length === 2 && three.length === 3 && three.map((r) => r.id).join() === [pShip, pCount, pReview].join() && three.every((r) => Number(r.total) === 3),
      `a stale part is on no read; accepted, it joins the others in its place in the text, and each row counts the three (${withStale.length} → ${three.map((r) => r.place).join(", ")})`);

    // How many of each thought: three by default and for NULL, as many as asked from one to fifty, one below one; the
    // total says how many stand whatever is shown.
    const per = async (n: number | null | undefined) => { const r = await on([O1], n); return `${r.length}/${r[0] ? Number(r[0].total) : 0}`; };
    const BULK_O = await cap(`[149] bulk: ${Array.from({ length: 52 }, (_, i) => `item ${String(i + 1).padStart(2, "0")} stands;`).join(" ")}`, 92);
    const BULK_N_TEXT = `[149] bulk, later: every item was closed. ${"z".repeat(520)}`;
    const BULK_N = await cap(BULK_N_TEXT, 93);
    await db.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
                    SELECT $1::uuid, $2::uuid, 'older', 'item ' || lpad(g::text, 2, '0') || ' stands', 'every item was closed', 'resolves', '[149] bulk', 'fp-o', 'fp-n', $3::text,
                           timestamptz '2026-10-01 00:00:00+00', 'accepted', timestamptz '2026-10-02 00:00:00+00'
                      FROM generate_series(1, 52) g`, [BULK_O, BULK_N, JUDGE]);
    const bulk = await on([BULK_O], 1000), two = await on([O1, BULK_O], 2);
    assert((await per(undefined)) === "3/3" && (await per(null)) === "3/3" && (await per(2)) === "2/3" && (await per(1)) === "1/3" && (await per(0)) === "1/3" && (await per(-4)) === "1/3"
        && bulk.length === 50 && Number(bulk[0].total) === 52 && bulk[0].statement === "item 01 stands" && bulk[49].statement === "item 50 stands"
        && two.filter((r) => r.holder_id === O1).length === 2 && two.filter((r) => r.holder_id === BULK_O).length === 2 && two.filter((r) => r.holder_id === BULK_O).every((r) => Number(r.total) === 52)
        // Three of a thought that holds fifty-two, by default and for NULL; the other thought's first 500 characters,
        // the length the reads title a thought from (review pass 1: 200); the row's own two times.
        && (await on([BULK_O])).length === 3 && (await on([BULK_O], null)).length === 3 && bulk[0].other_head === BULK_N_TEXT.slice(0, 500) && bulk[0].other_head.length === 500
        && new Date(String(bulk[0].judged_at)).toISOString() === "2026-10-01T00:00:00.000Z" && new Date(String(bulk[0].accepted_at)).toISOString() === "2026-10-02T00:00:00.000Z",
      `three parts of a thought by default and for NULL, as many as asked from one to fifty and one below one, each thought counted apart; the total says how many stand whatever is shown; the other thought's first 500 characters, and the part's own two times, judged and accepted (${await per(undefined)}, ${await per(2)}, ${await per(0)}; ${bulk.length} of ${bulk[0]?.total})`);

    // What is asked: a thought with none, an id that is no thought, NULL and an empty list give no row; an id asked
    // twice gives its parts once; a NULL among the ids is passed over.
    const BARE = await cap("[149] a thought no part names", 94);
    assert((await on([BARE], 50)).length === 0 && (await on(["00000000-0000-4000-8000-0000000000aa"], 50)).length === 0 && (await on(null, 50)).length === 0 && (await on([], 50)).length === 0
        && (await on([O1, O1, null, BARE], 50)).length === 3,
      "a thought with no part, an id that is no thought, NULL and an empty list give no row; an id asked twice gives its parts once, and a NULL among the ids is passed over");

    // The fold: a text edited in capitals and spacing alone still says the statement, as the part's identity reads
    // it. Its fingerprint has not moved, and the part's place is its place in the folded text. Both places the text
    // says it are edited, so the statement is found through the fold alone.
    await edit(O1, "[149] The exporter ships on Friday. THE   COUNT stands at 40. The review is open. The budget is 10k. Once more: the COUNT  stands at 40.");
    const folded = await on([O1], 50);
    assert(folded.length === 3 && folded.map((r) => r.id).join() === [pShip, pCount, pReview].join() && folded.every((r) => r.holder_edited === false)
        && Number(folded[1].place) === "[149] the exporter ships on friday. ".length + 1,
      `a text edited in capitals and spacing alone still says its statement: the part stands, in its place among the others, and its thought does not read as edited (${folded.map((r) => r.place).join(", ")})`);
    // Edited elsewhere: the parts stand, and each says its thought has moved since it was judged.
    await edit(O1, "[149] The exporter ships on Friday. THE   COUNT stands at 40. The review is open. The budget is 10k. A line added later.");
    const elsewhere = await on([O1], 50);
    // Edited out: the statement leaves its thought, and the part is on no read. Its row stays, accepted, and the
    // listing still has it.
    await edit(O1, "[149] The exporter ships on Friday. The count was taken again. The review is open. The budget is 10k. A line added later.");
    const out = await on([O1], 50);
    const kept = await one<{ status: string; listed: number }>(`SELECT s.status, (SELECT count(*)::int FROM list_settled_parts('accepted', 200) l WHERE l.id = s.id AND NOT l.statement_in_text) AS listed FROM settled_parts s WHERE s.id = $1::uuid`, [pCount]);
    assert(elsewhere.length === 3 && elsewhere.every((r) => r.holder_edited === true)
        && out.map((r) => r.id).join() === [pShip, pReview].join() && out.every((r) => Number(r.total) === 2 && r.holder_edited === true) && kept.status === "accepted" && kept.listed === 1,
      `a text edited elsewhere keeps its parts, each saying its thought has moved; a statement edited out of its thought is on no read and is not counted, while its row stays accepted and the listing still has it, its quote said gone (${elsewhere.length} → ${out.length} of ${out[0]?.total})`);

    // Review pass 1: standing is read from the words at each read. A statement that left its thought and is in it
    // again is shown again, by the judgement made before it left: nothing acted on the accepted part meanwhile. Then
    // out once more, for the rows below.
    await edit(O1, "[149] The exporter ships on Friday. A new line. The count stands at 40. The review is open. The budget is 10k. A line added later.");
    const back = await on([O1], 50);
    await edit(O1, "[149] The exporter ships on Friday. The count was taken again. The review is open. The budget is 10k. A line added later.");
    assert(back.map((r) => r.id).join() === [pShip, pCount, pReview].join() && back.every((r) => Number(r.total) === 3 && r.holder_edited === true) && (await on([O1], 50)).length === 2,
      `a statement that left its thought and is in it again is shown settled again, by the judgement made before it left, its thought said to have moved; out again, it is on no read (${out.length} → ${back.length} → 2)`);

    // The other thought's side. Its words in other capitals and spacing are still its words, as the fold reads
    // them; edited out, the row says so, and the part still stands on its holder.
    await edit(N1, "[149] THE EXPORTER   shipped on thursday; the count is 52 now; the review closed on Monday; the budget went to 12k");
    const shownFolded = (await on([O1], 50))[0], newerFolded = (await on([N1], 50))[0];
    await edit(N1, "[149] the exporter went out early; the count is 52 now; the review closed on Monday; the budget went to 12k");
    const shown = await on([O1], 50), newerMoved = (await on([N1], 50))[0];
    // Review pass 1: N1 holds a part of its own (pNewer). Its text in other capitals and spacing has not moved; with
    // other words it has, and the part says so, read against the NEWER fingerprint.
    assert(newerFolded?.id === pNewer && newerFolded.holder_edited === false && newerMoved?.id === pNewer && newerMoved.holder_edited === true && newerMoved.shown_by_in_text === true,
      `a part the newer thought holds says its thought has moved once that text's words change, and not for capitals and spacing alone (${newerFolded?.holder_edited} → ${newerMoved?.holder_edited})`);
    assert(shownFolded.id === pShip && shownFolded.shown_by_in_text === true && shown.length === 2 && shown[0].id === pShip && shown[0].shown_by_in_text === false && shown[0].shown_by === "the exporter shipped on Thursday" && shown[1].shown_by_in_text === true
        && shown[0].other_head.startsWith("[149] the exporter went out early"),
      `the words that show a part in other capitals and spacing are still in the other thought, as the fold reads them; edited out of it, the part still stands on its holder, with the words as its row keeps them, said to be no longer in that text, and the other thought's first words as they are now (${shown[0].shown_by_in_text}, ${shown[1].shown_by_in_text})`);

    // The other thought deleted takes the part with it (151's cascade): nothing stands on the holder.
    const before = (await on([BULK_O], 50)).length;
    await db.query(`SELECT delete_thought($1::uuid)`, [BULK_N]);
    assert(before === 50 && (await on([BULK_O], 50)).length === 0, `a part goes with either of its thoughts: the other thought deleted, nothing stands on the holder (${before} → 0)`);

    // Nothing here superseded a thought, and the parts are those written less the pair deleted. This is 151's
    // behaviour, an accept that points at nothing and a cascade, and not the read's (review pass 4: the row said "no
    // read having moved one", and held nothing of the read). The read cannot write: it is STABLE, which the shape
    // row holds, and Postgres refuses a write in such a function (run on PostgreSQL 16: 0A000).
    const marks = await one<{ pointed: number; rows: number }>(`SELECT (SELECT count(*)::int FROM thoughts WHERE content LIKE '[149]%' AND supersedes IS NOT NULL) AS pointed, (SELECT count(*)::int FROM settled_parts WHERE reason LIKE '[149]%') AS rows`);
    assert(marks.pointed === 0 && marks.rows === 5, `no accept of the section superseded a thought, and the parts' rows are those written less the deleted pair's: five (${marks.pointed}, ${marks.rows})`);

    // Review pass 1: a part stands on its thought while the text says its statement as whole words, the pass's own
    // rule (163's ob1_quote_place): an edit that leaves the statement inside a longer word or number takes the part
    // off the read, read exactly or through the fold, where a plain substring kept it. The showing words likewise.
    const WO = await cap("[149] The tally is 5 today. It is Compatible with PostgreSQL 16. Untested on staging; later tested on staging.", 96);
    const WN = await cap("[149] the tally rose to 9; the fleet moved to PostgreSQL 17", 97);
    const pTally = await part(WO, WN, "older", "The tally is 5", "the tally rose to 9", "updates");
    const pCompat = await part(WO, WN, "older", "Compatible with PostgreSQL 16", "moved to PostgreSQL 17", "updates");
    const pTested = await part(WO, WN, "older", "tested on staging", "the fleet moved", "resolves");
    for (const id of [pTally, pCompat, pTested]) await decide(id, "accept");
    const standW = await on([WO], 10);
    // "tested on staging" is first said inside "Untested": its place is the later one, as whole words.
    const testedW = standW.find((r) => r.id === pTested);
    await edit(WO, "[149] THE tally is 52 today. It is Incompatible with PostgreSQL 16. Untested on staging; later Tested on staging.");
    await edit(WN, "[149] the tally rose to 90; the fleet moved to PostgreSQL 17");
    const afterW = await on([WO], 10);
    const stillW = afterW.find((r) => r.id === pTested);
    assert(standW.map((r) => r.id).join() === [pTally, pCompat, pTested].join() && standW.every((r) => r.shown_by_in_text && Number(r.total) === 3)
        && testedW !== undefined && Number(testedW.place) === "[149] The tally is 5 today. It is Compatible with PostgreSQL 16. Untested on staging; later ".length + 1
        && afterW.length === 1 && stillW !== undefined && Number(stillW.total) === 1 && stillW.holder_edited === true && stillW.shown_by_in_text === true,
      `a part stands on its thought while the text says its statement as whole words: one first said inside a longer word stands at its later place; edited inside a longer word ("Incompatible") or number ("52") two parts leave the read, exactly and through the fold, and one still said as whole words in other capitals stays (${standW.length} → ${afterW.length}; place ${testedW?.place})`);
    // The showing words by the same rule, on a part still standing: "the tally rose to 9" is not said by "rose to 90".
    const pMoved = await part(WO, WN, "older", "Untested on staging", "the tally rose to 90", "updates");
    await decide(pMoved, "accept");
    await edit(WN, "[149] the tally rose to 900; the fleet moved to PostgreSQL 17");
    const shownW = await on([WO], 10);
    assert(shownW.length === 2 && shownW.find((r) => r.id === pMoved)?.shown_by_in_text === false && shownW.find((r) => r.id === pTested)?.shown_by_in_text === true,
      `the words that show a part are read as whole words too: showing words an edit ran on into a longer number are no longer in the other text, and others still are (${shownW.map((r) => r.shown_by_in_text).join("/")})`);

    // Review pass 1: every place is on one scale, the folded text's. A part found as written was placed by its offset
    // in the text and one found through the fold by its offset in the folded text: with thirty spaces before the
    // first statement and the second edited in capitals alone, the second (folded place 36) came before the first
    // (47 as written), and a read of one showed the lamp where the text says the gate first.
    const SO = await cap(`[149] one scale.${" ".repeat(30)}The gate is shut. The lamp is lit.`, 100), SN = await cap("[149] the gate was opened and the lamp put out", 101);
    const pGate = await part(SO, SN, "older", "The gate is shut", "the gate was opened", "updates"), pLamp = await part(SO, SN, "older", "The lamp is lit", "the lamp put out", "updates");
    await decide(pGate, "accept"); await decide(pLamp, "accept");
    await edit(SO, `[149] one scale.${" ".repeat(30)}The gate is shut. the LAMP is lit.`);
    const scaled = await on([SO], 50), scaledOne = await on([SO], 1);
    assert(scaled.map((r) => r.id).join() === [pGate, pLamp].join() && scaled.every((r) => r.holder_edited === false && Number(r.total) === 2)
        && Number(scaled[0].place) === "[149] one scale. ".length + 1 && Number(scaled[1].place) === "[149] one scale. the gate is shut. ".length + 1 && scaledOne.length === 1 && scaledOne[0].id === pGate,
      `every part of a thought is placed on one scale, the folded text's: a statement found as written after a long run of white space still comes before one an edit of capitals left to the fold, and a read of one shows the text's first (${scaled.map((r) => r.place).join(", ")}; ${scaledOne[0]?.id === pGate})`);

    // ...and in the other thought's text alone: the holder's own text saying the same words does not keep them shown.
    const HO = await cap("[149] The valve is open. The valve was shut, they said.", 98), HN = await cap("[149] The valve was shut in May", 99);
    const pValve = await part(HO, HN, "older", "The valve is open", "The valve was shut", "updates");
    await decide(pValve, "accept");
    const valveBefore = (await on([HO]))[0]?.shown_by_in_text;
    await edit(HN, "[149] The valves were shut in May");
    const valveAfter = (await on([HO]))[0]?.shown_by_in_text;
    assert(valveBefore === true && valveAfter === false, `the showing words are read in the other thought's text alone: the holder's own text saying them does not keep them shown (${valveBefore} -> ${valveAfter})`);

    // Review pass 2: the other thought's time is the OTHER thought's. Both thoughts of a pair are moved back, by ten
    // days and by five, so neither time is the holder's, nor when the part was judged or accepted: a read that gave
    // any of those in this column passed every suite.
    const TO = await cap("[149] times: the door is open", 102), TN = await cap("[149] times: the door was closed", 103);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '10 days' WHERE id = $1::uuid`, [TO]);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '5 days' WHERE id = $1::uuid`, [TN]);
    const pDoor = await part(TO, TN, "older", "the door is open", "the door was closed", "updates"), pDoorBack = await part(TO, TN, "newer", "the door was closed", "the door is open", "corrects");
    await decide(pDoor, "accept"); await decide(pDoorBack, "accept");
    const ms = (v: Date | string | null) => (v === null ? NaN : v instanceof Date ? v.getTime() : new Date(v).getTime());
    const capturedAt = Object.fromEntries((await q<{ id: string; at: Date | string }>(`SELECT id::text AS id, created_at AS at FROM thoughts WHERE id IN ($1::uuid, $2::uuid)`, [TO, TN])).map((r) => [r.id, ms(r.at)]));
    const [doorOn] = await on([TO], 5), [doorBackOn] = await on([TN], 5);
    assert(doorOn?.id === pDoor && doorBackOn?.id === pDoorBack && ms(doorOn.other_created_at) === capturedAt[TN] && ms(doorBackOn.other_created_at) === capturedAt[TO] && capturedAt[TO] < capturedAt[TN]
        && ms(doorOn.other_created_at) !== ms(doorOn.judged_at) && ms(doorOn.other_created_at) !== ms(doorOn.accepted_at),
      `the other thought's time is that thought's own capture time, not the holder's and not the part's: the older's part gives the newer's, and the newer's the older's (${new Date(capturedAt[TO]).toISOString()} / ${new Date(capturedAt[TN]).toISOString()})`);

    // Review pass 2. What is looked for is the run the pass stored, and the pass takes a mark at a run's edge in with
    // it: `_count to 5` from `retry_count to 5`. PR 3a-1's second review pass made 163's helper not ask what stands
    // beside such an end, so the accepted part shows on its thought, as written and through the fold. Before it no
    // read found one, though its thought never moved.
    const MO = await cap("[149] marks: we set retry_count to 5 for the exporter.", 104), MN = await cap("[149] marks: the retry count went to 9", 105);
    const pMark = await part(MO, MN, "older", "_count to 5", "the retry count went to 9", "updates");
    await decide(pMark, "accept");
    const [marked] = await on([MO], 5);
    await edit(MO, "[149] marks: we set RETRY_COUNT to 5 for the exporter.");
    const [markedFolded] = await on([MO], 5);
    assert(marked?.id === pMark && Number(marked.place) === "[149] marks: we set retry".length + 1 && marked.holder_edited === false
        && markedFolded?.id === pMark && Number(markedFolded.place) === Number(marked.place) && markedFolded.holder_edited === false,
      `a part whose stored run begins with a mark the pass took in beside a letter shows on its thought, as written and through the fold (${marked?.place}, ${markedFolded?.place})`);

    // Review pass 3. A text the part was judged at is not judged again (163's ob1_part_quote_place; PR 3a-1's third
    // review found the listing saying "no longer in its text" of texts nobody had edited). The pass records a
    // statement by its own rule, which is not the database's at every character: a Thai statement that follows a
    // vowel sign, which this database reads as standing inside a word. Accepted, such a part stands on its unmoved
    // thought. Then by cases no class decides. A statement and showing words that each stand inside a longer number
    // in their own unmoved text are on the read. Each text is asked for whole words once it has moved, by its own
    // flag: an edit of the other thought says its words are gone and leaves the part standing, and an edit of the
    // holder takes the part off the read. For an older holder and for a newer one, whose two flags are the other way.
    const VO = await cap("[149] ระบบนี้ดีมากแล้ว ใช้งานได้", 106), VN = await cap("[149] the system was switched off in May", 107);
    const pThai = await part(VO, VN, "older", "มากแล้ว", "switched off in May", "updates");
    await decide(pThai, "accept");
    const [thaiOn] = await on([VO], 5);
    const helperOnThai = (await one<{ at: number }>(`SELECT ob1_quote_place(lower($1::text), lower($2::text)) AS at`, ["[149] ระบบนี้ดีมากแล้ว ใช้งานได้", "มากแล้ว"])).at;
    const NO = await cap("[149] seam: the count is 52 in the ledger", 108), NN = await cap("[149] seam: the count rose to 60 by June", 109);
    const pInside = await part(NO, NN, "older", "the count is 5", "the count rose to 6", "updates");
    await decide(pInside, "accept");
    const [insideOn] = await on([NO], 5);
    await edit(NN, "[149] seam: the count rose to 60 by June (checked)");
    const [otherMoved] = await on([NO], 5);
    await edit(NO, "[149] seam: the count is 52 in the ledger (checked)");
    const holderMoved = await on([NO], 5);
    const QO = await cap("[149] seam: the tally is 70 in the ledger", 110), QN = await cap("[149] seam: the tally fell to 31 by June", 111);
    const pInsideN = await part(QO, QN, "newer", "the tally fell to 3", "the tally is 7", "corrects");
    await decide(pInsideN, "accept");
    const [newerOn] = await on([QN], 5);
    await edit(QO, "[149] seam: the tally is 70 in the ledger (checked)");
    const [newerOtherMoved] = await on([QN], 5);
    await edit(QN, "[149] seam: the tally fell to 31 by June (checked)");
    const newerHolderMoved = await on([QN], 5);
    assert(thaiOn?.id === pThai && thaiOn.holder_edited === false && thaiOn.shown_by_in_text === true && Number(thaiOn.place) === "[149] ระบบนี้ดี".length + 1
        && insideOn?.id === pInside && insideOn.holder_edited === false && insideOn.shown_by_in_text === true && Number(insideOn.place) === "[149] seam: ".length + 1
        && otherMoved?.id === pInside && otherMoved.holder_edited === false && otherMoved.shown_by_in_text === false && holderMoved.length === 0
        && newerOn?.id === pInsideN && newerOn.other_is === "older" && newerOn.holder_edited === false && newerOn.shown_by_in_text === true && Number(newerOn.place) === "[149] seam: ".length + 1
        && newerOtherMoved?.id === pInsideN && newerOtherMoved.holder_edited === false && newerOtherMoved.shown_by_in_text === false && newerHolderMoved.length === 0,
      `a text the part was judged at is not judged again: an accepted part whose statement the pass took after a vowel sign stands on its unmoved thought (the helper alone says ${helperOnThai} of it here), and so does one whose statement and showing words each stand inside a longer number; each text is asked for whole words once it has moved, the other thought's saying its words are gone and the holder's taking the part off the read, for an older holder and a newer (${[thaiOn?.place, insideOn?.shown_by_in_text, otherMoved?.shown_by_in_text, holderMoved.length, newerOn?.shown_by_in_text, newerOtherMoved?.shown_by_in_text, newerHolderMoved.length].join(", ")})`);

    // The third code review, on the read's own terms: seven that no row held, each mutant passing the section.
    // The folds first. Every text above is one line of single spaces. Here a statement and its showing words are
    // stored over line breaks, and a second pair with white space at either end, on thoughts nobody edited: both
    // parts stand, at their places in the folded text, their words in the other thought. Then both thoughts are
    // wrapped again, a tab, line breaks and runs of spaces where single spaces and line breaks stood. 016 reads
    // neither as moved, and the read is the same. So the holder's fold, the statement's at every run and not the
    // first alone, the other thought's and the showing words' own each read a tab or a line break as a space, and
    // white space at either end of a stored run as nothing.
    const FO_TEXT = "[149] fold: The exporter ships\non Friday\nat noon, they said. The lamp is lit.";
    const FN_TEXT = "[149] fold: it went out\non Thursday\nat ten; the lamp was put out";
    const FO = await cap(FO_TEXT, 112), FN = await cap(FN_TEXT, 113);
    const pFold = await part(FO, FN, "older", "The exporter ships\non Friday\nat noon", "went out\non Thursday\nat ten", "updates");
    const pTrim = await part(FO, FN, "older", "\n The lamp is lit\t", "\tthe lamp was put out \n", "updates");
    await decide(pFold, "accept"); await decide(pTrim, "accept");
    const foldShape = (rows: Row[]) => rows.map((r) => `${r.id === pFold ? "fold" : r.id === pTrim ? "trim" : "another"}@${r.place}:${r.holder_edited}/${r.shown_by_in_text}/${r.total}`).join(" ");
    const foldA = foldShape(await on([FO], 5));
    const FO_WRAPPED = "[149] fold: The exporter\tships on\nFriday at\n\n noon, they said. The   lamp\nis lit.";
    const FN_WRAPPED = "[149] fold: it went out on\nThursday at\tten; the lamp\nwas put   out";
    await edit(FO, FO_WRAPPED); await edit(FN, FN_WRAPPED);
    const wrapped = await q<{ id: string; content: string }>(`SELECT id::text AS id, content FROM thoughts WHERE id IN ($1::uuid, $2::uuid)`, [FO, FN]);
    const foldB = foldShape(await on([FO], 5));
    const FOLD_HELD = `fold@${"[149] fold: ".length + 1}:false/true/2 trim@${"[149] fold: the exporter ships on friday at noon, they said. ".length + 1}:false/true/2`;
    // Review pass 7. The head of the stored showing words. FN says the lamp's words after a space, so a fold that
    // left white space at the head of the stored run still found them there: with rtrim for btrim on the showing
    // words the four sections that hold the cut passed (the review's mutant), and 151 admits such a run. A second
    // pair's other thought says the same stored run straight after a bracket, where only a run trimmed at its head
    // is found.
    const BO = await cap("[149] fold: the lamp by the door is lit.", 130), BN = await cap("[149] fold: later (the lamp was put out) by hand", 131);
    const pBracket = await part(BO, BN, "older", "the lamp by the door is lit", "\tthe lamp was put out \n", "updates");
    await decide(pBracket, "accept");
    const [bracketed] = await on([BO], 5);
    assert(foldA === FOLD_HELD && foldB === FOLD_HELD && wrapped.find((t) => t.id === FO)?.content === FO_WRAPPED && wrapped.find((t) => t.id === FN)?.content === FN_WRAPPED
        && bracketed?.id === pBracket && bracketed.shown_by_in_text === true && bracketed.holder_edited === false && Number(bracketed.total) === 1,
      `a statement and showing words stored over line breaks, and a pair stored with white space at either end, stand on thoughts nobody edited, and still do once both thoughts are wrapped again with a tab, line breaks and runs of spaces: each fold reads any white space, at every run, and none at a stored run's ends, the head of the showing words among them, which a second other thought says straight after a bracket (${foldA} | ${foldB} | ${bracketed?.shown_by_in_text})`);

    // The cut's tie. Three later thoughts each show one statement settled: three parts at one place, a part being
    // one pair's judgement. Which of them the first `per` keeps is by the part's id, the order's last key, and not
    // by the order the rows were written in. Review pass 5: they are written c2, c3, c1, in neither order of their
    // ids. Written largest id first, the row passed with the id out of the window's order: this engine's plan hands
    // a holder's parts over in the reverse of the order written, so they reached the window smallest first anyway.
    // Review pass 7: nor by a key put before the id. The three shared one time of judging and one of accepting, so a
    // window ordered by place, then when judged, then id passed the four sections that hold the cut (the review's
    // mutant). Each has times of its own now, the smallest id judged last, and neither time's order, up or down, is
    // the ids'.
    const KO = await cap("[149] tie: the door is open, as the plan says", 114);
    const KN = [await cap("[149] tie: the door was closed on Monday", 115), await cap("[149] tie: the door stayed closed on Tuesday", 116), await cap("[149] tie: the door is closed for good", 117)];
    const TIE_WRITTEN = ["00000000-0000-4000-8000-0000000142c2", "00000000-0000-4000-8000-0000000142c3", "00000000-0000-4000-8000-0000000142c1"];
    const TIE = [...TIE_WRITTEN].sort();
    for (const [i, id] of TIE_WRITTEN.entries()) {
      await db.query(`INSERT INTO settled_parts (id, older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
                      VALUES ($1::uuid, $2::uuid, $3::uuid, 'older', 'the door is open', 'closed', 'updates', '[149] a tie', 'fp-o', 'fp-n', $4::text, timestamptz '2026-10-01 00:00:00+00' + $5::int * interval '1 hour', 'accepted', timestamptz '2026-10-02 00:00:00+00' + $6::int * interval '1 hour')`, [id, KO, KN[i], JUDGE, i, (i + 2) % 3]);
    }
    const tieOne = await on([KO], 1), tieTwo = await on([KO], 2), tieAll = await on([KO], 5);
    // The ids in the order of each of a part's two times, as the read gives the times back.
    const tieBy = (at: (r: Row) => Date | string | null) => [...tieAll].sort((a, b) => ms(at(a)) - ms(at(b))).map((r) => r.id);
    const tieJudged = tieBy((r) => r.judged_at), tieAccepted = tieBy((r) => r.accepted_at);
    const inIdOrder = (ids: string[]) => ids.join() === TIE.join() || ids.join() === [...TIE].reverse().join();
    assert(tieOne.length === 1 && tieOne[0].id === TIE[0] && Number(tieOne[0].total) === 3 && tieTwo.map((r) => r.id).join() === [TIE[0], TIE[1]].join()
        && tieAll.map((r) => r.id).join() === TIE.join() && new Set(tieAll.map((r) => Number(r.place))).size === 1 && TIE_WRITTEN.join() !== TIE.join() && TIE_WRITTEN.join() !== [...TIE].reverse().join()
        && new Set(tieAll.map((r) => ms(r.judged_at))).size === 3 && new Set(tieAll.map((r) => ms(r.accepted_at))).size === 3 && tieJudged[2] === TIE[0] && !inIdOrder(tieJudged) && !inIdOrder(tieAccepted),
      `parts at one place are cut by their ids: of three written in neither order of their ids, each judged and accepted at a time of its own, the smallest id judged last and neither time's order the ids', a read of one keeps the smallest and a read of two the two smallest (${tieOne[0]?.id.slice(-2)}; ${tieTwo.map((r) => r.id.slice(-2)).join()}; place ${tieAll[0]?.place}; judged ${tieJudged.map((id) => id.slice(-2)).join()}; accepted ${tieAccepted.map((id) => id.slice(-2)).join()})`);

    // Which words the other thought is asked for: the words that show the part, never the statement. The other
    // thought here says the holder's statement itself, and once edited no longer says the showing words. And both
    // texts are read whole: a statement far into its thought stands, and showing words far into the other thought
    // are found there, past the 500 characters the row carries of it and past the 6,000 the pass reads.
    const GO = await cap("[149] quote: the gate is shut.", 118), GN = await cap("[149] quote: the gate is shut no longer; it was opened in May", 119);
    const pQuote = await part(GO, GN, "older", "the gate is shut", "it was opened in May", "updates");
    await decide(pQuote, "accept");
    const [quoteHeld] = await on([GO], 5);
    await edit(GN, "[149] quote: the gate is shut no longer; it stood open by June");
    const [quoteGone] = await on([GO], 5);
    const FAR = "word ".repeat(1300);
    const LO = await cap(`[149] far: ${FAR}the valve is open.`, 120), LN = await cap(`[149] far: ${FAR}the valve was shut in May`, 121);
    const pFar = await part(LO, LN, "older", "the valve is open", "the valve was shut in May", "updates");
    await decide(pFar, "accept");
    const [far] = await on([LO], 5);
    // Review pass 7. …and the fold's arm reads the other thought whole too. LN says its words as written, so the
    // first arm finds them and the second never reads that text: with that arm given the text's first 6,000
    // characters the four sections that hold the cut passed (the review's mutant), and SMD-4643 is to decide a bound
    // on the text read. A second pair's other thought says the words as far in and, once edited, in other capitals,
    // which only the fold finds: on a text 016 reads as unmoved (capitals alone), then on one that has moved (words
    // more), where the arm asks for whole words. Which of the two each read is, the row asks by the read's own test.
    const UO = await cap("[149] far, folded: the pump is on.", 132), UN = await cap(`[149] far, folded: ${FAR}the pump was switched off in May`, 133);
    const pFarFold = await part(UO, UN, "older", "the pump is on", "the pump was switched off in May", "updates");
    await decide(pFarFold, "accept");
    const farOtherMoved = async () => (await one<{ moved: boolean }>(`SELECT s.newer_fingerprint IS DISTINCT FROM content_fingerprint_of(x.content) AS moved FROM settled_parts s JOIN thoughts x ON x.id = s.newer_id WHERE s.id = $1::uuid`, [pFarFold])).moved;
    await edit(UN, `[149] far, folded: ${FAR}THE PUMP was switched OFF in May`);
    const [farFold] = await on([UO], 5), farFoldWas = await farOtherMoved();
    await edit(UN, `[149] far, folded: ${FAR}THE PUMP was switched OFF in May, as planned`);
    const [farFoldMoved] = await on([UO], 5), farFoldIs = await farOtherMoved();
    assert(quoteHeld?.id === pQuote && quoteHeld.shown_by_in_text === true && quoteGone?.id === pQuote && quoteGone.shown_by_in_text === false && quoteGone.holder_edited === false
        && far?.id === pFar && Number(far.place) === `[149] far: ${FAR}`.length + 1 && far.shown_by_in_text === true && far.other_head.length === 500 && !far.other_head.includes("valve")
        && farFold?.id === pFarFold && farFold.shown_by_in_text === true && farFoldWas === false && farFoldMoved?.id === pFarFold && farFoldMoved.shown_by_in_text === true && farFoldIs === true
        && farFoldMoved.holder_edited === false && !farFoldMoved.other_head.includes("PUMP"),
      `the other thought is asked for the words that show the part, not for the statement: one that says the statement and no longer those words reads as not holding them; and both texts are read whole, a statement ${FAR.length} characters into its thought standing and showing words as far into the other found, as written and, where that thought says them in other capitals, through the fold, on a text that has not moved and on one that has (${quoteHeld?.shown_by_in_text} -> ${quoteGone?.shown_by_in_text}; place ${far?.place}, ${far?.shown_by_in_text}; through the fold ${farFold?.shown_by_in_text}, and moved ${farFoldIs}: ${farFoldMoved?.shown_by_in_text})`);

    // Review pass 5. The first character. No fixture put a statement, or the words that show it, where its thought
    // begins, so the read's tests of a place (above 0) passed as "above 1" in every section: a thought that
    // opens with its settled statement would have lost the part. Here the statement opens the older thought and
    // the showing words the newer; then the newer is set in other capitals and given words more, so its text has
    // moved, no longer holds the words as written, and the fold's arm finds them at its first character.
    // Review pass 6: the edit changed capitals alone, which 016's fingerprint folds, so the text had not moved, and no
    // row in any suite held the fold's arm for a text that has: a body that answered "not shown" for every moved
    // text passed. (And of the read's three tests of a place this row holds two: the as-written arm's stands at
    // "above 1", as pass 5's own tag says.)
    const ZO = await cap("[149] first: the hatch is shut. The rest follows.", 124), ZN = await cap("[149] first: the hatch was opened in May, and stays so", 125);
    const pZ = await part(ZO, ZN, "older", "[149] first: the hatch is shut", "[149] first: the hatch was opened in May", "updates");
    await decide(pZ, "accept");
    const [zWritten] = await on([ZO], 5);
    await edit(ZN, "[149] FIRST: THE HATCH WAS OPENED IN MAY, and stays so, as of June");
    const [zFolded] = await on([ZO], 5);
    assert(zWritten?.id === pZ && Number(zWritten.place) === 1 && zWritten.shown_by_in_text === true && Number(zWritten.total) === 1
        && zFolded?.id === pZ && Number(zFolded.place) === 1 && zFolded.shown_by_in_text === true && zFolded.holder_edited === false,
      `a statement that opens its thought stands at place 1, and showing words that open the other thought are found there, as written and, once that thought is edited into other capitals and words more, through the fold (${zWritten?.place}/${zWritten?.shown_by_in_text} -> ${zFolded?.place}/${zFolded?.shown_by_in_text})`);
    // Review pass 5. An end the helper does not ask beside. The header, the function's comment and two READMEs said
    // a statement an edit ran on into a letter or digit is on no read, and named no exception: 163's helper asks
    // nothing beside a statement's own closing parenthesis (nor an opening bracket, nor an emphasis mark), so this
    // one still stands, its holder said edited; the same edit after a digit takes the part off the read.
    const EO = await cap("[149] mark: the cost (est.) is high, they said.", 126), EN = await cap("[149] mark: the cost came in under plan", 127);
    const DO = await cap("[149] digit: the count is 5, they said.", 128), DN = await cap("[149] digit: the count went past fifty", 129);
    const pE = await part(EO, EN, "older", "the cost (est.)", "the cost came in under plan", "updates");
    const pD = await part(DO, DN, "older", "the count is 5", "the count went past fifty", "updates");
    await decide(pE, "accept"); await decide(pD, "accept");
    const ended = [(await on([EO], 5)).length, (await on([DO], 5)).length];
    await edit(EO, "[149] mark: the cost (est.)imated is high, they said."); await edit(DO, "[149] digit: the count is 52, they said.");
    const endRows = await on([EO], 5), digitRows = await on([DO], 5);
    assert(ended.join() === "1,1" && endRows.length === 1 && endRows[0].id === pE && endRows[0].holder_edited === true && digitRows.length === 0,
      `a statement an edit ran on into a letter from its own closing parenthesis still stands, its holder said edited, where one run on into a digit after a digit is on no read (${ended.join()} -> ${endRows.length}/${endRows[0]?.holder_edited}, ${digitRows.length})`);

    // The read's cost, held by counting calls, as [148] holds the listing's. (No row's answer shows it: three bodies
    // that undo review pass 1's cost fixes keep every row, and kept every count of names in the source that the
    // shape row made until review pass 4 took those out. They read the
    // other thought before the cut, take the fingerprint once a part, or fold every thought of the brain.) Both
    // functions are replaced by copies that count their calls and answer as the shipped ones do, declared as those
    // are. A thought with twelve parts, three asked for: the helper once a part for the places and once a row
    // returned for the other thought's words, and one fingerprint, the holder's. A thought with none: neither. A
    // part whose words the other thought no longer says: the helper once more, in the arm that reads the fold, and
    // one more fingerprint, the other thought's, taken in that arm alone.
    const CO = await cap(`[149] cost: ${Array.from({ length: 12 }, (_, i) => `entry ${String(i + 1).padStart(2, "0")} holds;`).join(" ")}`, 122);
    const CN = await cap("[149] cost, later: every entry was closed", 123);
    await db.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
                    SELECT $1::uuid, $2::uuid, 'older', 'entry ' || lpad(g::text, 2, '0') || ' holds', 'every entry was closed', 'resolves', '[149] cost', 'fp-o', 'fp-n', $3::text,
                           timestamptz '2026-10-01 00:00:00+00', 'accepted', timestamptz '2026-10-02 00:00:00+00'
                      FROM generate_series(1, 12) g`, [CO, CN, JUDGE]);
    const counts: string[] = [];
    await db.exec(`CREATE SEQUENCE calls_149_place; CREATE SEQUENCE calls_149_print;
      ALTER FUNCTION ob1_quote_place(text, text) RENAME TO ob1_quote_place_shipped;
      CREATE FUNCTION ob1_quote_place(p_text text, p_quote text) RETURNS int LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $f$ BEGIN PERFORM nextval('calls_149_place'); RETURN ob1_quote_place_shipped(p_text, p_quote); END $f$;
      ALTER FUNCTION content_fingerprint_of(text) RENAME TO content_fingerprint_of_shipped;
      CREATE FUNCTION content_fingerprint_of(p_content text) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $f$ BEGIN PERFORM nextval('calls_149_print'); RETURN content_fingerprint_of_shipped(p_content); END $f$`);
    try {
      const counted = async (ids: string[], per: number) => {
        await db.exec(`ALTER SEQUENCE calls_149_place RESTART; ALTER SEQUENCE calls_149_print RESTART`);
        const rows = await on(ids, per);
        const n = await one<{ place: string; print: string }>(`SELECT (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM calls_149_place)::text AS place, (SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM calls_149_print)::text AS print`);
        return `${rows.length} rows, ${n.place} places, ${n.print} fingerprints`;
      };
      counts.push(await counted([CO], 3));
      counts.push(await counted([BARE], 3));
      counts.push(await counted([GO], 5));
    } catch (e) { counts.push(`threw: ${(e as Error).message.slice(0, 120)}`); } finally {
      await db.exec(`DROP FUNCTION ob1_quote_place(text, text); ALTER FUNCTION ob1_quote_place_shipped(text, text) RENAME TO ob1_quote_place;
        DROP FUNCTION content_fingerprint_of(text); ALTER FUNCTION content_fingerprint_of_shipped(text) RENAME TO content_fingerprint_of;
        DROP SEQUENCE calls_149_place; DROP SEQUENCE calls_149_print`);
    }
    assert(counts.join(" | ") === "3 rows, 15 places, 1 fingerprints | 0 rows, 0 places, 0 fingerprints | 1 rows, 3 places, 2 fingerprints"
        && (await functionsNamed("ob1_quote_place")) === 1 && (await functionsNamed("content_fingerprint_of")) === 1 && (await on([CO], 3)).length === 3,
      `the read asks where a quote stands once a part of the thoughts asked for and once a row returned, and takes one fingerprint a holder: twelve parts and three rows, a thought with none, and a part whose words the other thought no longer says, which the fold's arm asks once more with that thought's fingerprint; the shipped functions are back (${counts.join(" | ")})`);

    // A re-apply is a no-op: one function, the index as it was, the read the same.
    const was = JSON.stringify(await on([O1, N1], 50));
    const again = await reapply(file.slice(0, 4));
    assert(again === file && (await functionsNamed("settled_parts_on")) === 1 && JSON.stringify(await on([O1, N1], 50)) === was
        && (await one<{ c: number }>(`SELECT count(*)::int AS c FROM pg_indexes WHERE tablename = 'settled_parts' AND indexname = 'settled_parts_accepted_holder_idx'`)).c === 1,
      `a re-apply is a no-op: one function, one index, the read as it was (${again})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    // The parts go with their thoughts (151's cascade), and their lineage rows with them.
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[149]%'`);
    await db.exec(`DELETE FROM ob1_agents WHERE label = '[149] op'`);
  }
}

console.log("\n[150] Migration 165: the validity read's partly settled mark — thought_validity carries, beside a thought's validity state, the accepted settled parts standing on it: validity.settled {total, parts}, each part its id, group and word, the other thought of its pair and which it is, when it was accepted, whether its thought's text has moved and whether the words that show it are still in the other; in the order the thought's text says them, at most three, total counting them all; none as an empty list; a pending, rejected or stale part and a statement edited out in no mark; no word of either thought; for a role that may not read the parts null, with part in unread, under either plan; no state, found level or record of any axis moved, the answer less the mark being the stale parts' file's whole; one read for the call, 164's, after the loop and behind an IF of its own; the body that file's verbatim but for the mark and its comment that file's with the key named and two sentences after; 149 or that file applied again takes the mark away and the shipped file restores it; a re-apply a no-op (SMD-4446)");
{
  const file = files.find((f) => f.endsWith("_partly_settled.sql")) ?? "no _partly_settled.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const staleFile = files.find((f) => f.endsWith("_stale_parts.sql")) ?? "no _stale_parts.sql";
  const validityFile = files.find((f) => /^\d{3}_thought_validity\.sql$/.test(f)) ?? "no NNN_thought_validity.sql";
  const onFile = files.find((f) => f.endsWith("_parts_on_thoughts.sql")) ?? "no _parts_on_thoughts.sql";
  const SIG = "thought_validity(uuid[])";
  // The sentence this file adds to the function's comment, whole (review pass 1: the rows read its first and last
  // words with anything between). Review pass 4: its count of parts is the function's own c_parts, read from the
  // file, where both were typed (a c_parts of 20 left the catalog saying "at most 3" with every row passing once
  // three counts were retyped); and it names no count of the server's, which a change of fetch's bound would have
  // left wrong in every brain.
  const C_PARTS = /\bc_parts\s+constant\s+int\s*:=\s*(\d+)\s*;/.exec(readFileSync(join(MIGRATIONS, file), "utf8"))?.[1] ?? "no c_parts";
  const markSentence = (lockMs: string) => ` Since migration ${file.slice(0, 3)} (SMD-4446) validity carries settled beside its state: {total, parts:[{part, group, word, other, other_is, accepted_at, edited, shown_by_in_text}]}, the accepted settled parts standing on the thought as settled_parts_on (${onFile.slice(0, 3)}) reads them, at most ${C_PARTS} in the order its text says them with total counting them all (fetch shows more of a thought's, each with its words); {total:0, parts:[]} with none, and null where the role may not read settled_parts (part in unread) or where that read could not be run (part read; the envelope's settled_unread then gives the SQLSTATE and the message: a function away, EXECUTE refused, or a lock not granted in that read's ${lockMs} ms). It is a mark beside the state and moves none: the state is as it reads, a superseded thought with a part superseded.`;
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await restoreShipped("thought_validity", "settled_parts_on", "record_settled_part", "review_settled_part", "record_supersession_proposal", "update_thought");
  // Review pass 7: the bound that sentence names is the read's own setting, read from the catalog once the shipped
  // read stands, as its count of parts is read from the file. It was typed here and in the comment, so a later
  // carrier of the read with another bound left every brain's comment naming one the read no longer has, with
  // this row passing.
  const LOCK_MS = /lock_timeout=(\d+)ms/.exec(String((await one<{ c: unknown }>(`SELECT proconfig AS c FROM pg_proc WHERE oid = 'settled_parts_on(uuid[], int)'::regprocedure`)).c))?.[1] ?? "no lock_timeout";
  const MARK_SENTENCE = markSentence(LOCK_MS);
  await db.exec(`DELETE FROM thoughts WHERE content LIKE '[150]%'`);
  await db.exec(`SELECT set_agent_kind('[150] op', 'operator')`);

  try {
    // The shape: one function, the only one this file defines, STABLE and SECURITY INVOKER as it was; its comment
    // keeps 149's and the stale parts' sentences, names the key in the answer's shape and says what this file adds; the
    // sentinel is in the body.
    const meta = await one<{ d: boolean; v: string }>(`SELECT p.prosecdef AS d, p.provolatile AS v FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const body = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
    assert((await functionsNamed("thought_validity")) === 1 && definedIn(file).join() === "thought_validity" && meta.d === false && meta.v === "s"
        && /Migration 149 \/ SMD-3887\./.test(comment) && new RegExp(`Since migration ${staleFile.slice(0, 3)} \\(SMD-4446\\) a settled part's lineage row`).test(comment)
        && /validity:\{state, found, records, settled\}, review:\{state, records\}/.test(comment)
        && comment.endsWith(MARK_SENTENCE)
        && /ob1:partly-settled-sits-beside-the-state/.test(body),
      `one thought_validity, the only function this file defines, STABLE and SECURITY INVOKER still; its comment keeps 149's and the stale parts' sentences, names settled in the answer's shape and says what ${NUM} adds; the sentinel (${meta.d}/${meta.v}; ${lastDefinerOf("thought_validity")}; ${definedIn(file).join()})`);

    // Nothing else of thought_validity moves: this file's is the stale parts' file's verbatim but for the mark's
    // two pieces, each taken out by its own text, and a piece that is not found counts against the row ([139]'s
    // rule: a replace that finds nothing changes nothing). Its comment is that file's with the key named in the
    // answer's shape and two sentences after, the mark's and that it moves no state (taken out as one piece).
    const text = (f: string) => readFileSync(join(MIGRATIONS, f), "utf8");
    const validityIn = (f: string) => { const x = text(f); const i = x.indexOf("CREATE OR REPLACE FUNCTION thought_validity("); return i < 0 ? `no thought_validity in ${f}` : x.slice(i, x.indexOf("\n$$;\n", i)); };
    const commentIn = (f: string) => { const x = text(f); const i = x.indexOf("COMMENT ON FUNCTION thought_validity(uuid[]) IS\n"); return i < 0 ? `no comment on thought_validity in ${f}` : x.slice(i, x.indexOf("';\n", i) + 3); };
    const less = (whole: string, pieces: [string | RegExp, string][]) => {
      let out = whole, found = 0;
      for (const [piece, without] of pieces) { const next = out.replace(piece, without); if (next !== out) found++; out = next; }
      return { out, found };
    };
    // Review pass 1: no piece is a span of anything. The mark's read is its code whole, under comment lines that are
    // comment lines (a statement put in above `IF r_part THEN` was inside a `[\s\S]*?` and passed, a contested thought
    // then reading unknown past fifty ids); the key is its line whole; the comment's sentence is the sentence. And
    // three pieces more since the answer is gathered in an array and made JSON once.
    // Review pass 2: the read is in a block of its own, under comment lines that name the files by number.
    // Review pass 5: the read is made after the loop, so the loop is the stale parts' file's own but for the
    // gathering, and the mark is two pieces: its declarations, and after the loop its read with the answer's
    // making, where each found thought takes its key. (Read first, it gave up on a lock and the loop then waited
    // for the same lock: test-upgrade's leg for this file holds that, on a Postgres with two sessions.)
    const listingFile = files.find((f) => f.endsWith("_parts_listing.sql")) ?? "no _parts_listing.sql";
    const MARK_READ = [
      "  IF r_part AND EXISTS (SELECT 1 FROM unnest(v_out) AS g(o) WHERE g.o -> 'found' = 'true'::jsonb) THEN",
      `    -- A block of its own (review pass 2): ${onFile.slice(0, 3)}'s read, or ${listingFile.slice(0, 3)}'s helper under`,
      "    -- it, can be away or closed to the caller on a brain changed by hand, and",
      "    -- since PR 3c-1's fourth pass it gives up on a lock after 200 ms (55P03:",
      "    -- review pass 4). The mark is then not read, null with `part` still read,",
      "    -- the envelope says which of the three it was, and the rest of the answer",
      "    -- stands, as fetch and the pages answer `settled: null` there. Before,",
      `    -- every validity call raised, where ${staleFile.slice(0, 3)}'s body answered.`,
      "    -- After the loop (review pass 5), where it was the call's first read:",
      "    -- under a lock held on thoughts or on settled_parts it gave up after its",
      "    -- 200 ms, the loop then waited for the same lock with no bound, and the",
      "    -- call answered without its mark for a lock that was gone. Here it asks",
      "    -- for locks the call holds already, wherever the loop read the table.",
      "    -- And only where the call found a thought (review pass 6): one whose ids",
      `    -- are no thought has nothing to mark, and ${staleFile.slice(0, 3)}'s body read no part for`,
      "    -- it. Made for such a call, the read waited its 200 ms on a lock held on",
      "    -- settled_parts, and the envelope named a state beside no thought.",
      "    BEGIN",
      "      SELECT jsonb_object_agg(x.holder_id::text, jsonb_build_object('total', x.total, 'parts', x.parts)) INTO v_settled",
      "        FROM (SELECT s.holder_id, max(s.total) AS total,",
      "                     jsonb_agg(jsonb_build_object('part', s.id, 'group', s.word_group, 'word', s.word, 'other', s.other_id, 'other_is', s.other_is,",
      "                                                  'accepted_at', s.accepted_at, 'edited', s.holder_edited, 'shown_by_in_text', s.shown_by_in_text)",
      "                               ORDER BY s.place, s.id) AS parts",
      "                FROM settled_parts_on(v_ids, c_parts) s",
      "               GROUP BY s.holder_id) x;",
      "    EXCEPTION WHEN undefined_function OR insufficient_privilege OR lock_not_available THEN",
      "      v_mark_why  := SQLSTATE;",
      "      v_mark_said := SQLERRM;",
      "    END;",
      "  END IF;",
    ].join("\n");
    const SENTINEL = [
      "  -- ob1:partly-settled-sits-beside-the-state — a CONTRACT SENTINEL, not prose",
      "  -- (the 014 convention), read by db/test-schema.ts and by preflight's",
      "  -- validity row, which takes it for \"this body carries the mark\". The",
      "  -- accepted settled parts standing on each thought asked for: a statement",
      "  -- of its text that the other thought of a pair shows no longer holds, or",
      "  -- is done, while the thought stands (docs/claim-validity.md;",
      `  -- docs/subject-anchored-claims.md, row 8). One read for the call, ${onFile.slice(0, 3)}'s:`,
      "  -- the read fetch and the search and list pages make, so the mark here and",
      "  -- the parts there cannot disagree. It is set beside each validity state",
      "  -- below and moves nothing: no state, no found level and no record of any",
      "  -- axis reads it. Behind its own IF, as every read here is: a role that may",
      "  -- not read settled_parts is never planned against it, gets null for the",
      "  -- mark, and has `part` in unread.",
    ].join("\n");
    // The answer's making, after the read: each found thought takes its key, and the envelope its reason.
    const MARK_SET = [
      "  -- Each found thought's validity takes the mark, beside the state and never",
      "  -- in place of it: the parts standing on the thought, none as an empty list",
      "  -- (the one place none is given its shape), and null where the role may not",
      `  -- read them or ${onFile.slice(0, 3)}'s read could not be run. The envelope says why the mark`,
      "  -- was not read, where its read was tried and could not be made. Absent",
      "  -- otherwise: an answer whose mark was read, or was not asked for, is as it",
      "  -- was.",
      "  RETURN jsonb_build_object('ok', true, 'cap', c_cap, 'thoughts',",
      "           COALESCE((SELECT jsonb_agg(CASE WHEN e.o -> 'found' = 'true'::jsonb",
      "                                           THEN jsonb_set(e.o, '{validity,settled}',",
      "                                                          CASE WHEN r_part AND v_mark_why IS NULL",
      "                                                               THEN COALESCE(v_settled -> (e.o ->> 'id'), jsonb_build_object('total', 0, 'parts', '[]'::jsonb))",
      "                                                               ELSE 'null'::jsonb END)",
      "                                           ELSE e.o END ORDER BY e.n)",
      "                       FROM unnest(v_out) WITH ORDINALITY AS e(o, n)), '[]'::jsonb))",
      "         || CASE WHEN v_mark_why IS NULL THEN '{}'::jsonb",
      "                 ELSE jsonb_build_object('settled_unread', jsonb_build_object('state', v_mark_why, 'message', v_mark_said)) END;",
    ].join("\n");
    const PIECES: [string | RegExp, string][] = [
      [`  -- partly settled (${NUM}): how many parts of a thought the read lists, and\n  -- the accepted parts standing on each thought asked for, by the thought's\n  -- id (null until read, and where no thought asked for holds one).\n  c_parts     constant int := ${C_PARTS};\n  v_settled   jsonb;\n  -- Where ${onFile.slice(0, 3)}'s read of them was tried and could not be made: its SQLSTATE\n  -- and what Postgres said, for the answer's envelope (review pass 4). The\n  -- mark is read where the role may read the parts and that read answered:\n  -- r_part AND v_mark_why IS NULL (review pass 5: a flag of its own said\n  -- the same, and the handler set both).\n  v_mark_why  text;\n  v_mark_said text;\n`, ""],
      // Review pass 3: the sentinel's comment as its text, the read's file by the number the tree gives it. A pattern
      // for "comment lines" stood here: it took any line, a number left behind by a renumber among them, and a
      // lone carriage return as part of a comment, which Postgres ends there.
      [`  END LOOP;\n\n${SENTINEL}\n${MARK_READ}\n\n${MARK_SET}`, "  END LOOP;\n\n  RETURN jsonb_build_object('ok', true, 'cap', c_cap, 'thoughts', v_out);"],
      ["  -- Each thought's answer, gathered as an array and made JSON once at the end\n  -- (SMD-4446 PR 3c-3, review pass 1): appended to a jsonb array, the whole\n  -- answer was copied at every thought.\n  v_out       jsonb[] := '{}';\n", "  v_out       jsonb := '[]'::jsonb;\n"],
      ["      v_out := array_append(v_out, v_gone);\n", "      v_out := v_out || jsonb_build_array(v_gone);\n"],
      ["    v_out := array_append(v_out, jsonb_build_object(\n", "    v_out := v_out || jsonb_build_array(jsonb_build_object(\n"],
    ];
    const COMMENT_PIECES: [string | RegExp, string][] = [
      ["validity:{state, found, records, settled}, review:{state, records}", "validity:{state, found, records}, review:{state, records}"],
      // The sentence as the file writes it, a quote doubled (review pass 2: the sentence gained one).
      [`${MARK_SENTENCE.replace(/'/g, "''")}';\n`, "';\n"],
    ];
    const asStale = less(validityIn(file), PIECES), commentAsStale = less(commentIn(file), COMMENT_PIECES);
    assert(asStale.out === validityIn(staleFile) && asStale.found === PIECES.length
        && commentAsStale.out === commentIn(staleFile) && commentAsStale.found === COMMENT_PIECES.length,
      `this file's thought_validity is ${staleFile.slice(0, 3)}'s verbatim but for the mark and the answer's gathering, each of its ${PIECES.length} pieces there whole, and its comment is that file's with the key named and two sentences after (${asStale.found} and ${commentAsStale.found} found; ${asStale.out.length} vs ${validityIn(staleFile).length} chars, ${commentAsStale.out.length} vs ${commentIn(staleFile).length})`);

    type Part = { part: string; group: string; word: string; other: string; other_is: string; accepted_at: string; edited: boolean; shown_by_in_text: boolean };
    type Mark = { total: number; parts: Part[] };
    type V = { id: string; found: boolean; validity?: { state: string; found: string; records: unknown[]; settled?: Mark | null }; review?: { state: string }; freshness?: { state: string }; unread: string[] };
    const READ_SQL = `SELECT thought_validity($1::uuid[]) AS r`;
    const read = async (ids: (string | null)[]) => (await one<{ r: { ok: boolean; thoughts: V[] } }>(READ_SQL, [ids])).r.thoughts;
    const v = async (id: string) => (await read([id]))[0];
    const mark = async (id: string) => (await v(id)).validity?.settled ?? null;
    const ids = (m: Mark | null | undefined) => (m?.parts ?? []).map((p) => p.part).join();
    // The answer less the mark: what the read said before this file.
    const lessMark = (ts: V[]) => JSON.stringify(ts.map((t) => { if (!t.validity) return t; const { settled: _mark, ...rest } = t.validity; return { ...t, validity: rest }; }));
    const JUDGE = "consolidate:stub+writer@p4d6";
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer" });
    const cap = async (content: string, at: number) =>
      (await one<{ r: { id: string } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, embedding_model: EMBEDDING_MODEL }), unit(at)])).r.id;
    const edit = async (id: string, content: string) =>
      (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [id, content])).r;
    type Rec = { action?: string; id?: string };
    const part = async (o: string, n: string, holder: string, statement: string, shown: string, word: string) => {
      const r = (await one<{ r: Rec }>(`SELECT record_settled_part($1::uuid, $2::uuid, $3, $4, $5, $6, '[150] a reason', $7, content_fingerprint_of((SELECT content FROM thoughts WHERE id = $1::uuid)), content_fingerprint_of((SELECT content FROM thoughts WHERE id = $2::uuid)), $8::jsonb) AS r`,
        [o, n, holder, statement, shown, word, JUDGE, RECIPE])).r;
      if (r.action !== "recorded" || !r.id) throw new Error(`not recorded: ${JSON.stringify(r)}`);
      return r.id;
    };
    const OP = (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = '[150] op'`)).id;
    const ACTOR = JSON.stringify({ name: "[150] op", agent_id: OP });
    const decide = async (id: string, decision: string) => {
      const r = (await one<{ r: { ok?: boolean; status?: string } }>(`SELECT review_settled_part($1::uuid, $2, '[150] a note', $3::jsonb, true) AS r`, [id, decision, ACTOR])).r;
      await db.exec(`SELECT set_config('ob1.actor', '', false)`);
      if (r.ok !== true) throw new Error(`not decided: ${JSON.stringify(r)}`);
    };
    // No part: an empty list and a total of 0, in jsonb's own key order.
    const NONE = JSON.stringify({ parts: [], total: 0 });

    // One pair, the older thought holding four statements and the newer one; the parts recorded out of the order the
    // older text says them.
    const O1 = await cap("[150] The exporter ships on Friday. The count stands at 40. The review is open. The budget is 10k.", 95);
    const N1 = await cap("[150] the exporter shipped on Thursday; the count is 52 now; the review closed on Monday; the budget went to 12k", 96);
    const BARE = await cap("[150] a thought no part names", 97);
    const pCount = await part(O1, N1, "older", "The count stands at 40", "the count is 52 now", "updates");
    const pShip = await part(O1, N1, "older", "The exporter ships on Friday", "the exporter shipped on Thursday", "implements");
    const pReview = await part(O1, N1, "older", "The review is open", "the review closed on Monday", "resolves");
    const pBudget = await part(O1, N1, "older", "The budget is 10k", "the budget went to 12k", "revises");
    const pNewer = await part(O1, N1, "newer", "the budget went to 12k", "The budget is 10k", "corrects");

    // With none accepted: the key is there, an empty list, for a thought parts name and for one none does.
    const before = await read([O1, N1, BARE]);
    assert(before.length === 3 && before.every((t) => t.validity !== undefined && "settled" in t.validity && JSON.stringify(t.validity.settled) === NONE && t.validity.state === "unchallenged" && t.unread.length === 0),
      `with no part accepted the mark is an empty list with a total of 0, the key there, on a thought pending parts name as on one no part names (${before.map((t) => JSON.stringify(t.validity?.settled)).join(" ")})`);

    // Accepted, a part is in its thought's mark: its id, group and word, the other thought of the pair and which it
    // is, the time it was accepted, and the two flags. In the order the text says them, not the order recorded or
    // decided in. A rejected part and a pending one are in none.
    await decide(pCount, "accept"); await decide(pShip, "accept"); await decide(pNewer, "accept"); await decide(pBudget, "reject");
    const mO = await mark(O1), mN = await mark(N1);
    const [ship, count] = mO?.parts ?? [];
    const acceptedAt = async (id: string) => new Date(String((await one<{ t: string }>(`SELECT reviewed_at::text AS t FROM settled_parts WHERE id = $1::uuid`, [id])).t)).getTime();
    const KEYS = "accepted_at,edited,group,other,other_is,part,shown_by_in_text,word";
    assert(mO?.total === 2 && ids(mO) === [pShip, pCount].join() && Object.keys(ship ?? {}).sort().join() === KEYS && Object.keys(mO ?? {}).sort().join() === "parts,total"
        && ship.group === "done_or_settled" && ship.word === "implements" && ship.other === N1 && ship.other_is === "newer" && ship.edited === false && ship.shown_by_in_text === true
        && new Date(ship.accepted_at).getTime() === (await acceptedAt(pShip)) && new Date(count.accepted_at).getTime() === (await acceptedAt(pCount)) && count.word === "updates"
        && mN?.total === 1 && ids(mN) === pNewer && mN.parts[0].group === "no_longer_holds" && mN.parts[0].word === "corrects" && mN.parts[0].other === O1 && mN.parts[0].other_is === "older",
      `an accepted part is in its thought's mark with its id, group and word, the other thought of its pair and which that is, and when it was accepted; the parts in the order the text says them, not the order recorded or decided in; a rejected and a pending part in none; a newer holder's part names the older as the other (${mO?.total}: ${(mO?.parts ?? []).map((p) => p.word).join(", ")}; ${mN?.total}: ${mN?.parts[0]?.other_is}; keys ${Object.keys(ship ?? {}).sort().join()})`);
    // No word of either thought: the statement and the words that show it are fetch's to give.
    const carried = JSON.stringify([mO, mN]);
    assert(carried.length > 300 && !/exporter|stands at|52 now|budget|friday|thursday|review is|closed on/i.test(carried),
      `the mark carries no word of either thought: not the statement and not the words that show it (${carried.length} characters)`);

    // The mark and 164's read cannot disagree: the same parts, in the same order, and the same count.
    const on = await q<{ id: string; total: number }>(`SELECT id::text AS id, total FROM settled_parts_on($1::uuid[], 3)`, [[O1]]);
    assert(on.map((r) => r.id).join() === ids(mO) && Number(on[0]?.total) === mO?.total, `the mark lists the parts 164's read gives for the thought, in its order, and counts as it counts (${on.length} of ${on[0]?.total})`);

    // A stale part is in no mark; accepted, it joins the others at its place in the text.
    await db.query(`UPDATE settled_parts SET status = 'stale' WHERE id = $1::uuid`, [pReview]);
    const withStale = await mark(O1);
    await db.query(`UPDATE settled_parts SET status = 'pending' WHERE id = $1::uuid`, [pReview]);
    await decide(pReview, "accept");
    const three = await mark(O1);
    assert(withStale?.total === 2 && ids(withStale) === [pShip, pCount].join() && three?.total === 3 && ids(three) === [pShip, pCount, pReview].join(),
      `a stale part is in no mark; accepted, it joins the others at its place in the text (${withStale?.total} → ${three?.total})`);

    // Three of a thought that holds more, the first in its text's order, and the total counts them all (review pass 2:
    // twenty, fetch's count, until the bound was priced).
    const BULK_O = await cap(`[150] bulk: ${Array.from({ length: 22 }, (_, i) => `item ${String(i + 1).padStart(2, "0")} stands;`).join(" ")}`, 98);
    const BULK_N = await cap("[150] bulk, later: every item was closed", 99);
    await db.query(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
                    SELECT $1::uuid, $2::uuid, 'older', 'item ' || lpad(g::text, 2, '0') || ' stands', 'every item was closed', 'resolves', '[150] bulk', 'fp-o', 'fp-n', $3::text,
                           timestamptz '2026-10-01 00:00:00+00', 'accepted', timestamptz '2026-10-02 00:00:00+00'
                      FROM generate_series(22, 1, -1) g`, [BULK_O, BULK_N, JUDGE]);
    const bulk = await mark(BULK_O);
    const firstThree = (await q<{ id: string }>(`SELECT id::text AS id FROM settled_parts WHERE older_id = $1::uuid ORDER BY statement LIMIT 3`, [BULK_O])).map((r) => r.id).join();
    assert(bulk?.total === 22 && bulk.parts.length === 3 && ids(bulk) === firstThree && bulk.parts.every((p) => p.edited === true && new Date(p.accepted_at).toISOString() === "2026-10-02T00:00:00.000Z"),
      `a thought holding twenty-two standing parts lists three, the first in its text's order, and its total says twenty-two; a part judged at another text says its thought has moved (${bulk?.parts.length} of ${bulk?.total})`);

    // The state stands beside the mark, whatever it is: a superseded thought with an accepted part is superseded, a
    // contested one contested, and an unchallenged one unchallenged.
    const S_O = await cap("[150] The gate opens at nine. The badge desk is on floor two.", 100);
    const S_N = await cap("[150] the gate opens at ten now; the badge desk is on floor two", 101);
    const C_O = await cap("[150] The rota is Ana's. The pager is with Ben.", 102);
    const C_N = await cap("[150] the rota went to Cy; the pager is with Ben", 103);
    const pGate = await part(S_O, S_N, "older", "The gate opens at nine", "the gate opens at ten now", "revises");
    const pRota = await part(C_O, C_N, "older", "The rota is Ana's", "the rota went to Cy", "updates");
    await decide(pGate, "accept"); await decide(pRota, "accept");
    await db.query(`SELECT update_thought($1::uuid, p_actor => $2::jsonb, p_provenance => $3::jsonb)`, [S_N, ACTOR, JSON.stringify({ supersedes: S_O })]);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    await db.query(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.83, '[150]', 0.9, 'consolidate:[150]@p1', NULL, NULL, NULL, NULL)`, [C_O, C_N]);
    const ALL = [O1, N1, BARE, BULK_O, S_O, S_N, C_O, C_N];
    const withMark = await read(ALL);
    const by = (id: string) => withMark.find((t) => t.id === id)!;
    const said = (id: string) => `${by(id).validity?.state}/${by(id).validity?.found}/${by(id).validity?.settled?.total}`;
    assert(said(O1) === "unchallenged/unchallenged/3" && said(S_O) === "superseded/superseded/1" && said(C_O) === "contested/contested/1" && said(S_N) === "unchallenged/unchallenged/0" && said(BARE) === "unchallenged/unchallenged/0"
        && ids(by(S_O).validity?.settled) === pGate && ids(by(C_O).validity?.settled) === pRota,
      `the state stands beside the mark: an unchallenged thought with three parts is unchallenged, a superseded one with a part superseded, a contested one with a part contested, and a thought with none says so beside its state (${[O1, S_O, C_O, S_N, BARE].map(said).join(" ")})`);

    // The call: each thought its own parts, in the order asked, a repeat once; an id that is no thought has no
    // validity and so no mark.
    const ghost = "00000000-0000-4000-8000-0000000001a3";
    const mixed = await read([BARE, O1, ghost, null, N1, O1]);
    assert(mixed.map((t) => t.id).join() === [BARE, O1, ghost, N1].join() && JSON.stringify(mixed[0].validity?.settled) === NONE && ids(mixed[1].validity?.settled) === [pShip, pCount, pReview].join()
        && mixed[2].found === false && mixed[2].validity === undefined && ids(mixed[3].validity?.settled) === pNewer,
      `in one call each thought carries its own parts, in the order asked and a repeat once; an id that is no thought has no validity and no mark (${mixed.map((t) => t.validity?.settled?.total ?? "none").join(", ")})`);

    // It moves nothing. The stale parts' file applied again is the read without the mark: its answer for every
    // thought here is this file's less the one key, character for character. 149 applied again has no mark either,
    // and reads each state the same. The shipped file restores the mark.
    await reapply(staleFile.slice(0, 4));
    const noMark = await read(ALL);
    await reapply(validityFile.slice(0, 4));
    const noMark149 = await read(ALL);
    const restored = await restoreShipped("thought_validity");
    const back = await read(ALL);
    const states = (ts: V[]) => ts.map((t) => `${t.validity?.state}/${t.validity?.found}`).join();
    assert(lessMark(withMark) === JSON.stringify(noMark) && JSON.stringify(withMark) !== JSON.stringify(noMark) && noMark.every((t) => t.validity !== undefined && !("settled" in t.validity))
        && noMark149.every((t) => t.validity !== undefined && !("settled" in t.validity)) && states(noMark149) === states(withMark)
        && JSON.stringify(back) === JSON.stringify(withMark),
      `the mark moves nothing: ${staleFile.slice(0, 3)} applied again answers as this file does less the one key, for every thought here, superseded, contested and unchallenged; ${validityFile.slice(0, 3)} applied again has no mark and reads each state the same; the shipped file restores the mark (${lessMark(withMark) === JSON.stringify(noMark)}; ${states(noMark149) === states(withMark)}; restored ${restored})`);

    // The texts move. Edited elsewhere, a thought keeps its parts and each says its text has moved. A statement
    // edited out leaves the mark and the count. The other thought's words edited out: the part stands, and says so.
    await edit(O1, "[150] The exporter ships on Friday. The count stands at 40. The review is open. The budget is 10k. A line added later.");
    const elsewhere = await mark(O1);
    await edit(O1, "[150] The exporter ships on Friday. The count was taken again. The review is open. The budget is 10k. A line added later.");
    const out = await mark(O1);
    await edit(N1, "[150] the exporter went out early; the count is 52 now; the review closed on Monday; the budget went to 12k");
    const shown = await mark(O1);
    assert(elsewhere?.total === 3 && elsewhere.parts.every((p) => p.edited === true && p.shown_by_in_text === true)
        && out?.total === 2 && ids(out) === [pShip, pReview].join()
        && shown?.total === 2 && shown.parts[0].part === pShip && shown.parts[0].shown_by_in_text === false && shown.parts[1].shown_by_in_text === true
        && (await one<{ s: string }>(`SELECT status AS s FROM settled_parts WHERE id = $1::uuid`, [pCount])).s === "accepted",
      `a text edited elsewhere keeps its parts, each saying it has moved; a statement edited out of its thought leaves the mark and its count, its row still accepted; the other thought's words edited out, the part stands and says they are no longer there (${elsewhere?.total} → ${out?.total}; ${shown?.parts.map((p) => p.shown_by_in_text).join()})`);

    // A role that may not read the parts: the mark is null, the key there, and part is in unread; the validity state
    // is as the owner reads it. Under a custom plan and a generic one, with no permission error: the read is behind
    // its own IF. Granted the table, the role reads the mark.
    await db.exec(`DROP ROLE IF EXISTS ob1_150_reader; CREATE ROLE ob1_150_reader;
      GRANT SELECT ON thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten TO ob1_150_reader`);
    const asReader = async (list: string[], plan: string): Promise<V[]> => {
      await db.exec(`SET ROLE ob1_150_reader; SET plan_cache_mode = ${plan}`);
      try { return await read(list); }
      catch (e) { return [{ id: `raised ${String((e as { code?: string }).code ?? "?")}`, found: false, unread: [] }]; }
      finally { await db.exec(`RESET plan_cache_mode; RESET ROLE`); }
    };
    const unreadSaid = (ts: V[]) => ts.map((t) => `${t.validity?.state}|${t.validity !== undefined && "settled" in t.validity ? JSON.stringify(t.validity.settled) : "no key"}|${t.unread.join()}`).join(" ");
    const custom = await asReader([O1, S_O, BARE], "force_custom_plan"), generic = await asReader([O1, S_O, BARE], "force_generic_plan");
    await db.exec(`GRANT SELECT ON settled_parts TO ob1_150_reader`);
    const granted = await asReader([O1, S_O, BARE], "force_generic_plan");
    await db.exec(`REVOKE ALL ON thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten, settled_parts FROM ob1_150_reader; DROP ROLE ob1_150_reader`);
    const UNREAD = "unchallenged|null|part superseded|null|part unchallenged|null|part";
    assert(unreadSaid(custom) === UNREAD && unreadSaid(generic) === UNREAD
        && granted.map((t) => `${t.validity?.state}|${t.validity?.settled?.total}|${t.unread.join()}`).join(" ") === "unchallenged|2| superseded|1| unchallenged|0|",
      `a role that may not read settled_parts gets null for the mark, the key there, and part in unread, its validity state as the owner reads it, under a custom plan and a generic one and with no permission error; granted the table, it reads the mark (${unreadSaid(custom)} ; ${unreadSaid(generic)} ; ${granted.map((t) => t.validity?.settled?.total).join()})`);

    // Review pass 2. The read of the parts away, or closed to the caller: the mark is null with `part` still read, and
    // the rest of the answer is as it was. Before, every validity call raised there, where the stale parts' body
    // answered and fetch and the pages answer `settled: null`. Three ways: 164's read renamed away, 163's helper under
    // it renamed away, and EXECUTE on the read taken from the role that asks.
    const whole = await read([O1, S_O, BARE]);
    const raised = (e: unknown): V[] => [{ id: `raised ${String((e as { code?: string }).code ?? "?")}`, found: false, unread: [] }];
    // Review pass 4: the envelope's reason beside each answer, as its state and what Postgres said.
    const why: string[] = [];
    type Envelope = { ok: boolean; thoughts: V[]; settled_unread?: { state?: string; message?: string } };
    const readSaying = async (ids: (string | null)[]): Promise<V[]> => {
      const r = (await one<{ r: Envelope }>(READ_SQL, [ids])).r;
      why.push("settled_unread" in r ? `${r.settled_unread?.state}: ${r.settled_unread?.message}` : "no key");
      return r.thoughts;
    };
    const awayRead = async (away: string, back: string): Promise<V[]> => {
      await db.exec(away);
      try { return await readSaying([O1, S_O, BARE]); } catch (e) { why.push(`raised ${String((e as { code?: string }).code ?? "?")}`); return raised(e); } finally { await db.exec(back); }
    };
    const noRead = await awayRead(`ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_away`, `ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on`);
    const noHelper = await awayRead(`ALTER FUNCTION ob1_quote_place(text, text) RENAME TO ob1_quote_place_away`, `ALTER FUNCTION ob1_quote_place_away(text, text) RENAME TO ob1_quote_place`);
    const CLOSED_TABLES = "thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten, settled_parts";
    await db.exec(`DROP ROLE IF EXISTS ob1_150_closed; CREATE ROLE ob1_150_closed; GRANT SELECT ON ${CLOSED_TABLES} TO ob1_150_closed; REVOKE EXECUTE ON FUNCTION settled_parts_on(uuid[], int) FROM PUBLIC`);
    let closed: V[];
    try { await db.exec(`SET ROLE ob1_150_closed`); closed = await readSaying([O1, S_O, BARE]); }
    catch (e) { why.push(`raised ${String((e as { code?: string }).code ?? "?")}`); closed = raised(e); }
    finally { await db.exec(`RESET ROLE; GRANT EXECUTE ON FUNCTION settled_parts_on(uuid[], int) TO PUBLIC; REVOKE ALL ON ${CLOSED_TABLES} FROM ob1_150_closed; DROP ROLE ob1_150_closed`); }
    const NOT_RUN = "unchallenged|null| superseded|null| unchallenged|null|";
    // Review pass 4: a lock. 164's read gives up on one after 200 ms (PR 3c-1's fourth pass), and the handler named
    // two states, so a lock would have failed the whole call. One session holds no lock against itself, so the read
    // is replaced by one that raises what a lock's timeout raises; test-upgrade's leg for this file holds the lock
    // itself, on PostgreSQL 16. And any other failure of the read still fails the call, by choice: one that raises a
    // statement's timeout does.
    const RAISES = (state: string, said: string) => `ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_away;
      CREATE FUNCTION settled_parts_on(p_ids uuid[], p_per int DEFAULT 3) RETURNS TABLE (holder_id uuid, id uuid, statement text, shown_by text, word text, word_group text, other_is text, other_id uuid, other_created_at timestamptz, other_trust text, other_head text, judged_at timestamptz, accepted_at timestamptz, holder_edited boolean, shown_by_in_text boolean, place int, total int)
        LANGUAGE plpgsql STABLE AS $f$ BEGIN RAISE EXCEPTION '${said}' USING ERRCODE = '${state}'; END $f$`;
    const BACK = `DROP FUNCTION settled_parts_on(uuid[], int); ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on`;
    const locked = await awayRead(RAISES("55P03", "canceling statement due to lock timeout"), BACK);
    const timedOut = await awayRead(RAISES("57014", "canceling statement due to statement timeout"), BACK);
    const after = await readSaying([O1, S_O, BARE]);
    assert(unreadSaid(noRead) === NOT_RUN && unreadSaid(noHelper) === NOT_RUN && unreadSaid(closed) === NOT_RUN && unreadSaid(locked) === NOT_RUN
        && lessMark(noRead) === lessMark(whole) && lessMark(noHelper) === lessMark(whole) && lessMark(closed) === lessMark(whole) && lessMark(locked) === lessMark(whole) && JSON.stringify(after) === JSON.stringify(whole),
      `where the read of the parts cannot be run, its function away, the helper under it away, EXECUTE closed to the role, or a lock's timeout raised, the mark is null with part still read and every other key of the answer is as it was; put back, the mark is read again (${unreadSaid(noRead)} ; ${unreadSaid(noHelper)} ; ${unreadSaid(closed)} ; ${unreadSaid(locked)})`);
    assert(why.length === 6 && /^42883: function settled_parts_on\(.*\) does not exist/.test(why[0]) && /^42883: function ob1_quote_place\(.*\) does not exist/.test(why[1])
        && /^42501: permission denied for function settled_parts_on/.test(why[2]) && why[3] === "55P03: canceling statement due to lock timeout" && why[4] === "raised 57014" && why[5] === "no key"
        && timedOut[0]?.id === "raised 57014",
      `the envelope says which it was, by the state Postgres gave and its words: a function away (the read's or the helper's), EXECUTE refused, a lock's timeout; a statement's timeout under the read fails the call, as any other failure does; and an answer whose mark was read has no such key (${why.map((w) => w.slice(0, 44)).join(" | ")})`);

    // Review pass 3. One read for the call, behind an IF of its own, held by counting the read's calls. (Eleven clauses
    // read the function's source for it, and each is a clause of the comparison with the stale parts' file above. And
    // since review pass 2's block answers a refused read, the role's rows above pass with the read moved out of its
    // IF: a role that may not read the parts then pays a refused read and a rolled-back subtransaction at every
    // call, and no row said so.) 164's read is replaced by a copy that counts its calls and answers as the shipped
    // one does. Three thoughts asked by a role that reads the parts: one call. The same three by a role that may
    // not: none, and the answer the rows above read.
    const COUNT_TABLES = "thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten";
    let counted = "threw";
    const NO_THOUGHT_150 = "00000000-0000-4000-8000-000000000150";
    await db.exec(`CREATE SEQUENCE calls_150; ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_shipped;
      CREATE FUNCTION settled_parts_on(p_ids uuid[], p_per int DEFAULT 3) RETURNS TABLE (holder_id uuid, id uuid, statement text, shown_by text, word text, word_group text, other_is text, other_id uuid, other_created_at timestamptz, other_trust text, other_head text, judged_at timestamptz, accepted_at timestamptz, holder_edited boolean, shown_by_in_text boolean, place int, total int)
        LANGUAGE plpgsql STABLE AS $f$ BEGIN PERFORM nextval('calls_150'); RETURN QUERY SELECT * FROM settled_parts_on_shipped(p_ids, p_per); END $f$;
      DROP ROLE IF EXISTS ob1_150_counted; CREATE ROLE ob1_150_counted; GRANT SELECT ON ${COUNT_TABLES} TO ob1_150_counted; GRANT USAGE ON SEQUENCE calls_150 TO ob1_150_counted`);
    try {
      const calls = async () => Number((await one<{ n: string }>(`SELECT (CASE WHEN is_called THEN last_value ELSE 0 END)::text AS n FROM calls_150`)).n);
      const ownerSaid = (await read([O1, S_O, BARE])).map((t) => t.validity?.settled?.total).join();
      const afterOwner = await calls();
      // Review pass 6: nor does a call that found no thought make it: an id that is none, an empty list, nulls alone.
      // The read was made for each, with nothing to mark.
      await read([NO_THOUGHT_150]);
      await q(`SELECT thought_validity('{}'::uuid[]) AS r UNION ALL SELECT thought_validity(ARRAY[NULL, NULL]::uuid[])`);
      const afterNone = await calls();
      let roleSaid = "raised";
      await db.exec(`SET ROLE ob1_150_counted`);
      try { roleSaid = unreadSaid(await read([O1, S_O, BARE])); } catch (e) { roleSaid = `raised ${String((e as { code?: string }).code ?? "?")}`; } finally { await db.exec(`RESET ROLE`); }
      counted = `${ownerSaid} in ${afterOwner} call(s); none found in ${afterNone - afterOwner}; ${roleSaid} in ${(await calls()) - afterNone}`;
    } catch (e) { counted = `threw: ${(e as Error).message.slice(0, 120)}`; } finally {
      await db.exec(`RESET ROLE; DROP FUNCTION settled_parts_on(uuid[], int); ALTER FUNCTION settled_parts_on_shipped(uuid[], int) RENAME TO settled_parts_on;
        DROP OWNED BY ob1_150_counted; DROP ROLE ob1_150_counted; DROP SEQUENCE calls_150`);
    }
    assert(counted === `2,1,0 in 1 call(s); none found in 0; ${UNREAD} in 0` && (await functionsNamed("settled_parts_on")) === 1 && JSON.stringify(await read([O1, S_O, BARE])) === JSON.stringify(whole),
      `the mark is one read for the call, behind an IF of its own: three thoughts asked by a role that reads the parts make one call of 164's read; a call that found no thought, an id that is none, an empty list or nulls alone, makes none; and asked by a role that may not read the parts, none; the shipped read is back (${counted})`);

    // …and any other failure of that read fails the call, by choice (the file's header, review pass 3): the three the
    // body answers are states a deployment can be in, and another error is a fault an answer should not hide. A
    // stand-in that raises one of its own: the call raises it, where a body that caught everything answered "not read".
    let faulted = "answered";
    await db.exec(`ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_shipped;
      CREATE FUNCTION settled_parts_on(p_ids uuid[], p_per int DEFAULT 3) RETURNS TABLE (holder_id uuid, id uuid, statement text, shown_by text, word text, word_group text, other_is text, other_id uuid, other_created_at timestamptz, other_trust text, other_head text, judged_at timestamptz, accepted_at timestamptz, holder_edited boolean, shown_by_in_text boolean, place int, total int)
        LANGUAGE plpgsql STABLE AS $f$ BEGIN RAISE EXCEPTION 'a fault of the read''s own' USING ERRCODE = 'data_exception'; END $f$`);
    try { await read([O1, S_O, BARE]); } catch (e) { faulted = `raised ${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.slice(0, 40)}`; } finally {
      await db.exec(`DROP FUNCTION settled_parts_on(uuid[], int); ALTER FUNCTION settled_parts_on_shipped(uuid[], int) RENAME TO settled_parts_on`);
    }
    assert(faulted === "raised 22000: a fault of the read's own" && JSON.stringify(await read([O1, S_O, BARE])) === JSON.stringify(whole),
      `a failure of the mark's read that is none of the three the handler names (a missing function, a refusal, a lock's timeout) fails the call, and is not answered as not read; the shipped read back, the call answers as it did (${faulted})`);

    // Review pass 5: the answer is made after the loop, from the thoughts gathered. A list with no id to ask, empty
    // or nulls alone, gathers none, and still answers its thoughts as a list. (Review pass 6: this said "with no
    // word of a mark", which held only while the mark's read could run. The row after this one holds it with the
    // read away.)
    const noIds = await q<{ r: { ok?: boolean; cap?: number; thoughts?: unknown; settled_unread?: unknown } }>(`SELECT thought_validity('{}'::uuid[]) AS r UNION ALL SELECT thought_validity(ARRAY[NULL, NULL]::uuid[])`);
    assert(noIds.length === 2 && noIds.every((n) => n.r.ok === true && n.r.cap === 100 && Array.isArray(n.r.thoughts) && n.r.thoughts.length === 0 && !("settled_unread" in n.r)),
      `a list with no id to ask, empty or nulls alone, answers ok with its thoughts an empty list (${JSON.stringify(noIds.map((n) => n.r)).slice(0, 120)})`);

    // Review pass 6: the mark's read is made only where the call found a thought. With the read away, a call for an
    // id that is no thought, an empty list and nulls alone each answer with no reason in the envelope: each carried
    // the state, 42883 beside no thought to mark, since the read was made for every call. A call that found one
    // thought beside the id that is none still says it.
    await db.exec(`ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_away`);
    let noneFound = "threw";
    try {
      const said = async (sqlText: string) => { const r = (await one<{ r: Envelope }>(sqlText)).r; return `${r.thoughts.length} ${"settled_unread" in r ? r.settled_unread?.state : "no key"}`; };
      noneFound = [await said(`SELECT thought_validity(ARRAY['${NO_THOUGHT_150}']::uuid[]) AS r`), await said(`SELECT thought_validity('{}'::uuid[]) AS r`), await said(`SELECT thought_validity(ARRAY[NULL]::uuid[]) AS r`),
        await said(`SELECT thought_validity(ARRAY['${NO_THOUGHT_150}', '${BARE}']::uuid[]) AS r`)].join(" | ");
    } catch (e) { noneFound = `threw: ${(e as Error).message.slice(0, 100)}`; } finally { await db.exec(`ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on`); }
    assert(noneFound === "1 no key | 0 no key | 0 no key | 2 42883" && JSON.stringify(await read([O1, S_O, BARE])) === JSON.stringify(whole),
      `with the read of the parts away, a call that found no thought, an id that is none, an empty list or nulls alone, answers with no reason in its envelope, the read not made for it; a call that found a thought beside that id still names the state; put back, the mark is read (${noneFound})`);

    // Review pass 2: preflight's by-hand remedy for a missing read names one file, the last definer the brain can take.
    // This file alone, where the function is gone, gives the read as shipped, its source and its comment. And the
    // stale parts' file alone gives what 149 and then that file give, which is the remedy between 151 and 164.
    const sourceNow = async () => { const r = await one<{ s: string; c: string | null }>(`SELECT p.prosrc AS s, obj_description(p.oid, 'pg_proc') AS c FROM pg_proc p WHERE p.oid = $1::regprocedure`, [SIG]); return `${r.s}\n--\n${String(r.c)}`; };
    const shippedSource = await sourceNow();
    await db.exec(`DROP FUNCTION thought_validity(uuid[])`);
    await reapply(file.slice(0, 4));
    const aloneLast = await sourceNow();
    await db.exec(`DROP FUNCTION thought_validity(uuid[])`);
    await reapply(staleFile.slice(0, 4));
    const aloneStale = await sourceNow();
    await reapply(validityFile.slice(0, 4)); await reapply(staleFile.slice(0, 4));
    const chainStale = await sourceNow();
    const restoredLast = await restoreShipped("thought_validity");
    assert(aloneLast === shippedSource && aloneStale === chainStale && aloneStale !== shippedSource && (await sourceNow()) === shippedSource,
      `with the function gone, this file alone gives the read as shipped, source and comment; the stale parts' file alone gives what ${validityFile.slice(0, 3)} and then that file give; the shipped file restores the read (${aloneLast === shippedSource}/${aloneStale === chainStale}; restored ${restoredLast})`);

    // It reads only: the parts' rows are as they were written and decided, and the one pointer here is the one set.
    const marks = await one<{ pointed: number; accepted: number; rejected: number }>(`SELECT (SELECT count(*)::int FROM thoughts WHERE content LIKE '[150]%' AND supersedes IS NOT NULL) AS pointed,
        (SELECT count(*)::int FROM settled_parts WHERE status = 'accepted') AS accepted, (SELECT count(*)::int FROM settled_parts WHERE status = 'rejected') AS rejected`);
    assert(marks.pointed === 1 && marks.accepted === 28 && marks.rejected === 1, `the read writes nothing: the one pointer of the section is the one it set, and the parts stand as decided, twenty-eight accepted and one rejected (${marks.pointed}, ${marks.accepted}, ${marks.rejected})`);

    // A re-apply is a no-op: one function, the read the same.
    const was = JSON.stringify(await read(ALL));
    const again = await reapply(file.slice(0, 4));
    assert(again === file && (await functionsNamed("thought_validity")) === 1 && JSON.stringify(await read(ALL)) === was, `a re-apply is a no-op: one function, the read as it was (${again})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`RESET ROLE`);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    // Review pass 2's rows put these back themselves; here for a row that threw between its two halves. Before the
    // file is applied again (review pass 3: after it, where the file's own guard refused a schema without the read
    // and nothing below it ran). The counting row's stand-in goes the same way. Review pass 7: so does the stand-in
    // the lock's and the timeout's rows put under the read's name, should the statement that takes it away throw:
    // the read was put back only where nothing stood under its name, and that stand-in does.
    await db.exec(`DO $$ BEGIN
      IF to_regprocedure('settled_parts_on_shipped(uuid[], int)') IS NOT NULL THEN EXECUTE 'DROP FUNCTION IF EXISTS settled_parts_on(uuid[], int)'; EXECUTE 'ALTER FUNCTION settled_parts_on_shipped(uuid[], int) RENAME TO settled_parts_on'; END IF;
      IF to_regprocedure('settled_parts_on_away(uuid[], int)') IS NOT NULL THEN EXECUTE 'DROP FUNCTION IF EXISTS settled_parts_on(uuid[], int)'; EXECUTE 'ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on'; END IF;
      IF to_regprocedure('ob1_quote_place_away(text, text)') IS NOT NULL AND to_regprocedure('ob1_quote_place(text, text)') IS NULL THEN EXECUTE 'ALTER FUNCTION ob1_quote_place_away(text, text) RENAME TO ob1_quote_place'; END IF;
      IF to_regprocedure('settled_parts_on(uuid[], int)') IS NOT NULL THEN EXECUTE 'GRANT EXECUTE ON FUNCTION settled_parts_on(uuid[], int) TO PUBLIC'; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_150_closed') THEN EXECUTE 'DROP OWNED BY ob1_150_closed'; EXECUTE 'DROP ROLE ob1_150_closed'; END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_150_counted') THEN EXECUTE 'DROP OWNED BY ob1_150_counted'; EXECUTE 'DROP ROLE ob1_150_counted'; END IF;
      IF to_regclass('calls_150') IS NOT NULL THEN EXECUTE 'DROP SEQUENCE calls_150'; END IF;
    END $$`);
    await restoreShipped("thought_validity");
    // The parts and the proposal go with their thoughts (151's and 029's cascades), and their lineage rows with them.
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[150]%'`);
    await db.exec(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_150_reader') THEN EXECUTE 'DROP OWNED BY ob1_150_reader'; EXECUTE 'DROP ROLE ob1_150_reader'; END IF; END $$`);
    await db.exec(`DELETE FROM ob1_agents WHERE label = '[150] op'`);
  }
  // No part and no part's lineage row is left for a later section's re-apply of an older file to trip on.
  const left = (await db.query<{ parts: number; rows: number }>(`SELECT (SELECT count(*)::int FROM settled_parts) AS parts, (SELECT count(*)::int FROM derivations WHERE artifact_kind = 'part') AS rows`)).rows[0];
  assert(left.parts === 0 && left.rows === 0, `the section leaves no part and no part's lineage row behind (${left.parts}, ${left.rows})`);
}

console.log("\n[151] Migration 166: two helpers carry a function's grants across a change of its signature — ob1_capture_function_acl reads the grants of the form that stands, none where the new form stands or none does, and where one of that name stands in no listed form raises unless ob1_function_forms says a later migration made it (a re-apply); ob1_replay_function_acl refuses a capture naming another new form, records the form it carries grants to, and puts each EXECUTE grant back, a grant option kept; all three the migrator's alone (SMD-4742)");
{
  type Capture = { migration: number; form: string; acl: string };
  const file = files.find((f) => /^\d{3}_function_acl_helpers\.sql$/.test(f)) ?? "no NNN_function_acl_helpers.sql";
  // The file itself first, as [1] applied it: the section runs on its bodies whatever an earlier section left.
  await reapply(file.slice(0, 4));
  const val = async <T>(sql: string, params: unknown[] = []) => (await db.query<{ v: T }>(sql, params)).rows[0]?.v;
  const refused = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return `${(e as { code?: string }).code ?? "?"}: ${(e as Error).message}`; } };
  // Each call here is migration 500's unless it passes another number.
  const AT = 500;
  const captureRaw = (name: string, sigs: string[], at = AT) => val<string>(`SELECT ob1_capture_function_acl($1, $2, $3::text[]) AS v`, [at, name, sigs]);
  const capture = async (name: string, sigs: string[], at = AT) => JSON.parse((await captureRaw(name, sigs, at)) ?? "null") as Capture;
  const captureRefused = (name: string | null, sigs: string[] | null, at: number | null = AT) => refused(`SELECT ob1_capture_function_acl($1, $2, $3::text[])`, [at, name, sigs]);
  const replay = (target: string, cap: Capture | string | null) => db.query(`SELECT ob1_replay_function_acl($1::regprocedure, $2)`, [target, typeof cap === "string" || cap === null ? cap : JSON.stringify(cap)]);
  const can = (role: string, fn: string, priv = "EXECUTE") => val<boolean>(`SELECT has_function_privilege($1, $2, $3) AS v`, [role, fn, priv]);
  const acl = (fn: string) => val<string | null>(`SELECT proacl::text AS v FROM pg_proc WHERE oid = $1::regprocedure`, [fn]);
  const made = async (args: string) => val<number | null>(`SELECT migration AS v FROM ob1_function_forms WHERE function_name = $1 AND arg_types = $2`, [F, args]);
  const F = "ob1_t151_f";
  // A role whose name must be quoted, as an operator's may be.
  const ODD = `"ob1_t151 Ops-Reader"`;
  const owner = (await val<string>(`SELECT current_user AS v`)) ?? "?";
  try {
    await db.exec(`CREATE ROLE ob1_t151_a NOLOGIN; CREATE ROLE ob1_t151_b NOLOGIN; CREATE ROLE ${ODD} NOLOGIN;`);

    // The shape: the table, granted to no role, and two invoker functions held from PUBLIC, each comment naming the file.
    const shape = (await db.query<{ n: string; d: boolean; pub: boolean; c: string }>(
      `SELECT p.proname AS n, p.prosecdef AS d, has_function_privilege('public', p.oid, 'EXECUTE') AS pub, obj_description(p.oid, 'pg_proc') AS c
         FROM pg_proc p WHERE p.oid IN ('ob1_capture_function_acl(integer, text, text[])'::regprocedure, 'ob1_replay_function_acl(regprocedure, text)'::regprocedure) ORDER BY 1`)).rows;
    const table = (await db.query<{ acl: string | null; c: string; cols: string }>(
      `SELECT c.relacl::text AS acl, obj_description(c.oid, 'pg_class') AS c,
              (SELECT string_agg(a.attname, ',' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
         FROM pg_class c WHERE c.oid = 'ob1_function_forms'::regclass`)).rows[0];
    const zero = await refused(`INSERT INTO ob1_function_forms (function_name, arg_types, migration) VALUES ('ob1_t151_zero', '', 0)`);
    assert(shape.length === 2 && shape.every((r) => !r.d && !r.pub && /Migration 166 \(SMD-4742\)/.test(r.c))
           && (table?.acl ?? "{}").replace(/^\{|\}$/g, "").split(",").filter(Boolean).every((e) => e.startsWith(`${owner}=`)) && /Migration 166 \(SMD-4742\)/.test(table?.c ?? "") && table.cols === "function_name,arg_types,migration,recorded_at" && /^23514: /.test(zero),
      `both helpers stand, SECURITY INVOKER, EXECUTE not PUBLIC's, and ob1_function_forms with its four columns, granted to no role and refusing a migration of 0; each comment names 166 (${JSON.stringify(shape.map((r) => [r.n, r.d, r.pub]))}; ${table?.acl}; ${table?.cols}; ${zero})`);

    // An old form held from PUBLIC, granted to one role with the grant option, to another without, and to one whose
    // name needs quoting; the signature changes through the helpers, as a migration changes one.
    await db.exec(`CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_a WITH GRANT OPTION;
      GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_b, ${ODD};`);
    const held = await capture(F, ["int, text", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    const fresh = await can("public", `${F}(int, text)`);
    await replay(`${F}(int, text)`, held);
    const after = [await can("ob1_t151_a", `${F}(int, text)`, "EXECUTE WITH GRANT OPTION"), await can("ob1_t151_b", `${F}(int, text)`),
      await can("ob1_t151_b", `${F}(int, text)`, "EXECUTE WITH GRANT OPTION"), await can("ob1_t151 Ops-Reader", `${F}(int, text)`), await can("public", `${F}(int, text)`)];
    const roundAcl = (await acl(`${F}(int, text)`)) ?? "";
    assert(held.migration === AT && held.form === `${F}(int, text)` && /ob1_t151_a=X\*/.test(held.acl) && /ob1_t151_b=X\//.test(held.acl) && fresh === true
           && JSON.stringify(after) === "[true,true,false,true,false]" && roundAcl.includes(`${owner}=X/`) && (await made("pg_catalog.int4, pg_catalog.text")) === AT,
      `the capture names its migration, the new form and the old form's grants; the replay puts them on the new form — the first role's grant option kept, the second's grant without one, the quoted role's, the owner's own, and PUBLIC's EXECUTE that a new form starts with taken back — and records the form under 500, its argument types by schema and internal name (${JSON.stringify(held)}; then ${roundAcl}; ${JSON.stringify(after)})`);

    // The new form stands, as on a re-apply: nothing to carry, and nothing replayed over what it holds.
    const again = await capture(F, ["int, text", "int"]);
    await replay(`${F}(int, text)`, again);
    assert(again.acl === "" && JSON.stringify([await can("ob1_t151_a", `${F}(int, text)`, "EXECUTE WITH GRANT OPTION"), await can("public", `${F}(int, text)`)]) === "[true,false]",
      `where the new form stands the capture carries nothing, and its replay leaves the form's grants as they are (${JSON.stringify(again)}; ${await acl(`${F}(int, text)`)})`);

    // A replay onto a form that already holds grants the owner made, ones the capture lacks, takes them back: the result
    // is what was captured, not the two together.
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_b;`);
    const onlyB = await capture(F, ["int, text", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int, text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int, text) TO ob1_t151_a, ${ODD};`);
    await replay(`${F}(int, text)`, onlyB);
    const swapped = [await can("ob1_t151_a", `${F}(int, text)`), await can("ob1_t151 Ops-Reader", `${F}(int, text)`), await can("ob1_t151_b", `${F}(int, text)`)];
    assert(JSON.stringify(swapped) === "[false,false,true]",
      `a replay onto a form holding grants the owner made to other roles, the quoted one's among them, leaves only what was captured (${onlyB.acl}; then ${await acl(`${F}(int, text)`)}; ${JSON.stringify(swapped)})`);

    // Two earlier forms stand: the newer, listed first, is the one read.
    await db.exec(`DROP FUNCTION ${F}(int, text);
      CREATE FUNCTION ${F}(a int, b int) RETURNS int LANGUAGE sql AS 'SELECT a'; REVOKE ALL ON FUNCTION ${F}(int, int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int, int) TO ob1_t151_b;
      CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a'; REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_a;`);
    const newest = await capture(F, ["int, text", "int, int", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int, int); DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    // One earlier form stands, listed third: read all the same.
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_a;`);
    const third = await capture(F, ["int, text", "int, int", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    assert(/ob1_t151_b=X\//.test(newest.acl) && !/ob1_t151_a=/.test(newest.acl) && /ob1_t151_a=X\//.test(third.acl),
      `with two earlier forms standing, the capture reads the newer one's grants, the first listed after the new form; one standing, listed third, is read too (${newest.acl}; ${third.acl})`);

    // A list copied from an earlier file, its own new form not put first: the capture finds the listed "new" form
    // standing and carries nothing, the migration drops that form, and the replay onto the real new form is refused
    // rather than leaving it PUBLIC's.
    await replay(`${F}(int, text)`, await capture(F, ["int, text", "int"]));
    await db.exec(`REVOKE ALL ON FUNCTION ${F}(int, text) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int, text) TO ob1_t151_a;`);
    const copied = await capture(F, ["int, text", "int"], 600);
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int, b text, c bool) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    const copiedReplay = await refused(`SELECT ob1_replay_function_acl($1::regprocedure, $2)`, [`${F}(int, text, bool)`, JSON.stringify(copied)]);
    assert(copied.acl === "" && /^22023: .*the capture named ob1_t151_f\(int, text\) as the new form, not ob1_t151_f\(integer,text,boolean\)/.test(copiedReplay),
      `a capture whose list names another new form than the replay's target is refused at the replay (${JSON.stringify(copied)}; ${copiedReplay})`);

    // A list that misses the form that stands: a mistyped earlier signature, or one left out. Before 166 the ladder
    // carried nothing here and the grants were lost with no error. The capture raises whether the form that stands was
    // made through the helpers by an earlier migration or by the caller's own, or before the helpers (no row).
    await db.exec(`DROP FUNCTION ${F}(int, text, bool); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    await replay(`${F}(int, text)`, await capture(F, ["int, text", "int"], 500));
    const mistyped = await captureRefused(F, ["int, text, bool", "int, int"], 600);
    const missing = await captureRefused(F, ["int, text, bool"], 600);
    const ownMade = await captureRefused(F, ["int, text, bool", "int, int"], 500);
    // Now its row is gone, and a later migration's row names a form of that name that no longer stands.
    await db.exec(`DELETE FROM ob1_function_forms WHERE function_name = '${F}';
      INSERT INTO ob1_function_forms (function_name, arg_types, migration) VALUES ('${F}', 'pg_catalog.bool', 900);`);
    const unrecorded = await captureRefused(F, ["int, text, bool", "int, int"], 600);
    assert(/^22023: .*no signature listed for ob1_t151_f matches a form that stands \(ob1_t151_f\(integer,text\)\)/.test(mistyped) && [missing, ownMade, unrecorded].every((m) => /^22023: .*no signature listed/.test(m)),
      `a function of that name standing in no listed form is refused (22023), naming the form that stands — made by an earlier migration through the helpers, by the caller's own, or with no row of ob1_function_forms while a later migration's row names a form that no longer stands (${mistyped}; ${missing}; ${ownMade}; ${unrecorded})`);

    // The chain review pass 1 found. 500 moves f(int) to f(int, text), and 600 moves it on to f(int, text, bool), each
    // through the helpers. Then both are applied again on their own, in order, as an operator following preflight's
    // remedies or a suite's per-file re-apply runs them. (A full --reapply first re-runs the file that made f(int), so
    // 500's capture finds that form listed.) 500's capture finds 600's form, which ob1_function_forms says 600 made, and
    // carries nothing. One form stands after, its grants kept.
    const step = async (at: number, from: string[], to: string) => {
      const c = await captureRaw(F, from, at);
      for (const old of from.slice(1)) await db.exec(`DROP FUNCTION IF EXISTS ${F}(${old})`);
      // Each form is held from PUBLIC, as a core form is. An earlier form re-made beside the new one then holds other
      // grants, so a capture that read it, instead of finding the new form standing, would replay them over the operator's.
      await db.exec(`CREATE OR REPLACE FUNCTION ${F}(${to}) RETURNS int LANGUAGE sql AS 'SELECT 1'; REVOKE ALL ON FUNCTION ${F}(${to}) FROM PUBLIC`);
      await replay(`${F}(${from[0]})`, c ?? null);
    };
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      REVOKE ALL ON FUNCTION ${F}(int) FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_a WITH GRANT OPTION;`);
    await step(500, ["int, text", "int"], "a int, b text");
    await step(600, ["int, text, bool", "int, text", "int"], "a int, b text, c bool");
    const later = await capture(F, ["int, text", "int"], 500);
    let chained = "";
    try {
      await step(500, ["int, text", "int"], "a int, b text");
      await step(600, ["int, text, bool", "int, text", "int"], "a int, b text, c bool");
    } catch (e) {
      chained = (e as Error).message;
    }
    const forms = (await db.query<{ s: string }>(`SELECT p.oid::regprocedure::text AS s FROM pg_proc p WHERE p.proname = $1 ORDER BY 1`, [F])).rows.map((r) => r.s);
    assert(later.acl === "" && chained === "" && JSON.stringify(forms) === JSON.stringify(["ob1_t151_f(integer,text,boolean)"]) && (await made("pg_catalog.int4, pg_catalog.text, pg_catalog.bool")) === 600
           && (await can("ob1_t151_a", `${F}(int, text, bool)`, "EXECUTE WITH GRANT OPTION")) === true && (await can("public", `${F}(int, text, bool)`)) === false,
      `two changes of a signature through the helpers, applied again on their own in order: the first file's capture finds the form the second made and carries nothing rather than raising; one form stands after, recorded under 600, its grants kept (${JSON.stringify(later)}; ${chained || "ran"}; ${forms.join(", ")}; ${await acl(`${F}(int, text, bool)`)})`);

    // A third file, 700, goes back to f(int, text), which 500 made first. The form is now recorded under 700, the
    // migration that made the one standing, and it carries the grants 600's form held.
    await step(700, ["int, text", "int, text, bool"], "a int, b text");
    assert((await made("pg_catalog.int4, pg_catalog.text")) === 700 && (await can("ob1_t151_a", `${F}(int, text)`, "EXECUTE WITH GRANT OPTION")) === true,
      `a form made again by a later migration is recorded under it (${await made("pg_catalog.int4, pg_catalog.text")}; ${await acl(`${F}(int, text)`)})`);
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int, b text, c bool) RETURNS int LANGUAGE sql AS 'SELECT a';`);

    // The recorded argument types do not move with the search path: a form whose type lives in another schema,
    // recorded with that schema on the path, is found by a capture run with it off.
    const G = "ob1_t151_g";
    const path = (await val<string>(`SELECT current_setting('search_path') AS v`)) ?? "public";
    await db.exec(`CREATE SCHEMA ob1_t151_t; CREATE DOMAIN ob1_t151_t.d148 AS int;
      SET search_path TO ob1_t151_t, ${path};
      CREATE FUNCTION public.${G}(a d148) RETURNS int LANGUAGE sql AS 'SELECT 1';`);
    await db.query(`SELECT ob1_replay_function_acl($1::regprocedure, ob1_capture_function_acl(500, $2, ARRAY['d148']))`, [`${G}(d148)`, G]);
    await db.exec(`SET search_path TO ${path}`);
    const offPathType = (JSON.parse((await captureRaw(G, ["int, text"], 400)) ?? "null") as Capture | null)?.acl;
    const gRow = await val<string>(`SELECT arg_types AS v FROM ob1_function_forms WHERE function_name = $1`, [G]);
    await db.exec(`DROP FUNCTION public.${G}(ob1_t151_t.d148); DROP DOMAIN ob1_t151_t.d148; DROP SCHEMA ob1_t151_t; DELETE FROM ob1_function_forms WHERE function_name = '${G}';`);
    assert(gRow === "ob1_t151_t.d148" && offPathType === "",
      `a form's argument types are recorded by schema and name, so a capture with that schema off the search path still finds the later migration's row (${gRow}; ${JSON.stringify(offPathType)})`);

    // No function of that name (a file applied again after a later one dropped it): nothing to carry. One of that name
    // in a schema off the path is not this brain's. The capture refuses an empty or NULL list, no number, a NULL name,
    // or one that is not a plain identifier. The replay refuses a NULL target, and a capture missing, not JSON or not
    // the capture's shape.
    const none = await capture("ob1_t151_none", ["int", "text"]);
    await db.exec(`CREATE SCHEMA ob1_t151_s; CREATE FUNCTION ob1_t151_s.ob1_t151_none(a int) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    const offPath = await capture("ob1_t151_none", ["int, text", "int, int"]);
    const capRefusals = [await captureRefused(F, []), await captureRefused(F, null), await captureRefused(F, ["int"], null), await captureRefused(null, ["int"])];
    const names: string[] = [];
    for (const n of [`public.${F}`, `"${F}"`, F.toUpperCase()]) names.push(await captureRefused(n, ["int, text, bool"]));
    const target = `${F}(int, text, bool)`;
    const noTarget = await refused(`SELECT ob1_replay_function_acl(NULL, '{}')`);
    const repRefusals = [];
    for (const c of [null, "", "not json", JSON.stringify({ migration: 600, form: target }), JSON.stringify({ form: target, acl: "" }), JSON.stringify([1])]) repRefusals.push(await refused(`SELECT ob1_replay_function_acl($1::regprocedure, $2)`, [target, c]));
    assert(none.acl === "" && offPath.acl === "" && capRefusals.every((m) => /^22023: .*needs the calling migration's number, a function name and its signatures/.test(m))
           && names.every((m) => /^22023: .*is not a plain lower-case function name/.test(m)) && /^22023: .*needs the function/.test(noTarget)
           && /^22023: .*nothing was captured/.test(repRefusals[0]) && /^22023: .*nothing was captured/.test(repRefusals[1]) && repRefusals.slice(2).every((m) => /^22023: .*is not what ob1_capture_function_acl returns/.test(m)),
      `no function of that name carries nothing, nor one in a schema off the path; the capture refuses an empty or NULL list, no number, a NULL name, and a qualified, quoted or upper-case one; the replay a NULL target and a capture missing, not JSON, short of a field or not an object (${none.acl}; ${offPath.acl}; ${capRefusals.join(" | ")}; ${names.join(" | ")}; ${noTarget}; ${repRefusals.join(" | ")})`);

    // The default grants (proacl NULL) carry nothing, and the new form keeps PUBLIC's EXECUTE; PUBLIC's grant written
    // out beside a role's (proacl not NULL) is replayed to PUBLIC.
    await db.exec(`DROP FUNCTION ${F}(int, text, bool); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    const dflt = await capture(F, ["int, text", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    await replay(`${F}(int, text)`, dflt);
    const dfltPublic = await can("public", `${F}(int, text)`);
    await db.exec(`DROP FUNCTION ${F}(int, text); CREATE FUNCTION ${F}(a int) RETURNS int LANGUAGE sql AS 'SELECT a';
      GRANT EXECUTE ON FUNCTION ${F}(int) TO ob1_t151_b;`);
    const withPublic = await capture(F, ["int, text", "int"]);
    await db.exec(`DROP FUNCTION ${F}(int); CREATE FUNCTION ${F}(a int, b text) RETURNS int LANGUAGE sql AS 'SELECT a';`);
    await replay(`${F}(int, text)`, withPublic);
    // The first role reaches it through PUBLIC, so its absence is read from the grants themselves.
    const replayed = await acl(`${F}(int, text)`);
    const kept = [await can("public", `${F}(int, text)`), await can("ob1_t151_b", `${F}(int, text)`), /ob1_t151_a=/.test(replayed ?? "")];
    assert(dflt.acl === "" && dfltPublic === true && /(^|[{,])=X\//.test(withPublic.acl) && JSON.stringify(kept) === "[true,true,false]",
      `the default grants carry nothing and leave the new form PUBLIC's; PUBLIC's grant written out is replayed to PUBLIC beside the role's, and nothing else (${dflt.acl}; ${withPublic.acl}; then ${replayed}; ${JSON.stringify(kept)})`);

    // A re-apply keeps the table's rows, replaces both functions and holds them from PUBLIC again.
    const rows = await val<number>(`SELECT count(*)::int AS v FROM ob1_function_forms WHERE function_name = '${F}'`);
    await db.exec(`GRANT EXECUTE ON FUNCTION ob1_replay_function_acl(regprocedure, text) TO PUBLIC`);
    await reapply(file.slice(0, 4));
    assert((await can("public", "ob1_replay_function_acl(regprocedure, text)")) === false && (await can("public", "ob1_capture_function_acl(integer, text, text[])")) === false
           && (rows ?? 0) > 0 && (await val<number>(`SELECT count(*)::int AS v FROM ob1_function_forms WHERE function_name = '${F}'`)) === rows,
      `a re-apply keeps ob1_function_forms' rows and holds both functions from PUBLIC again (${rows} rows)`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await db.exec(`DROP FUNCTION IF EXISTS ${F}(int); DROP FUNCTION IF EXISTS ${F}(int, int); DROP FUNCTION IF EXISTS ${F}(int, text); DROP FUNCTION IF EXISTS ${F}(int, text, bool);`).catch(() => {});
    await db.exec(`DROP FUNCTION IF EXISTS ob1_t151_s.ob1_t151_none(int); DROP SCHEMA IF EXISTS ob1_t151_s;`).catch(() => {});
    await db.exec(`DROP FUNCTION IF EXISTS public.ob1_t151_g(ob1_t151_t.d148); DROP DOMAIN IF EXISTS ob1_t151_t.d148; DROP SCHEMA IF EXISTS ob1_t151_t;`).catch(() => {});
    await db.exec(`DELETE FROM ob1_function_forms WHERE function_name = 'ob1_t151_g'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_function_forms WHERE function_name = '${F}'`).catch(() => {});
    await db.exec(`DROP ROLE IF EXISTS ob1_t151_a; DROP ROLE IF EXISTS ob1_t151_b; DROP ROLE IF EXISTS ${ODD};`).catch(() => {});
  }
}

console.log("\n[152] Migration 167: a work claim records where its holder works — work_claims.worktree, branch and session, nullable text, commented; ob1_work_claim_place reading the three from one object, cleaning each and holding it to its own bound on its own, naming one past it or with nothing left, refusing anything but an object, a key outside the three (by its length, never echoed) and a value that is no string; fill_work_claim_place setting each field the place records over the holder's own unreleased claim (the latest wins), one left out, null or not recorded kept, one not recorded named, writing nothing when nothing would change, moving neither lease nor count, refusing another key's claim (showing nothing of it), a wrong token, a released claim and an unknown one; ob1_work_claim_json carrying the three; claim_work and renew_work_claim left as 152 made them, one form each; the listing as the server reads it carrying them; a re-apply keeping every value, and a re-apply of 152 put right by the restore (SMD-5193)");
{
  type Claim = { id: string; renewals: number | null; expires_at: string; worktree: string | null; branch: string | null; session: string | null };
  type Answer = { outcome: string; code: string | null; claim: Claim | null; token: string | null; unrecorded?: Record<string, string>; place?: Record<string, string | null> };
  const file = files.find((f) => /^\d{3}_claim_place\.sql$/.test(f)) ?? "no NNN_claim_place.sql";
  await restoreShipped("ob1_work_claim_json");
  await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[152] a', 'agent'), ('[152] b', 'agent')`);
  const A = JSON.stringify({ name: "[152] a" }), B = JSON.stringify({ name: "[152] b" });
  const ans = async (sql: string, params: unknown[]): Promise<Answer> => {
    try { return (await db.query<{ r: Answer }>(sql, params)).rows[0].r; }
    catch (e) { return { outcome: `raised: ${(e as Error).message.split("\n")[0]}`, code: null, claim: null, token: null }; }
  };
  const claim = (issue: string, actor: string, token: string | null = null) => ans(`SELECT claim_work($1, NULL, NULL, 14400, $2, $3::jsonb) AS r`, [issue, token, actor]);
  const renew = (id: string, token: string, actor: string) => ans(`SELECT renew_work_claim($1::uuid, $2, 14400, $3::jsonb) AS r`, [id, token, actor]);
  const release = (id: string, token: string, actor: string) => ans(`SELECT release_work_claim($1::uuid, $2, 'done', false, $3::jsonb) AS r`, [id, token, actor]);
  const fill = (id: string, token: string | null, place: unknown, actor: string) =>
    ans(`SELECT fill_work_claim_place($1::uuid, $2, $3::jsonb, $4::jsonb) AS r`, [id, token, place === undefined ? null : JSON.stringify(place), actor]);
  const xminOf = async (id: string) => (await db.query<{ x: string }>(`SELECT xmin::text AS x FROM work_claims WHERE id = $1::uuid`, [id])).rows[0]?.x;
  const placeOf = async (id: string) => (await db.query<{ p: string }>(`SELECT concat_ws('|', coalesce(worktree, '-'), coalesce(branch, '-'), coalesce(session, '-')) AS p FROM work_claims WHERE id = $1::uuid`, [id])).rows[0]?.p;
  const placeRead = async (place: unknown) => {
    try { return JSON.stringify((await db.query(`SELECT * FROM ob1_work_claim_place($1::jsonb, 'the test')`, [JSON.stringify(place)])).rows[0]); }
    catch (e) { return `raised ${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message.split("\n")[0]}`; }
  };
  try {
    // The shape: three nullable text columns, each commented.
    const cols = (await db.query<{ c: string; t: string; n: string; d: string | null }>(
      `SELECT column_name AS c, data_type AS t, is_nullable AS n,
              col_description('work_claims'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'work_claims'::regclass AND attname = column_name)) AS d
         FROM information_schema.columns WHERE table_name = 'work_claims' AND column_name IN ('worktree', 'branch', 'session') ORDER BY column_name`)).rows;
    assert(cols.length === 3 && cols.every((c) => c.t === "text" && c.n === "YES" && /Migration 167 \/ SMD-5193/.test(c.d ?? "")),
      `work_claims.worktree, branch and session are nullable text, each commented (${JSON.stringify(cols.map((c) => [c.c, c.t, c.n]))})`);

    // The reader: cleaned, null where absent or JSON null; each string given held to its own bound on its own, one past it
    // or with nothing left once cleaned named in unrecorded and the others kept (review pass 3: one past its bound raised,
    // and the fill lost all three); refusals by shape, a stray key by its length alone.
    const read = [
      await placeRead({ worktree: "  calm\tfox ", branch: "smd-1/x", session: "" }),
      await placeRead({}),
      await placeRead({ branch: null }),
      await placeRead({ worktree: "w".repeat(200), branch: "b".repeat(256), session: "s".repeat(101) }),
      await placeRead({ worktree: "calm-fox", branch: "\u200b\u2060", session: "s".repeat(100) }),
      await placeRead({ worktree: "w".repeat(201), branch: "b".repeat(255), session: "   " + "s".repeat(100) + "\n" }),
    ];
    const bad = [
      await placeRead(["calm-fox"]),
      await placeRead({ worktree: "calm-fox", secret_key: "x" }),
      await placeRead({ branch: 5 }),
    ];
    assert(read[0] === JSON.stringify({ worktree: "calm fox", branch: "smd-1/x", session: null, unrecorded: { session: "empty" } })
        && read[1] === JSON.stringify({ worktree: null, branch: null, session: null, unrecorded: {} }) && read[2] === read[1]
        && read[3] === JSON.stringify({ worktree: "w".repeat(200), branch: null, session: null, unrecorded: { branch: "past_bound", session: "past_bound" } })
        && read[4] === JSON.stringify({ worktree: "calm-fox", branch: null, session: "s".repeat(100), unrecorded: { branch: "empty" } })
        && read[5] === JSON.stringify({ worktree: null, branch: "b".repeat(255), session: "s".repeat(100), unrecorded: { worktree: "past_bound" } }),
      `ob1_work_claim_place cleans each field as a label is, null where absent or JSON null, and holds each string to its own bound on its own: one past it or with nothing left once cleaned named, the others kept, a value at its bound kept, the bound held after cleaning (${read.map((r) => r.slice(0, 120)).join(" ; ")})`);
    assert(bad.every((b) => b.startsWith("raised 22023")) && /this is array/.test(bad[0]) && /another key \(10 characters\)/.test(bad[1]) && !/secret_key/.test(bad[1])
        && /branch is a string or null; this one is number/.test(bad[2]),
      `ob1_work_claim_place refuses (22023) an array, a stray key by its length alone, and a number (${bad.map((b) => b.slice(0, 90)).join(" ; ")})`);

    // JSON null reads as three NULLs, as its comment says (review pass 5: no row read it). And the fill, like 115's
    // calls, refuses outside READ COMMITTED, its read of the claim otherwise predating its lock.
    const jsonNull = await placeRead(null);
    let isolation = "";
    await db.exec("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try { await db.query(`SELECT fill_work_claim_place('00000000-0000-0000-0000-000000008759'::uuid, 'wc_' || repeat('a', 64), '{}'::jsonb, $1::jsonb)`, [A]); }
    catch (e) { isolation = `${String((e as { code?: string }).code ?? "?")} ${(e as Error).message.split("\n")[0]}`; }
    finally { await db.exec("ROLLBACK"); }
    assert(jsonNull === read[1] && /^0A000 fill_work_claim_place must run under READ COMMITTED; this transaction is REPEATABLE READ/.test(isolation),
      `JSON null reads as three NULLs, and the fill refuses (0A000) under REPEATABLE READ (${jsonNull} | ${isolation.slice(0, 100)})`);

    // The claim functions: 152's, one form each.
    const forms = [await functionsNamed("claim_work"), await functionsNamed("renew_work_claim"), await functionsNamed("fill_work_claim_place")];
    assert(forms.join() === "1,1,1" && (await db.query<{ ok: boolean }>(`SELECT to_regprocedure('claim_work(text,text,text,integer,text,jsonb)') IS NOT NULL AND to_regprocedure('renew_work_claim(uuid,text,integer,jsonb)') IS NOT NULL AS ok`)).rows[0].ok === true,
      `claim_work and renew_work_claim keep 152's signatures, one form each, beside one fill (${forms.join()})`);

    // A new claim answers the three as null; the fill records them, moving neither the lease nor the count.
    const c1 = await claim("SMD-8751", A);
    const f1 = await fill(c1.claim!.id, c1.token, { worktree: "calm-fox", branch: "smd-8751-x" }, A);
    assert(c1.outcome === "claimed" && c1.claim!.worktree === null && c1.claim!.branch === null && c1.claim!.session === null
        && f1.outcome === "filled" && f1.code === null && f1.claim!.worktree === "calm-fox" && f1.claim!.branch === "smd-8751-x" && f1.claim!.session === null
        && f1.claim!.expires_at === c1.claim!.expires_at && f1.claim!.renewals === 0,
      `a new claim answers its place null, and the holder's fill records what is given, the lease and count unmoved (${c1.claim?.worktree}; ${f1.outcome} ${f1.claim?.worktree}/${f1.claim?.branch}/${f1.claim?.session}, ${f1.claim?.renewals})`);

    // The latest wins (review pass 3): each field recorded replaces the claim's own; one left out, null or not recorded
    // keeps it; the lease and count unmoved. A renewal answers the place.
    const f2 = await fill(c1.claim!.id, c1.token, { worktree: "other-tree", session: "sess-1" }, A);
    const r1 = await renew(c1.claim!.id, c1.token!, A);
    const renewedAs = r1.claim!;
    const f3 = await fill(c1.claim!.id, c1.token, { worktree: "calm-fox", branch: null, session: "s".repeat(101) }, A);
    assert(f2.outcome === "filled" && JSON.stringify(f2.unrecorded) === "{}" && r1.claim!.worktree === "other-tree" && r1.claim!.branch === "smd-8751-x" && r1.claim!.session === "sess-1"
        && f3.outcome === "filled" && JSON.stringify(f3.unrecorded) === JSON.stringify({ session: "past_bound" }) && (await placeOf(c1.claim!.id)) === "calm-fox|smd-8751-x|sess-1"
        && f3.claim!.expires_at === renewedAs.expires_at && f3.claim!.renewals === renewedAs.renewals,
      `each field recorded replaces the claim's own, one left out, null or past its bound keeps it, one past its bound named, the lease and count unmoved (${JSON.stringify([r1.claim?.worktree, f3.unrecorded])}; ${await placeOf(c1.claim!.id)})`);
    // Nothing is written when nothing would change (review pass 3): the same place again leaves the row's version.
    const xBefore = await xminOf(c1.claim!.id);
    const same = await fill(c1.claim!.id, c1.token, { worktree: "calm-fox", branch: "smd-8751-x" }, A);
    const xSame = await xminOf(c1.claim!.id);
    const changed = await fill(c1.claim!.id, c1.token, { branch: "smd-8751-y" }, A);
    const xChanged = await xminOf(c1.claim!.id);
    await fill(c1.claim!.id, c1.token, { branch: "smd-8751-x" }, A);
    // A session alone (a resumed session in the same worktree, review pass 4), and a worktree alone, each write.
    const xBeforeSession = await xminOf(c1.claim!.id);
    const sessionOnly = await fill(c1.claim!.id, c1.token, { session: "sess-2" }, A);
    const xSession = await xminOf(c1.claim!.id);
    const worktreeOnly = await fill(c1.claim!.id, c1.token, { worktree: "calm-fox-2" }, A);
    const xWorktree = await xminOf(c1.claim!.id);
    const placeAfter = await placeOf(c1.claim!.id);
    await fill(c1.claim!.id, c1.token, { worktree: "calm-fox", session: "sess-1" }, A);
    assert(same.outcome === "filled" && xSame === xBefore && changed.outcome === "filled" && xChanged !== xSame
        && sessionOnly.outcome === "filled" && xSession !== xBeforeSession && worktreeOnly.outcome === "filled" && xWorktree !== xSession
        && placeAfter === "calm-fox-2|smd-8751-x|sess-2"
        && JSON.stringify(worktreeOnly.place) === JSON.stringify({ branch: "smd-8751-x", session: "sess-2", worktree: "calm-fox-2" }),
      `the same place again writes nothing, and a change of any one field writes, the session alone included; the fill answers the place as the row holds it (${xBefore} -> ${xSame} -> ${xChanged}; ${xBeforeSession} -> ${xSession} -> ${xWorktree}; ${placeAfter}; ${JSON.stringify(worktreeOnly.place)})`);

    // Refusals write nothing and show nothing of another's claim.
    const c2 = await claim("SMD-8752", A);
    const notYours = await fill(c2.claim!.id, c2.token, { worktree: "b-tree" }, B);
    const wrongToken = await fill(c2.claim!.id, c1.token, { worktree: "b-tree" }, A);
    const unknown = await fill("00000000-0000-0000-0000-000000008753", c2.token, { worktree: "b-tree" }, A);
    const noToken = await fill(c2.claim!.id, null, { worktree: "b-tree" }, A);
    const stray = await fill(c2.claim!.id, c2.token, { worktree: "b-tree", path: "/x" }, A);
    assert(notYours.code === "CLAIM_NOT_YOURS" && notYours.claim === null && wrongToken.code === "CLAIM_NOT_YOURS" && unknown.code === "CLAIM_NOT_FOUND"
        && /^raised: fill_work_claim_place needs the claim's token/.test(noToken.outcome) && /^raised: fill_work_claim_place: a place takes/.test(stray.outcome)
        && (await placeOf(c2.claim!.id)) === "-|-|-",
      `a fill is refused for another key (showing no claim), a wrong token, an unknown claim, no token and a stray key, and writes nothing (${notYours.code}, ${wrongToken.code}, ${unknown.code}, ${noToken.outcome.slice(0, 60)}, ${stray.outcome.slice(0, 60)}; ${await placeOf(c2.claim!.id)})`);

    // A released claim: refused, its answer and the release's both carrying the place.
    await fill(c2.claim!.id, c2.token, { branch: "smd-8752" }, A);
    const done = await release(c2.claim!.id, c2.token!, A);
    const late = await fill(c2.claim!.id, c2.token, { worktree: "late" }, A);
    assert(done.outcome === "released" && done.claim!.branch === "smd-8752" && late.code === "CLAIM_RELEASED" && late.claim!.branch === "smd-8752" && (await placeOf(c2.claim!.id)) === "-|smd-8752|-",
      `a released claim's fill is refused CLAIM_RELEASED and writes nothing; the release's answer carries the place (${done.claim?.branch}, ${late.code}, ${await placeOf(c2.claim!.id)})`);

    // The listing as the server reads it (store-sql.ts's expressions): 143's columns kept, the place read by the claim's id.
    // store-sql.ts's listClaims, its join as written there (review pass 4: per-column subqueries here tested no server query).
    const listed = (await db.query<{ issue: string; worktree: string | null; branch: string | null; session: string | null }>(
      `SELECT l.issue, wj.j ->> 'worktree' AS worktree, wj.j ->> 'branch' AS branch, wj.j ->> 'session' AS session
         FROM list_work_claims(ARRAY['SMD-8751', 'SMD-8752'], NULL, true, 10) WITH ORDINALITY AS l
         LEFT JOIN LATERAL (SELECT to_jsonb(w) AS j FROM work_claims w WHERE w.id = l.id) wj ON true
        ORDER BY l.ordinality`)).rows;
    const outCols = (await db.query<{ out: string }>(`SELECT pg_get_function_result('list_work_claims(text[],text,boolean,integer,text,text,timestamptz,uuid)'::regprocedure) AS out`)).rows[0].out;
    assert(JSON.stringify(listed.map((r) => [r.issue, r.worktree, r.branch, r.session])) === JSON.stringify([["SMD-8751", "calm-fox", "smd-8751-x", "sess-1"], ["SMD-8752", null, "smd-8752", null]])
        && !/worktree|branch|session/.test(outCols),
      `the listing, read as the server reads it, carries each claim's place, and list_work_claims keeps 143's columns (${JSON.stringify(listed)})`);

    // A re-apply keeps every value. 152 applied again puts its ob1_work_claim_json back, without the place; the restore
    // (CARRIES: 167 carries 152) makes 167's again.
    const places = async () => (await db.query<{ id: string; p: string }>(`SELECT id::text AS id, concat_ws('|', worktree, branch, session) AS p FROM work_claims WHERE issue LIKE 'SMD-875%' ORDER BY id`)).rows;
    const before = JSON.stringify(await places());
    const again = await reapply(file.slice(0, 4));
    const after = JSON.stringify(await places());
    await reapply("152_");
    const under152 = await renew(c1.claim!.id, c1.token!, A);
    const fill152 = await fill(c1.claim!.id, c1.token, { session: "sess-152" }, A);
    await fill(c1.claim!.id, c1.token, { session: "sess-1" }, A);
    const restored = await restoreShipped("ob1_work_claim_json");
    const under167 = await renew(c1.claim!.id, c1.token!, A);
    assert(again === file && after === before && under152.claim !== null && !("worktree" in under152.claim) && under167.claim!.worktree === "calm-fox"
        && fill152.outcome === "filled" && !("worktree" in (fill152.claim ?? {})) && fill152.place?.session === "sess-152" && fill152.place?.worktree === "calm-fox"
        && (await functionsNamed("claim_work")) === 1 && (await functionsNamed("renew_work_claim")) === 1,
      `a re-apply keeps every place; 152 re-applied answers without it, and the restore puts back 167's answer, which carries it (${after === before}; ${under152.claim ? "worktree" in under152.claim : "no claim"} -> ${restored}: ${under167.claim?.worktree})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`DELETE FROM work_claims WHERE issue LIKE 'SMD-875%'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label LIKE '[152]%'`).catch(() => {});
  }
}

console.log("\n[153] Migration 169: the parent's side of child_of (SMD-5218) — thought_facets_validate admits a parent_of link and names it when it refuses another word; record_source_links keeps it, where it dropped it; consolidation_tickets_linked joins a parent and the child its row names, either way round, and not once the link closes; each comment names 169; 079 or 134 re-applied by hand puts back a body with no parent_of, and the restore brings the link back");
{
  const file = files.find((f) => /^\d{3}_parent_of_link\.sql$/.test(f)) ?? "no NNN_parent_of_link.sql";
  type R = { ok: boolean; added: number; closed: number; kept: number; dropped: number };
  const thought = async (content: string, metadata: Record<string, unknown>) =>
    (await db.query<{ r: { id: string } }>(`SELECT upsert_thought($1, $2::jsonb) AS r`, [content, JSON.stringify({ metadata })])).rows[0].r.id;
  const record = async (id: string, links: { relation: string; target: string }[]) =>
    (await db.query<{ r: R }>(`SELECT record_source_links($1::uuid, 'linear', $2::jsonb) AS r`, [id, JSON.stringify(links)])).rows[0].r;
  const raw = async (id: string, relation: string) => {
    try {
      await db.query(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'link', jsonb_build_object('system', 'jira', 'relation', $2::text, 'target', 'JIRA-1'))`, [id, relation]);
      await db.query(`DELETE FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'link' AND payload->>'system' = 'jira'`, [id]);
      return "admitted";
    } catch (e) { return `refused: ${(e as Error).message.split("\n")[0]}`; }
  };
  const linked = async (a: string, b: string) =>
    (await db.query<{ l: boolean }>(`SELECT consolidation_tickets_linked($1::jsonb, $2::jsonb) AS l`, [JSON.stringify({ ticket: a }), JSON.stringify({ ticket: b })])).rows[0].l;
  const comment = async (sig: string) => (await db.query<{ c: string | null }>(`SELECT obj_description($1::regprocedure, 'pg_proc') AS c`, [sig])).rows[0].c ?? "";
  try {
    await restoreShipped("record_source_links", "thought_facets_validate", "consolidation_tickets_linked");
    // The parent's row, as board-sync writes one (SMD-5218 PR 2): its children as parent_of, its own parent as child_of.
    const parent = await thought("[153] SMD-8761 the parent", { source: "linear", issue: "SMD-8761" });
    const first = await record(parent, [{ relation: "parent_of", target: "SMD-8762" }, { relation: "child_of", target: "SMD-8760" }, { relation: "parent", target: "SMD-8763" }]);
    const stored = (await db.query<{ r: string }>(`SELECT payload->>'relation' || '=' || (payload->>'target') AS r FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'link' AND valid_until IS NULL ORDER BY 1`, [parent])).rows.map((x) => x.r).join(" ");
    assert(first.ok && first.added === 2 && first.dropped === 1 && stored === "child_of=SMD-8760 parent_of=SMD-8762",
      `record_source_links keeps parent_of beside child_of and still drops a word no source states (${JSON.stringify(first)} | ${stored})`);
    const again = await record(parent, [{ relation: "parent_of", target: "SMD-8762" }, { relation: "child_of", target: "SMD-8760" }]);
    assert(again.added === 0 && again.kept === 2 && again.closed === 0, `the same set twice writes nothing (${JSON.stringify(again)})`);
    // The validator: parent_of admitted on any system's link; another word refused, the message naming parent_of.
    const admitted = await raw(parent, "parent_of"), refused = await raw(parent, "parent");
    assert(admitted === "admitted" && /a link's relation must be references, child_of, parent_of, blocks, blocked_by, relates_to or duplicate_of, got 'parent'/.test(refused),
      `the validator admits parent_of and names it when it refuses another word (${admitted} | ${refused})`);
    // 079's rule: a parent and the child its row names are linked, from either thought's side; a ticket it does not
    // name is not.
    const both = [await linked("SMD-8761", "SMD-8762"), await linked("SMD-8762", "SMD-8761"), await linked("SMD-8762", "SMD-8763")];
    assert(JSON.stringify(both) === "[true,true,false]", `consolidation_tickets_linked joins the parent and the child its parent_of names, either way round, and no other (${JSON.stringify(both)})`);
    await record(parent, [{ relation: "child_of", target: "SMD-8760" }]);
    const closed = await linked("SMD-8761", "SMD-8762");
    assert(closed === false, `once the source stops stating the parent_of link it is closed, and the two are no longer linked (${closed})`);
    await record(parent, [{ relation: "parent_of", target: "SMD-8762" }, { relation: "child_of", target: "SMD-8760" }]);
    const comments = [await comment("thought_facets_validate()"), await comment("record_source_links(uuid, text, jsonb)"), await comment("consolidation_tickets_linked(jsonb, jsonb)")];
    assert(/references \| child_of \| parent_of \(since 169\) \| blocks/.test(comments[0]) && /Migrations 042, 053, 084, 102, 111, 120, 134, 169\./.test(comments[0])
        && /since 169, parent_of \(SMD-5218\)/.test(comments[1]) && /child_of \| parent_of \(since 169\) \| blocks/.test(comments[2]) && /Migrations 079, 169 \(SMD-2448, SMD-5218\)/.test(comments[2]),
      "each function's comment names parent_of and 169");
    // 079 and 134 re-applied by hand each put back a body with no parent_of (preflight's remedies name 169 after them);
    // each restore brings the link back.
    await reapply("079");
    const under079 = await linked("SMD-8761", "SMD-8762");
    const restored079 = await restoreShipped("consolidation_tickets_linked");
    const after079 = await linked("SMD-8761", "SMD-8762");
    await reapply("134");
    const under134 = await raw(parent, "parent_of");
    const restored134 = await restoreShipped("thought_facets_validate");
    const after134 = await raw(parent, "parent_of");
    assert(under079 === false && after079 === true
        && under134.startsWith("refused: a link's relation must be references, child_of, blocks") && after134 === "admitted",
      `079 re-applied reads the parent_of link as no link and 134 re-applied refuses it; each restore brings the link back (${under079} ${restored079} ${after079} | ${under134.slice(0, 80)} | ${restored134} ${after134})`);
    // A re-apply of 169 is a no-op: one body each, the link standing.
    const reapplied = await reapply(file.slice(0, 4));
    assert(reapplied === file && (await functionsNamed("record_source_links")) === 1 && (await functionsNamed("consolidation_tickets_linked")) === 1 && (await functionsNamed("thought_facets_validate")) === 1
        && await linked("SMD-8761", "SMD-8762"),
      "a re-apply of 169 leaves one body of each and the link standing");
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[153]%'`).catch(() => {});
  }
}

console.log("\n[154] Migration 170: the entity listing's two indexes — ob1_entities (entity_type, last_seen_at DESC, id DESC), which reads a type's newest page with no sort, and thought_entities (extraction_key, mention_role, entity_id) partial on a source: key, which a generic plan uses where the reader states the predicate beside the key and not where it does not; each commented; a re-apply a no-op; anything else under either name refused by name, an INVALID one too; dropped, built again (SMD-2993 PR 2)");
{
  // By name, not number: main may take the number.
  const file = files.find((f) => f.endsWith("_entity_listing_indexes.sql")) ?? "no _entity_listing_indexes.sql";
  const NAMES = ["ob1_entities_type_seen_idx", "thought_entities_source_key_idx"] as const;
  const defs = async () => Object.fromEntries(await Promise.all(NAMES.map(async (n) => [n, (await db.query<{ d: string | null }>(`SELECT pg_get_indexdef(to_regclass($1)) AS d`, [n])).rows[0].d ?? ""] as const)));
  const SHAPES = {
    ob1_entities_type_seen_idx: /^CREATE INDEX ob1_entities_type_seen_idx ON public\.ob1_entities USING btree \(entity_type, last_seen_at DESC, id DESC\)$/,
    thought_entities_source_key_idx: /^CREATE INDEX thought_entities_source_key_idx ON public\.thought_entities USING btree \(extraction_key, mention_role, entity_id\) WHERE \(extraction_key ~~ 'source:%'::text\)$/,
  };
  const refusal = async () => { try { await reapply(file); return "applied"; } catch (e) { return (e as Error).message; } };
  try {
    const d = await defs();
    const notes = await Promise.all(NAMES.map(async (n) => (await db.query<{ c: string | null }>(`SELECT obj_description(to_regclass($1), 'pg_class') AS c`, [n])).rows[0].c ?? ""));
    assert(NAMES.every((n) => SHAPES[n].test(d[n])) && notes.every((c) => /Migration 170 \/ SMD-2993/.test(c)),
      `both indexes in their shapes, each commented naming the migration (${JSON.stringify(d)})`);
    // The plans they are for, the planner kept off a sequential or bitmap scan of the suite's few rows: a type's
    // newest page read from the index with no sort; a count under a source's key from the partial index in a generic
    // plan where the statement states the predicate, and not where it leaves it to the parameter.
    const plan = async (sql: string) => (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`)).rows.map((r) => r["QUERY PLAN"]).join(" | ");
    await db.exec(`SET enable_seqscan = off; SET enable_bitmapscan = off; SET plan_cache_mode = force_generic_plan;
      PREPARE s154(text) AS SELECT count(*) FROM thought_entities m WHERE m.extraction_key = $1 AND m.extraction_key LIKE 'source:%';
      PREPARE n154(text) AS SELECT count(*) FROM thought_entities m WHERE m.extraction_key = $1`);
    let newest = "", stated = "", unstated = "";
    try {
      newest = await plan(`SELECT id FROM ob1_entities WHERE entity_type = 'person' ORDER BY last_seen_at DESC, id DESC LIMIT 5`);
      stated = await plan(`EXECUTE s154('source:api:gmail')`);
      unstated = await plan(`EXECUTE n154('source:api:gmail')`);
    } finally {
      await db.exec(`DEALLOCATE s154; DEALLOCATE n154; RESET enable_seqscan; RESET enable_bitmapscan; RESET plan_cache_mode`);
    }
    assert(/ob1_entities_type_seen_idx/.test(newest) && !/Sort/.test(newest) && /thought_entities_source_key_idx/.test(stated) && !/thought_entities_source_key_idx/.test(unstated),
      `a type's newest page reads the entities' index unsorted; a generic plan counting a source's key reads the partial index when the statement states its predicate, and cannot when it does not (${newest} || ${stated} || ${unstated})`);
    let again: string;
    try { again = await reapply(file); } catch (e) { again = `threw: ${(e as Error).message}`; }
    const n = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = ANY($1::text[])`, [[...NAMES]])).rows[0].n;
    assert(again === file && n === 2 && JSON.stringify(await defs()) === JSON.stringify(d), `170 applied again changes nothing: the two indexes, the same definitions (${again.slice(0, 80)}, ${n})`);
    // Anything else under either name refused, never recorded as applied over it (100's rule).
    await db.exec(`DROP INDEX ob1_entities_type_seen_idx; CREATE INDEX ob1_entities_type_seen_idx ON ob1_entities (entity_type, last_seen_at)`);
    const wrongOrder = await refusal();
    await db.exec(`DROP INDEX ob1_entities_type_seen_idx`);
    await reapply(file);
    await db.exec(`DROP INDEX thought_entities_source_key_idx; CREATE INDEX thought_entities_source_key_idx ON thought_entities (extraction_key, mention_role, entity_id)`);
    const noPredicate = await refusal();
    await db.exec(`DROP INDEX thought_entities_source_key_idx; CREATE TABLE thought_entities_source_key_idx (x int)`);
    const table = await refusal();
    await db.exec(`DROP TABLE thought_entities_source_key_idx`);
    await reapply(file);
    assert(/migration 170: ob1_entities_type_seen_idx exists but is not a btree on ob1_entities \(entity_type, last_seen_at DESC, id DESC\): CREATE INDEX ob1_entities_type_seen_idx ON public\.ob1_entities USING btree \(entity_type, last_seen_at\)\. Drop it \(an index: DROP INDEX CONCURRENTLY, which leaves writes to ob1_entities running\) and re-run/.test(wrongOrder)
        && /migration 170: thought_entities_source_key_idx exists but is not a btree on thought_entities \(extraction_key, mention_role, entity_id\) WHERE extraction_key LIKE 'source:%': CREATE INDEX thought_entities_source_key_idx ON public\.thought_entities USING btree \(extraction_key, mention_role, entity_id\)\. /.test(noPredicate)
        && /migration 170: thought_entities_source_key_idx exists but is not .*: a relation of kind r\./.test(table)
        && JSON.stringify(await defs()) === JSON.stringify(d),
      `an index of another order, one without the predicate, and a table under a name: each refused, naming it and what to do; dropped, the file builds each again in its shape (${wrongOrder.slice(0, 100)} | ${noPredicate.slice(0, 100)} | ${table.slice(0, 100)})`);
    // Last, and put back in place: a DROP after this catalog write fails inside PGlite.
    await db.exec(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'thought_entities_source_key_idx'::regclass`);
    const invalid = await refusal();
    await db.exec(`UPDATE pg_index SET indisvalid = true WHERE indexrelid = 'thought_entities_source_key_idx'::regclass`);
    assert(/migration 170: thought_entities_source_key_idx exists but is INVALID — a CONCURRENTLY build or drop that did not finish/.test(invalid),
      `an INVALID index in the shape: refused, naming it (${invalid.slice(0, 120)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  }
}

console.log("\n[155] Migration 171: what a settled part's decision proves and records — review_settled_part under one more argument, the six-argument form gone and its grants carried; a decision with no actor that names a reviewer refused before anything is read, whatever the session holds; p_was the decision read, a decided status with its reviewed_at and an undecided one with none, compared to the millisecond, so a decision made in between is a stale read whatever status it left; two decisions on one row never at one time; an accept recording whether it was forced and each text's fingerprint, a reject clearing them, and the three columns held together and to an accepted row (SMD-4446 PR 3b-1)");
{
  const refused = async (sql: string, params: unknown[] = []) => { try { await db.query(sql, params); return ""; } catch (e) { return `${String((e as { code?: string }).code ?? "?")}: ${(e as Error).message}`; } };
  const file = files.find((f) => f.endsWith("_part_decisions.sql")) ?? "no _part_decisions.sql";  // by name: renumbered when main takes its number
  const NUM = file.slice(0, 3);
  const partsFile = files.find((f) => f.endsWith("_settled_parts.sql")) ?? "no _settled_parts.sql";
  const OLD = "review_settled_part(uuid, text, text, jsonb, boolean, text)", SIG = "review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz)";
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await restoreShipped("record_settled_part", "review_settled_part", "update_thought");
  await db.exec(`DELETE FROM thoughts WHERE content LIKE '[155]%'`);

  try {
    // The shape: one form, the later one, not SECURITY DEFINER; its comment names this file; the three sentinels in
    // the body that stands; the three columns, each commented, after the reviewer's; the CHECK, once and validated.
    const forms = (await q<{ a: string; d: boolean }>(`SELECT pg_get_function_identity_arguments(oid) AS a, prosecdef AS d FROM pg_proc WHERE proname = 'review_settled_part'`));
    const body = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = $1::regprocedure`, [SIG])).s);
    const comment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [SIG])).c ?? "";
    const cols = (await q<{ a: string }>(`SELECT attname AS a FROM pg_attribute WHERE attrelid = 'settled_parts'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`)).map((r) => r.a);
    const colComments = await Promise.all(["accepted_forced", "accepted_older_fingerprint", "accepted_newer_fingerprint"].map(async (c) => (await one<{ c: string | null }>(COLUMN_COMMENT_SQL, ["settled_parts", c])).c ?? ""));
    const check = await q<{ d: string; v: boolean }>(`SELECT pg_get_constraintdef(oid) AS d, convalidated AS v FROM pg_constraint WHERE conrelid = 'settled_parts'::regclass AND conname = 'settled_parts_accept_record'`);
    assert(forms.length === 1 && /p_was text, p_was_at timestamp with time zone$/.test(forms[0].a) && forms[0].d === false && new RegExp(`Migration ${NUM} / SMD-4446`).test(comment)
        && /ob1:a-decision-names-its-reviewer/.test(body) && /ob1:a-decision-is-on-the-row-as-read/.test(body) && /ob1:a-part-never-writes-supersedes/.test(body)
        && cols.slice(-3).join() === "accepted_forced,accepted_older_fingerprint,accepted_newer_fingerprint" && colComments.every((c) => new RegExp(`Migration ${NUM} / SMD-4446`).test(c))
        && check.length === 1 && check[0].v === true,
      `one review_settled_part, under the seventh argument, not SECURITY DEFINER, its comment naming ${NUM}; the body keeps the parts' file's two sentinels and holds its own; the three columns an accept records, commented, after the reviewer's; one CHECK on them, validated (${forms.map((f) => f.a.split(", ").length).join()} argument(s); ${cols.slice(-3).join()}; ${check.length} check)`);
    // The body is the parts' file's but for what this file says it changes: every line of that file's function that
    // this one drops is one of the seven it rewrites, so nothing else of the decision moved unsaid.
    const fnIn = (f: string) => { const x = readFileSync(join(MIGRATIONS, f), "utf8"); const i = x.indexOf("CREATE OR REPLACE FUNCTION review_settled_part("); return i < 0 ? [] : x.slice(i, x.indexOf("\n$$;\n", i)).split("\n"); };
    const mine = new Set(fnIn(file));
    const dropped = fnIn(partsFile).filter((l) => !mine.has(l));
    const REWRITTEN = [/^  -- The row's status as the caller read it\./, /^  -- another status is refused\.$/, /^  p_was {16}text {8}DEFAULT NULL$/, /^  IF p_actor IS NOT NULL THEN$/, /^    PERFORM set_config\('ob1\.actor', p_actor::text, true\);$/, /^  END IF;$/,
      /^  -- can have changed under a reader is the status:/, /^  -- have decided, a rebuild may have set the row stale\. A caller that gives$/, /^  -- the status it read is refused when the row's is another, and told the$/, /^  -- row's\. The status is all it compares:/, /^  -- leave the row in the status the caller read are not seen/,
      /^  -- read, then an accept and a second rejection by others, and the first$/, /^  -- caller's accept landed on the second, 10 of 10: review pass 4\)\.$/, /^  IF p_was IS NOT NULL AND r\.status <> p_was THEN$/, /^    RETURN jsonb_build_object\('ok', false, 'error', 'STALE_READ', 'id', p_id, 'status', r\.status\);$/,
      /^    UPDATE settled_parts SET status = 'rejected', reviewed_at = now\(\), review_note = p_note WHERE id = p_id;$/, /^    RETURN jsonb_build_object\('ok', true, 'id', p_id, 'status', 'rejected', 'was', r\.status\);$/,
      /^  SELECT r\.(older|newer)_fingerprint IS DISTINCT FROM content_fingerprint_of\(content\)$/, /^    INTO v_(old|new)_edited FROM thoughts WHERE id = r\.(older|newer)_id;$/,
      /^  UPDATE settled_parts SET status = 'accepted', reviewed_at = now\(\), review_note = p_note WHERE id = p_id;$/, /^  RETURN jsonb_build_object\('ok', true, 'id', p_id, 'status', 'accepted', 'was', r\.status\);$/];
    const unsaid = dropped.filter((l) => !REWRITTEN.some((re) => re.test(l)));
    assert(fnIn(partsFile).length > 100 && dropped.length > 0 && unsaid.length === 0,
      `the body is the parts' file's but for the lines this file rewrites: of that function's ${fnIn(partsFile).length} lines ${dropped.length} are not here, each one of those (${unsaid.map((l) => l.trim().slice(0, 50)).join(" | ") || "none unsaid"})`);

    // A pair, and the parts the rows below decide.
    type T = { id: string; fingerprint: string };
    const cap = async (content: string, at: number) =>
      (await one<{ r: T }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, embedding_model: EMBEDDING_MODEL }), unit(at)])).r;
    const O = await cap("[155] the plan: ship the importer by Friday; the count stands at 40; the review is open; the door is red", 60);
    const N = await cap("[155] the importer shipped on Thursday; the count is 52 now; the review closed; the door is blue now", 61);
    await db.query(`UPDATE thoughts SET created_at = now() - interval '3 days' WHERE id = $1::uuid`, [O.id]);
    const RECIPE = JSON.stringify({ deterministic: false, model: "stub-writer", prompt_version: 6 });
    // A part judged at the texts as they stand when it is made.
    const made = async (statement: string, shown: string, word = "implements") => {
      const r = (await one<{ r: { action: string; id: string } }>(`SELECT record_settled_part($1::uuid, $2::uuid, 'older', $3, $4, $5, 'a reason', 'consolidate:stub+writer@p4d6',
          (SELECT content_fingerprint_of(content) FROM thoughts WHERE id = $1::uuid), (SELECT content_fingerprint_of(content) FROM thoughts WHERE id = $2::uuid), $6::jsonb) AS r`, [O.id, N.id, statement, shown, word, RECIPE])).r;
      if (r.action !== "recorded") throw new Error(`not recorded: ${JSON.stringify(r)}`);
      return r.id;
    };
    const agId = (await one<{ id: string }>(`INSERT INTO ob1_agents (label, kind) VALUES ('[155] agent key', 'agent') RETURNING canonical_agent_id::text AS id`)).id;
    const WHO = { name: "[155] a reviewer", via: "test" };
    type Rev = { ok: boolean; error?: string; id?: string; status?: string; was?: string; was_at?: string | null; reviewed_at?: string | null; forced?: boolean; older_edited?: boolean; newer_edited?: boolean };
    // A decision as SQL sends it: the actor as given (undefined: the argument left out), then p_force, p_was, p_was_at.
    const review = async (id: string, decision: string, actor: unknown, o: { force?: boolean | null; note?: string | null; was?: string | null; wasAt?: string | null } = {}) =>
      (await one<{ r: Rev }>(`SELECT review_settled_part($1::uuid, $2, $3, $4::jsonb, $5, $6, $7::timestamptz) AS r`, [id, decision, o.note ?? "a note", actor === undefined || actor === null ? null : JSON.stringify(actor), o.force ?? false, o.was ?? null, o.wasAt ?? null])).r;
    type Row = { status: string; at: string | null; by: string | null; agent: string | null; forced: boolean | null; ofp: string | null; nfp: string | null; jofp: string; jnfp: string };
    const row = async (id: string) => one<Row>(`SELECT status, reviewed_at::text AS at, reviewed_by AS by, reviewed_by_agent_id::text AS agent, accepted_forced AS forced, accepted_older_fingerprint AS ofp, accepted_newer_fingerprint AS nfp,
        older_fingerprint AS jofp, newer_fingerprint AS jnfp FROM settled_parts WHERE id = $1::uuid`, [id]);
    const p1 = await made("ship the importer by Friday", "the importer shipped on Thursday");

    // An actor is required: none, one that is no object, one that names nobody. Refused as a value before anything is
    // read, so the id of no part answers it too, and the session's envelope does not stand in.
    const GONE = "00000000-0000-4000-8000-000000000152";
    // Review pass 2: the extent of the name rule's class. One code point of each run it holds, which the listing's
    // rule (one-line.ts's visibleIn: no separator and none of Unicode's "other" classes) reads as nothing; and the
    // character after each run, with a variation selector, a filler and a blank pattern, which it reads as a name.
    const UNSEEN = [0x1, 0x1f, 0x7f, 0x85, 0x9f, 0x600, 0x605, 0x61c, 0x6dd, 0x70f, 0x890, 0x891, 0x8e2, 0x1680, 0x180e, 0x2000, 0x200f, 0x2028, 0x202f, 0x205f, 0x206f, 0x3000, 0xe000, 0xf8ff, 0xfff9, 0xfffb,
      0x110bd, 0x110cd, 0x13430, 0x1343f, 0x1bca0, 0x1bca3, 0x1d173, 0x1d17a, 0xe0001, 0xe0020, 0xe007f, 0xf0000, 0xffffd, 0x100000, 0x10fffd];
    const SEEN = [0x606, 0x61d, 0x6de, 0x710, 0x898, 0x8e3, 0x1681, 0x180f, 0x2010, 0x2030, 0x2070, 0x3001, 0xf900, 0xfffc, 0xfffd, 0x110be, 0x13440, 0x1bc9f, 0x1d17b, 0xe0100, 0x3164, 0x2800];
    const noActor: [string, unknown][] = [["none", undefined], ["a JSON null", "null-literal"], ["a string", "a reviewer"], ["an array", ["a reviewer"]], ["a number", 7], ["an empty object", {}], ["a blank name", { name: "  " }],
      ["an agent id that is none", { agent_id: "not-a-uuid" }], ["a blank name and an agent id that is none", { name: "", agent_id: "152" }],
      // Review pass 1: a name is one a reader will see. Each of these passed the check, which trimmed spaces alone and
      // read any JSON value as its text, and was stamped as the reviewer; the listing reads each as nobody.
      ["a tab for a name", { name: "\t" }], ["a line break for a name", { name: "\r\n" }], ["a zero-width space for a name", { name: String.fromCharCode(0x200b) }],
      ["a no-break space for a name", { name: String.fromCharCode(0xa0) }], ["a byte-order mark for a name", { name: String.fromCharCode(0xfeff) }], ["an escape for a name", { name: String.fromCharCode(0x1b) }],
      ["a soft hyphen and a word joiner for a name", { name: String.fromCharCode(0xad, 0x2060) }],
      ["an object for a name", { name: {} }], ["an array for a name", { name: [] }], ["false for a name", { name: false }], ["a number for a name", { name: 0 }],
      // Review pass 2: the private-use characters and the format characters outside the zero-width runs were in no run of the class, U+1680 was a space
      // only by the database's ctype, and with the class cut to five characters every row of this section passed.
      ...UNSEEN.map((cp): [string, unknown] => [`U+${cp.toString(16).toUpperCase()} for a name`, { name: String.fromCodePoint(cp) }]),
      // …and an agent id is the whole value (review pass 1: with the pattern's anchors dropped every row passed, and such a decision named nobody).
      ["an agent id inside other text", { agent_id: `x${agId}y` }], ["an agent id and more", { agent_id: `${agId} ` }]];
    const actorMisses: string[] = [];
    for (const [what, actor] of noActor) {
      const r = actor === "null-literal"
        ? (await one<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'accept', 'a note', 'null'::jsonb) AS r`, [p1])).r
        : await review(p1, "accept", actor);
      if (r.ok !== false || r.error !== "ACTOR_REQUIRED" || Object.keys(r).sort().join() !== "error,id,ok") actorMisses.push(`${what}: ${JSON.stringify(r)}`);
    }
    const unread = await review(GONE, "reject", undefined);
    await db.exec(`SELECT set_config('ob1.actor', '{"name": "[155] the session"}', false)`);
    const sessionAlone = await review(p1, "accept", undefined);
    await db.exec(`SELECT set_config('ob1.actor', '', false)`);
    const afterNone = await row(p1);
    assert(actorMisses.length === 0 && unread.ok === false && unread.error === "ACTOR_REQUIRED" && sessionAlone.ok === false && sessionAlone.error === "ACTOR_REQUIRED" && afterNone.status === "pending" && afterNone.by === null,
      `a decision with no actor that names a reviewer is refused ACTOR_REQUIRED, ${noActor.length} shapes, before anything is read (the id of no part answers it too), and the session's envelope does not stand in; the part is left pending (${actorMisses.join(" | ") || "all refused"}; no part: ${unread.error}; the session's: ${sessionAlone.error})`);
    // A name alone names a reviewer, and so does an agent id alone: the stamp reads either.
    const byName = await review(p1, "accept", WHO, { was: "pending" });
    const named = await row(p1);
    const p1b = await made("the review is open", "the review closed", "resolves");
    const byAgent = await review(p1b, "reject", { agent_id: agId });
    const byAgentRow = await row(p1b);
    const p1d = await made("the count stands at 40; the review is open", "the count is 52 now; the review closed", "updates");
    const byAgentUnseenName = await review(p1d, "reject", { name: "\t", agent_id: agId });
    // Review pass 2: such a name is not handed to the stamp, which writes a name as its text ({} as "{}", 0 as "0").
    const unseenNameRow = await row(p1d);
    const byAgentObjectName = await review(p1b, "accept", { name: {}, agent_id: agId });
    const objectNameRow = await row(p1b);
    // …and the class refuses no name a reader sees: each gets past it, to the answer for the id of no part.
    const seenRefused: string[] = [];
    for (const cp of SEEN) {
      const r = await review(GONE, "reject", { name: String.fromCodePoint(cp) });
      if (r.error !== "NOT_FOUND") seenRefused.push(`U+${cp.toString(16).toUpperCase()}: ${r.error}`);
    }
    const byOneLetter = await review(p1d, "accept", { name: `${String.fromCharCode(0x200b)}a${String.fromCharCode(0x200b)}` });
    // Two decisions in one transaction each name their own reviewer: the first's envelope does not stamp the second.
    const p1c = await made("the door is red", "the door is blue now", "revises");
    const inOne = await db.transaction(async (tx) => {
      const a = (await tx.query<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'reject', 'the first', $2::jsonb) AS r`, [p1c, JSON.stringify({ name: "[155] the first" })])).rows[0].r;
      const b = (await tx.query<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'accept', 'no actor of its own') AS r`, [p1c])).rows[0].r;
      const c = (await tx.query<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'accept', 'the second', $2::jsonb) AS r`, [p1c, JSON.stringify({ name: "[155] the second" })])).rows[0].r;
      return { a, b, c };
    });
    const inOneRow = await row(p1c);
    assert(byName.ok === true && named.by === WHO.name && named.agent === null && byAgent.ok === true && byAgentRow.by === null && byAgentRow.agent === agId
        && inOne.a.ok === true && inOne.b.ok === false && inOne.b.error === "ACTOR_REQUIRED" && inOne.c.ok === true && inOneRow.by === "[155] the second"
        && byAgentUnseenName.ok === true && byOneLetter.ok === true
        && unseenNameRow.by === null && unseenNameRow.agent === agId && byAgentObjectName.ok === true && objectNameRow.by === null && objectNameRow.agent === agId && seenRefused.length === 0
        && UNSEEN.every((cp) => !visibleIn(String.fromCodePoint(cp))) && SEEN.every((cp) => visibleIn(String.fromCodePoint(cp))),
      `a name alone names a reviewer and an agent id alone does: the row holds what the envelope gave, a name that shows nothing or is no string passing beside an agent id and stamped as no name, and one visible letter being a name, as is each of ${SEEN.length} characters beside the ${UNSEEN.length} the rule reads as nothing, the listing's own rule reading both lists the same way (${seenRefused.join(", ") || "none refused"}); in one transaction a second decision that gives no actor is refused, not stamped with the first's, and one that gives its own is that reviewer's (${named.by}; agent ${byAgentRow.agent === agId}; ${inOne.b.error}; ${inOneRow.by})`);
    // Review pass 3: the class's whole extent. The two lists above ask 63 code points, and a class that also took
    // the Latin-1 and the Cyrillic letters passed every row here and on Postgres, refusing a name anyone can read.
    // The class is read from the function's source and asked of every code point in one statement: what it strips
    // is these runs and no other, and the listing's rule sees none of them. (Not asked: that it holds every code
    // point the listing reads as nothing. It holds each one assigned, as counted against Unicode 17, and of the
    // unassigned U+2065 alone; a row for that would fail on the runtime's next Unicode.)
    const NAME_RUNS = "1-20 7f-a0 ad 600-605 61c 6dd 70f 890-891 8e2 1680 180e 2000-200f 2028-202f 205f-206f 3000 e000-f8ff feff fff9-fffb 110bd 110cd 13430-1343f 1bca0-1bca3 1d173-1d17a e0001 e0020-e007f f0000-ffffd 100000-10fffd";
    const nameClass = /regexp_replace\(p_actor->>'name', '(\[[^']+\])', '', 'g'\)/.exec((await one<{ src: string }>(`SELECT prosrc AS src FROM pg_proc WHERE proname = 'review_settled_part' AND pronargs = 7`)).src)?.[1] ?? "";
    const strippedRuns = await q<{ lo: number; hi: number }>(`WITH hit AS (SELECT cp FROM generate_series(1, 1114111) cp WHERE cp NOT BETWEEN 55296 AND 57343 AND regexp_replace(chr(cp), $1, '', 'g') = ''),
           grp AS (SELECT cp, cp - row_number() OVER (ORDER BY cp) AS g FROM hit)
      SELECT min(cp)::int AS lo, max(cp)::int AS hi FROM grp GROUP BY g ORDER BY 1`, [nameClass]);
    let strippedCount = 0, strippedSeen = 0;
    for (const r of strippedRuns) for (let cp = r.lo; cp <= r.hi; cp++) { strippedCount++; if (visibleIn(String.fromCodePoint(cp))) strippedSeen++; }
    const runsText = strippedRuns.map((r) => (r.lo === r.hi ? r.lo.toString(16) : `${r.lo.toString(16)}-${r.hi.toString(16)}`)).join(" ");
    assert(nameClass.startsWith("[") && runsText === NAME_RUNS && strippedCount === 137722 && strippedSeen === 0,
      `the name rule's class, read from the function and asked of every code point, strips ${strippedRuns.length} runs and no other, ${strippedCount} code points, and none of them is a character the listing's rule sees (${strippedSeen} seen; ${runsText === NAME_RUNS ? "the runs as written" : runsText.slice(0, 200)})`);

    // What an accept records: unmoved texts, not forced, each fingerprint the judged one. The reply says so, and when.
    assert(byName.status === "accepted" && byName.was === "pending" && byName.was_at === null && byName.forced === false && typeof byName.reviewed_at === "string"
        && Object.keys(byName).sort().join() === "forced,id,ok,reviewed_at,status,was,was_at" && named.forced === false && named.ofp === named.jofp && named.nfp === named.jnfp && named.ofp === O.fingerprint,
      `an accept of texts that have not moved records that it was not forced and each text's fingerprint, the judged ones; the reply gives the status and time it replaced and its own (${Object.keys(byName).sort().join()}; forced ${named.forced})`);
    // A reject clears the three, and its reply carries no forced; an accept again records them again.
    const undone = await review(p1, "reject", WHO, { was: "accepted", wasAt: named.at });
    const cleared = await row(p1);
    const redone = await review(p1, "accept", WHO, { was: "rejected", wasAt: cleared.at });
    const again = await row(p1);
    assert(undone.ok === true && undone.was === "accepted" && Object.keys(undone).sort().join() === "id,ok,reviewed_at,status,was,was_at" && cleared.status === "rejected" && cleared.forced === null && cleared.ofp === null && cleared.nfp === null
        && redone.ok === true && again.forced === false && again.ofp === O.fingerprint && again.nfp === N.fingerprint,
      `a reject of an accepted part clears what the accept recorded, and its reply names no forced; accepted again, the three are recorded again (${cleared.forced}/${cleared.ofp}/${cleared.nfp}; then ${again.forced})`);

    // p_was is the decision read. A decided status needs its time, an undecided one takes none, a time alone is no
    // read: each refused by the function's own message, which echoes neither.
    const noTime = await refused(`SELECT review_settled_part($1::uuid, 'reject', NULL, $2::jsonb, false, 'accepted')`, [p1, JSON.stringify(WHO)]);
    const noTimeRej = await refused(`SELECT review_settled_part($1::uuid, 'accept', NULL, $2::jsonb, false, 'rejected')`, [p1, JSON.stringify(WHO)]);
    const timeOnPending = await refused(`SELECT review_settled_part($1::uuid, 'reject', NULL, $2::jsonb, false, 'pending', '2026-01-02 03:04:05.678+00')`, [p1, JSON.stringify(WHO)]);
    const timeOnStale = await refused(`SELECT review_settled_part($1::uuid, 'reject', NULL, $2::jsonb, false, 'stale', '2026-01-02 03:04:05.678+00')`, [p1, JSON.stringify(WHO)]);
    const timeAlone = await refused(`SELECT review_settled_part($1::uuid, 'reject', NULL, $2::jsonb, false, NULL, '2026-01-02 03:04:05.678+00')`, [p1, JSON.stringify(WHO)]);
    const NEEDS = /^22023: review_settled_part: a p_was of accepted or rejected needs p_was_at, the reviewed_at of the decision the caller read$/, GOES = /^22023: review_settled_part: p_was_at goes with a p_was of accepted or rejected: it is the reviewed_at of the decision the caller read$/;
    assert(NEEDS.test(noTime) && NEEDS.test(noTimeRej) && GOES.test(timeOnPending) && GOES.test(timeOnStale) && GOES.test(timeAlone) && ![timeOnPending, timeOnStale, timeAlone].some((m) => m.includes("03:04")) && (await row(p1)).at === again.at,
      `a decided p_was with no time, and a time with an undecided p_was or with none, are each refused in the function's own words, the time not echoed, and decide nothing (${noTime.slice(7, 60)}… ; ${timeAlone.slice(7, 60)}…)`);

    // A decision made in between is a stale read whatever status it left: the first reader's accepted, then a reject
    // and an accept by others, and the first reader's reject, on a row accepted again, is refused and told the row's.
    const p2 = await made("the count stands at 40", "the count is 52 now", "updates");
    const firstAccept = await review(p2, "accept", WHO, { was: "pending" });
    const readAt = (await row(p2)).at;
    const between1 = await review(p2, "reject", { name: "[155] another" }, { was: "accepted", wasAt: readAt });
    const between2 = await review(p2, "accept", { name: "[155] another" }, { was: "rejected", wasAt: (await row(p2)).at });
    const nowRow = await row(p2);
    const late = await review(p2, "reject", WHO, { was: "accepted", wasAt: readAt });
    const afterLate = await row(p2);
    const onTime = await review(p2, "reject", WHO, { was: "accepted", wasAt: nowRow.at });
    // The status still decides alone where it differs, and a caller that says nothing decides the row as it stands.
    const wrongStatus = await review(p2, "accept", WHO, { was: "pending" });
    const unsaid2 = await review(p2, "accept", WHO);
    // …and where the times agree, neither row having one: a part a rebuild set stale is not decided as the pending
    // part its reader saw, and is decided as stale.
    const p2s = await made("the plan: ship the importer", "the importer shipped", "implements");
    await db.query(`UPDATE settled_parts SET status = 'stale' WHERE id = $1::uuid`, [p2s]);
    const asPending = await review(p2s, "reject", WHO, { was: "pending" });
    const asStale = await review(p2s, "reject", WHO, { was: "stale" });
    assert(firstAccept.ok === true && between1.ok === true && between2.ok === true && nowRow.status === "accepted" && nowRow.at !== readAt
        && late.ok === false && late.error === "STALE_READ" && late.status === "accepted" && Object.keys(late).sort().join() === "error,id,ok,reviewed_at,status" && afterLate.at === nowRow.at && afterLate.by === "[155] another"
        && new Date(String(late.reviewed_at)).getTime() === new Date(String(nowRow.at).replace(" ", "T").replace(/\+00$/, "Z")).getTime()
        && onTime.ok === true && onTime.was === "accepted" && wrongStatus.ok === false && wrongStatus.error === "STALE_READ" && wrongStatus.status === "rejected" && unsaid2.ok === true && unsaid2.was === "rejected"
        && asPending.ok === false && asPending.error === "STALE_READ" && asPending.status === "stale" && asPending.reviewed_at === null && asStale.ok === true && asStale.was === "stale" && asStale.was_at === null,
      `a decision made in between is seen though it left the status as read: the first reader's reject of a part accepted, rejected and accepted again is STALE_READ with the row's status and time, the row as the last reviewer left it; the reader of that decision is taken; another status is refused as before, a part set stale, which like a pending one has no time, among them, and no p_was decides the row as it stands (${late.error} at ${late.reviewed_at}; ${wrongStatus.error} ${wrongStatus.status}; stale read as pending: ${asPending.error} ${asPending.status}; ${unsaid2.was})`);

    // The time is compared to the millisecond: a row decided under the parts' file keeps its microseconds, and a
    // reader that had it in a client's Date, which holds milliseconds, is on the row as read; a millisecond off is not.
    await db.query(`UPDATE settled_parts SET reviewed_at = '2026-11-20 10:11:12.345678+00' WHERE id = $1::uuid`, [p2]);
    const offByOne = await review(p2, "reject", WHO, { was: "accepted", wasAt: "2026-11-20 10:11:12.346+00" });
    const toTheMs = await review(p2, "reject", WHO, { was: "accepted", wasAt: new Date("2026-11-20T10:11:12.345Z").toISOString() });
    const msRow = await row(p2);
    // Review pass 1: the caller's time is cut to the millisecond as the row's is. A caller that gives the row's time
    // whole, as SQL's text or the function's own refusal has it, is on the row as read, and so is one whose time
    // holds other microseconds of that millisecond. (Every row gave a time already in milliseconds, and the cut of
    // the caller's side could be dropped with no row failing.)
    await db.query(`UPDATE settled_parts SET reviewed_at = '2026-11-20 10:11:12.345678+00' WHERE id = $1::uuid`, [p2]);
    const givenWhole = await review(p2, "accept", WHO, { was: "rejected", wasAt: "2026-11-20 10:11:12.345678+00" });
    await db.query(`UPDATE settled_parts SET reviewed_at = '2026-11-20 10:11:12.345678+00' WHERE id = $1::uuid`, [p2]);
    const otherMicros = await review(p2, "reject", WHO, { was: "accepted", wasAt: "2026-11-20 10:11:12.345999+00" });
    assert(givenWhole.ok === true && otherMicros.ok === true && offByOne.ok === false && offByOne.error === "STALE_READ" && toTheMs.ok === true && toTheMs.was_at === "2026-11-20T10:11:12.345678+00:00" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,3})?\+00$/.test(String(msRow.at)),
      `a reviewed_at with microseconds is matched by its milliseconds, as a client's Date holds it, as the same time given whole and as another microsecond of that millisecond, and not by the next millisecond; the decision made on it is stamped to the millisecond (${offByOne.error}; ${toTheMs.ok}; ${msRow.at})`);

    // Two decisions on one row never share a time: in one transaction, where now() does not move, each is a
    // millisecond after the last; and a row whose last decision is ahead of the clock is decided a millisecond on.
    const p3 = await made("the plan", "shipped on Thursday");
    const trio = await db.transaction(async (tx) => {
      const out: Rev[] = [];
      for (const d of ["accept", "reject", "accept"]) out.push((await tx.query<{ r: Rev }>(`SELECT review_settled_part($1::uuid, $2, 'in one transaction', $3::jsonb) AS r`, [p3, d, JSON.stringify(WHO)])).rows[0].r);
      return out;
    });
    const ms = trio.map((r) => new Date(String(r.reviewed_at)).getTime());
    const rowMs = async (id: string) => Number((await one<{ ms: string }>(`SELECT (extract(epoch FROM reviewed_at) * 1000)::bigint::text AS ms FROM settled_parts WHERE id = $1::uuid`, [id])).ms);
    const trioRowMs = await rowMs(p3);
    await db.query(`UPDATE settled_parts SET reviewed_at = now() + interval '1 hour' WHERE id = $1::uuid`, [p3]);
    const ahead = (await row(p3)).at;
    const afterAhead = await review(p3, "reject", WHO);
    const aheadMs = new Date(String(afterAhead.was_at)).getTime();
    assert(trio.every((r) => r.ok === true) && ms[1] === ms[0] + 1 && ms[2] === ms[1] + 1 && trio[1].was_at === trio[0].reviewed_at && trio[2].was_at === trio[1].reviewed_at
        && afterAhead.ok === true && new Date(String(afterAhead.reviewed_at)).getTime() === Math.floor(aheadMs) + 1 && ahead !== null
        && trioRowMs === ms[2] && (await rowMs(p3)) === Math.floor(aheadMs) + 1,
      `three decisions on one part in one transaction are a millisecond apart, each reply's was_at the one before's reviewed_at; a part whose last decision is ahead of the clock is decided one millisecond after it; and the row holds the time each reply gave, an accept's and a reject's (${ms[1] - ms[0]}, ${ms[2] - ms[1]}; ${new Date(String(afterAhead.reviewed_at)).getTime() - aheadMs} ms on; row ${trioRowMs - ms[2]} and ${(await rowMs(p3)) - aheadMs} from the replies)`);

    // Review pass 1: a last time that is not finite, written by hand, is stepped over. The next decision takes the
    // clock's, and the one after it a later time: after `infinity` every decision was at `infinity`, and a reader of
    // the first was let through on the third.
    await db.query(`UPDATE settled_parts SET reviewed_at = 'infinity' WHERE id = $1::uuid`, [p3]);
    const afterInfinity = await review(p3, "accept", WHO);
    const afterThat = await review(p3, "reject", WHO);
    const [infMs, thenMs] = [new Date(String(afterInfinity.reviewed_at)).getTime(), new Date(String(afterThat.reviewed_at)).getTime()];
    assert(afterInfinity.ok === true && afterInfinity.was_at === "infinity" && Number.isFinite(infMs) && Math.abs(infMs - Date.now()) < 60_000 && afterThat.ok === true && thenMs > infMs,
      `a part whose last decision's time is infinity, written by hand, is decided at the clock's time, and again at a later one (${afterInfinity.was_at} then ${afterInfinity.reviewed_at} then ${afterThat.reviewed_at})`);

    // A forced accept: a text moved, the accept refused, then forced; the row says it was forced and holds the moved
    // text's fingerprint as it now is beside the judged one. p_force of texts that have not moved forces nothing.
    const p4 = await made("the review is open; the door is red", "the review closed; the door is blue now", "resolves");
    const p5 = await made("the door", "is blue now", "revises");
    const beforeEdit = await review(p5, "accept", WHO, { force: true });
    const unforced = await row(p5);
    const movedText = "[155] the importer shipped on Thursday; the count is 53 now; the review closed; the door is blue now";
    await db.query(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`, [N.id, movedText]);
    const nowFp = (await one<{ f: string }>(`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = $1::uuid`, [N.id])).f;
    const refusedEdit = await review(p4, "accept", WHO);
    const forcedAccept = await review(p4, "accept", WHO, { force: true });
    const forcedRow = await row(p4);
    assert(beforeEdit.ok === true && beforeEdit.forced === false && unforced.forced === false && refusedEdit.ok === false && refusedEdit.error === "EDITED_SINCE" && refusedEdit.newer_edited === true
        && forcedAccept.ok === true && forcedAccept.forced === true && forcedRow.forced === true && forcedRow.ofp === forcedRow.jofp && forcedRow.nfp === nowFp && forcedRow.nfp !== forcedRow.jnfp,
      `p_force of texts that have not moved forces nothing, and the row says not forced; over a moved text an accept is refused, and forced it is recorded forced, with the moved text's fingerprint as it stands beside the judged one (${beforeEdit.forced}; ${refusedEdit.error}; forced ${forcedRow.forced}, newer moved ${forcedRow.nfp !== forcedRow.jnfp})`);

    // The CHECK: the three together or none, and only on an accepted row. A row accepted by hand, as one accepted
    // before this file was, holds none and stands.
    const p6 = await made("by Friday", "on Thursday");
    const oneAlone = await refused(`UPDATE settled_parts SET accepted_forced = false WHERE id = $1::uuid`, [p6]);
    const onPending = await refused(`UPDATE settled_parts SET accepted_forced = false, accepted_older_fingerprint = 'a', accepted_newer_fingerprint = 'b' WHERE id = $1::uuid`, [p6]);
    const blankFp = await refused(`UPDATE settled_parts SET accepted_older_fingerprint = '' WHERE id = $1::uuid`, [p4]);
    const byHand = await refused(`UPDATE settled_parts SET status = 'accepted', reviewed_at = now() WHERE id = $1::uuid`, [p6]);
    const byHandRow = await row(p6);
    // …and on that accepted row, each fingerprint alone, and the flag with one fingerprint, are refused as the flag alone is.
    const olderAlone = await refused(`UPDATE settled_parts SET accepted_older_fingerprint = 'a' WHERE id = $1::uuid`, [p6]);
    const newerAlone = await refused(`UPDATE settled_parts SET accepted_newer_fingerprint = 'b' WHERE id = $1::uuid`, [p6]);
    const noOlder = await refused(`UPDATE settled_parts SET accepted_forced = false, accepted_newer_fingerprint = 'b' WHERE id = $1::uuid`, [p6]);
    const noNewer = await refused(`UPDATE settled_parts SET accepted_forced = false, accepted_older_fingerprint = 'a' WHERE id = $1::uuid`, [p6]);
    const CHECKED = /^23514: .*settled_parts_accept_record/;
    assert(CHECKED.test(oneAlone) && CHECKED.test(onPending) && CHECKED.test(blankFp) && byHand === "" && byHandRow.status === "accepted" && byHandRow.forced === null
        && CHECKED.test(olderAlone) && CHECKED.test(newerAlone) && CHECKED.test(noOlder) && CHECKED.test(noNewer) && (await row(p6)).ofp === null,
      `one of the three alone, on a pending part and on an accepted one, two without the third, the three on a part that is not accepted, and a blank fingerprint are each refused by the CHECK; a part accepted with none recorded, as one accepted before this file, stands (${oneAlone.slice(0, 40)}; by hand: ${byHandRow.status}, forced ${byHandRow.forced})`);

    // Review pass 1: a status moved off accepted by hand takes the accept's record with it, as 151's stamp clears the
    // reviewer's columns. 151 lets a role holding UPDATE move a part's status, and the CHECK alone refused that move
    // on a row this file's accept wrote. A write that leaves the status accepted, or does not name it, keeps the record.
    const clearTrigger = await q<{ def: string; c: string | null }>(`SELECT pg_get_triggerdef(t.oid) AS def, obj_description(t.tgfoid, 'pg_proc') AS c FROM pg_trigger t WHERE t.tgrelid = 'settled_parts'::regclass AND t.tgname = 'settled_parts_clear_accept_record'`);
    const p5Before = await row(p5), p4Before = await row(p4), p1Before = await row(p1);
    const handBack = await refused(`UPDATE settled_parts SET status = 'pending', reviewed_at = NULL WHERE id = $1::uuid`, [p5]);
    const handReject = await refused(`UPDATE settled_parts SET status = 'rejected', reviewed_at = now() WHERE id = $1::uuid`, [p4]);
    const handNote = await refused(`UPDATE settled_parts SET review_note = 'a note by hand' WHERE id = $1::uuid`, [p1]);
    const handSame = await refused(`UPDATE settled_parts SET status = 'accepted' WHERE id = $1::uuid`, [p1]);
    const [p5Back, p4Rejected, p1Kept] = [await row(p5), await row(p4), await row(p1)];
    assert(clearTrigger.length === 1 && /BEFORE UPDATE OF status ON .*settled_parts FOR EACH ROW EXECUTE FUNCTION ob1_clear_part_accept_record\(\)/.test(clearTrigger[0].def) && new RegExp(`Migration ${NUM} / SMD-4446`).test(clearTrigger[0].c ?? "")
        && p5Before.forced === false && p4Before.forced === true && p1Before.forced === false
        && handBack === "" && p5Back.status === "pending" && p5Back.at === null && p5Back.forced === null && p5Back.ofp === null && p5Back.nfp === null
        && handReject === "" && p4Rejected.status === "rejected" && p4Rejected.forced === null && p4Rejected.ofp === null && p4Rejected.nfp === null
        && handNote === "" && handSame === "" && p1Kept.status === "accepted" && p1Kept.forced === false && p1Kept.ofp === p1Before.ofp && p1Kept.nfp === p1Before.nfp,
      `a status moved off accepted by hand, back to pending or to rejected, is taken and clears what the accept recorded, by one trigger on the status; a write by hand that leaves the part accepted keeps it (${handBack || "taken"}: ${p5Back.status}, forced ${p5Back.forced}; ${handReject || "taken"}: ${p4Rejected.status}, forced ${p4Rejected.forced}; kept: forced ${p1Kept.forced})`);

    // The grants are carried across the change of arguments (166's helpers): a role granted the six-argument form,
    // which the parts' file applied again puts back, holds the new one once this file is applied over it, and PUBLIC,
    // revoked there, gains nothing; the form is recorded as this file's.
    await db.exec(`DROP ROLE IF EXISTS ob1_t152_decider; CREATE ROLE ob1_t152_decider NOLOGIN`);
    await db.exec(`DROP FUNCTION ${SIG}`);
    await reapply(partsFile.slice(0, 4));
    await db.exec(`REVOKE ALL ON FUNCTION ${OLD} FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${OLD} TO ob1_t152_decider`);
    const snap = async () => JSON.stringify(await q(`SELECT id::text AS id, status, reviewed_at::text AS at, reviewed_by, accepted_forced, accepted_older_fingerprint, accepted_newer_fingerprint FROM settled_parts ORDER BY id`));
    const beforeApply = await snap();
    const applied = await reapply(NUM);
    const can = async (role: string) => (await one<{ y: boolean }>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS y`, [role, SIG])).y;
    const recorded = await q<{ m: number }>(`SELECT migration AS m FROM ob1_function_forms WHERE function_name = 'review_settled_part'`);
    assert(applied === file && (await functionsNamed("review_settled_part")) === 1 && (await can("ob1_t152_decider")) === true && (await can("public")) === false && recorded.length === 1 && recorded[0].m === Number(NUM) && (await snap()) === beforeApply,
      `over the six-argument form, this file leaves one function, the new form, with that form's grants: a role granted there holds it and PUBLIC, revoked there, does not; the form is recorded as ${NUM}'s, and no part moved (${await functionsNamed("review_settled_part")} form; decider ${await can("ob1_t152_decider")}, PUBLIC ${await can("public")}; ${recorded.map((r) => r.m).join()})`);
    // Applied again, it is a no-op: the columns, the CHECK and every part as they were, the grants kept.
    const again2 = await reapply(NUM);
    const checks = (await q(`SELECT 1 FROM pg_constraint WHERE conrelid = 'settled_parts'::regclass AND conname = 'settled_parts_accept_record'`)).length;
    const clearTriggers = (await q(`SELECT 1 FROM pg_trigger WHERE tgrelid = 'settled_parts'::regclass AND tgname = 'settled_parts_clear_accept_record'`)).length;
    assert(again2 === file && (await snap()) === beforeApply && checks === 1 && clearTriggers === 1 && (await functionsNamed("review_settled_part")) === 1 && (await can("ob1_t152_decider")) === true && (await can("public")) === false,
      `${NUM} applied again is a no-op: every part as it was, one CHECK, one function, its grants kept (${checks} check; decider ${await can("ob1_t152_decider")})`);
    await db.exec(`GRANT EXECUTE ON FUNCTION ${SIG} TO PUBLIC; REVOKE ALL ON FUNCTION ${SIG} FROM ob1_t152_decider; DROP ROLE ob1_t152_decider`);
    // The parts' file applied again alone leaves two forms, and a call of six arguments or fewer is then ambiguous,
    // as this file's header says; this file over it leaves one.
    await reapply(partsFile.slice(0, 4));
    const twoForms = await functionsNamed("review_settled_part");
    const ambiguous = await refused(`SELECT review_settled_part($1::uuid, 'reject', 'a note', $2::jsonb)`, [p6, JSON.stringify(WHO)]);
    const ambiguousSix = await refused(`SELECT review_settled_part($1::uuid, 'reject'::text, 'a note'::text, NULL::jsonb, false, 'accepted'::text)`, [p6]);
    const sevenSaid = (await one<{ r: Rev }>(`SELECT review_settled_part($1::uuid, 'reject', 'a note', NULL, false, 'pending', NULL) AS r`, [p6])).r;
    const stillAccepted = (await row(p6)).status;
    await restoreShipped("review_settled_part");
    const NOT_UNIQUE = /^42725: function review_settled_part\(.*\) is not unique/;
    assert(twoForms === 2 && NOT_UNIQUE.test(ambiguous) && NOT_UNIQUE.test(ambiguousSix) && sevenSaid.ok === false && sevenSaid.error === "ACTOR_REQUIRED" && stillAccepted === "accepted" && (await functionsNamed("review_settled_part")) === 1,
      `the parts' file applied again alone puts its six-argument form back beside this one: a call of four arguments, and one of six with each typed, is refused as not unique, so that file's body, which asks no actor, decides nothing, and a call of seven reaches this file's; this file over it leaves one form (${twoForms} forms; ${ambiguousSix.slice(0, 90)}; seven: ${sevenSaid.error})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message})`);
  } finally {
    await db.exec(`SELECT set_config('ob1.actor', '', false)`).catch(() => {});
    await restoreShipped("record_settled_part", "review_settled_part").catch(() => {});
    await db.exec(`DELETE FROM thoughts WHERE content LIKE '[155]%'`).catch(() => {});
    await db.exec(`DELETE FROM ob1_agents WHERE label = '[155] agent key'`).catch(() => {});
    await db.exec(`DROP ROLE IF EXISTS ob1_t152_decider`).catch(() => {});
  }
}

console.log("\n[156] Migration 172: priority override findings — on an unsettled item whose winner is a source's statement, an agent-tier maker's newest at another level (one apart is enough) is an override finding, naming the agents' statements and the source's; equal levels, an inferred statement, an operator's statement and a settled item raise none; the scan finds it, and set_priority by an agent key opens it at once, its reply naming it, the same call again none new; a statement at the source's level, or the agent's clear, moots it inline, and an operator's clear reopens it, as an agent's level crossing back within the window does; an operator accepting with a level makes its statement the winner (the decided finding accepted, not moot) and a later disagree is raised; a reject holds it back while its levels stand and a new level raises it again; a role without the findings' grants still sets a priority, opening nothing; a capture key's reply names none; the scan and the step write alike; the shape; a re-apply a no-op (SMD-5390)");
{
  type J = Record<string, unknown>;
  type Over = { id: string; status: string; step: string } | null;
  type Ans = { outcome: string; code?: string | null; assertion?: { id: string } | null; override_finding?: Over; winner?: { id: string; tier: number; level: number } | null };
  type Finding = { id: string; kind: string; item_kind: string; item_key: string; status: string; assertion_ids: string[]; evidence: J; moot_at: string | null; refreshed_at: string };
  const file = files.find((f) => f.endsWith("_priority_override_findings.sql")) ?? "no _priority_override_findings.sql";
  // Sections before re-apply 138's writers ([125]) and 142's scan and decision ([128]), which 172 carries: the shipped
  // bodies put back for this section.
  await restoreShipped("assert_priority", "clear_priority", "ob1_priority_review", "review_priority_finding");
  try {
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('[156] op', 'operator'), ('[156] bot', 'agent'), ('[156] bot2', 'agent'), ('[156] cap', 'agent')`);
    await db.query(`SELECT declare_priority_source('[156] src')`);
    const idOf = async (label: string) => (await db.query<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = $1`, [label])).rows[0].id;
    const OP = { name: "[156] op", agent_id: await idOf("[156] op"), scope: "write" };
    const BOT = { name: "[156] bot", agent_id: await idOf("[156] bot"), scope: "write" };
    const BOT2 = { name: "[156] bot2", agent_id: await idOf("[156] bot2"), scope: "write" };
    const SRC = { name: "[156] src", agent_id: await idOf("[156] src"), scope: "write" };
    const CAP = { name: "[156] cap", agent_id: await idOf("[156] cap"), scope: "capture" };
    const thought = async (content: string, by = "[156] op", agentId: string | null = null) => {
      let id = "";
      await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: by, ...(agentId ? { agent_id: agentId } : {}) })]);
        id = (await tx.query<{ id: string }>(`INSERT INTO thoughts (content) VALUES ($1) RETURNING id`, [content])).rows[0].id;
      });
      return id;
    };
    const say = async (key: string, level: number, actor: object, o: { inferred?: boolean; kind?: string; reason?: string } = {}) =>
      (await db.query<{ r: Ans }>(`SELECT assert_priority($1, $2, $3, NULL, NULL, NULL, NULL, $6, $4, $5::jsonb) AS r`,
        [o.kind ?? "thought", key, level, o.inferred ?? false, JSON.stringify(actor), o.reason ?? null])).rows[0].r;
    const clear = async (key: string, actor: object) =>
      (await db.query<{ r: Ans }>(`SELECT clear_priority('thought', $1, $2::jsonb) AS r`, [key, JSON.stringify(actor)])).rows[0].r;
    // Raw statements, as a row written before 172 or by hand leaves them: no step runs.
    const raw = async (kind: string, key: string, level: number, who: "agent" | "source" | "inferred") =>
      (await db.query<{ id: string }>(`INSERT INTO priority_assertions (item_kind, item_key, level, inferred, maker_name, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
         VALUES ($1, $2, $3, $4, $5, 'agent', $6, 'write', $7, $8, clock_timestamp()) RETURNING id::text`,
        [kind, key, level, who === "inferred", `[156] raw ${who}`, who === "source" ? "ingested" : "agent", who === "source", who === "source" ? 2 : who === "agent" ? 3 : 4])).rows[0].id;
    const review = async () => (await db.query<{ r: J }>(`SELECT ob1_priority_review(60, now()) AS r`)).rows[0].r;
    const findings = async (key: string, kind = "override") =>
      (await db.query<Finding>(`SELECT id::text, kind, item_kind, item_key, status, assertion_ids::text[], evidence, moot_at::text, refreshed_at::text
         FROM priority_findings WHERE item_key = $1 AND kind = $2 ORDER BY found_at, id`, [key, kind])).rows;
    const pending = async (key: string, kind = "override") => (await findings(key, kind)).find((f) => f.status === "pending");
    const decide = async (id: string, decision: string, o: { level?: number; clear?: boolean } = {}) =>
      (await db.query<{ r: J }>(`SELECT review_priority_finding($1::uuid, $2, $3, NULL, $4, NULL, $5::jsonb) AS r`,
        [id, decision, o.level ?? null, o.clear ?? false, JSON.stringify(OP)])).rows[0].r;

    // The shape: the CHECK admits override, one CHECK on kind; three functions new and four replaced, each naming 172.
    const checks = (await db.query<{ n: string; d: string }>(`SELECT conname AS n, pg_get_constraintdef(oid) AS d FROM pg_constraint
       WHERE conrelid = 'priority_findings'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\\mkind\\M'`)).rows;
    const named = (await db.query<{ n: string }>(`SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
       WHERE s.nspname = 'public' AND obj_description(p.oid, 'pg_proc') ILIKE '%migration 172 / SMD-5390%' ORDER BY 1`)).rows.map((r) => r.n);
    const tableNote = (await db.query<{ c: string }>(`SELECT obj_description('priority_findings'::regclass, 'pg_class') AS c`)).rows[0].c;
    assert(checks.length === 1 && checks[0].n === "priority_findings_kind_check" && /'override'/.test(checks[0].d) && /'stale'/.test(checks[0].d)
        && JSON.stringify(named) === JSON.stringify(["assert_priority", "clear_priority", "ob1_priority_finding_put", "ob1_priority_override_found", "ob1_priority_override_step", "ob1_priority_review", "review_priority_finding"])
        && /override \(on an unsettled item the source''s statement wins|override \(on an unsettled item the source's statement wins/.test(tableNote),
      `the kind's one CHECK admits override beside 142's four; three new functions and four replaced name 172; the table's comment says the kind (${checks.map((c) => c.d).join(" | ")}; ${named.join(", ")})`);

    // The scan alone (statements written raw, no step): a source's 3 against an agent's 2 is an override; an agent at the
    // source's level, an inferred statement two below, and an operator's word beside a differing agent raise none.
    const oneT = await thought("[156] a note an agent puts one below its source");
    const srcOne = await raw("thought", oneT, 3, "source");
    const botOne = await raw("thought", oneT, 2, "agent");
    const eqT = await thought("[156] a note an agent and its source agree on");
    await raw("thought", eqT, 3, "source");
    await raw("thought", eqT, 3, "agent");
    const infT = await thought("[156] a note an inference puts below its source");
    await raw("thought", infT, 3, "source");
    await raw("thought", infT, 1, "inferred");
    const opT = await thought("[156] a note the operator has stated on");
    await raw("thought", opT, 3, "source");
    await raw("thought", opT, 1, "agent");
    await say(opT, 2, OP);
    const scan1 = await review();
    const one = await pending(oneT);
    assert(!!one && one.item_kind === "thought" && JSON.stringify(one.assertion_ids) === JSON.stringify([botOne, srcOne])
        && JSON.stringify((one.evidence.agents as J[]).map((a) => [a.id, a.level])) === JSON.stringify([[botOne, 2]])
        && (one.evidence.source as J).id === srcOne && (one.evidence.source as J).level === 3 && typeof (one.evidence.source as J).asserted_at === "string",
      `the scan finds an agent's 2 under its source's 3, one level apart: one pending override naming the agent's statement and the source's (${JSON.stringify(scan1)})`);
    assert((await findings(eqT)).length === 0 && (await findings(infT)).length === 0 && (await findings(opT)).length === 0,
      `equal levels, an inferred statement two below, and an item the operator stated on (its word the winner) raise no override`);

    // A settled item raises none: an open item, done, with a source's 3 and an agent's 1 on it.
    const itemR = (await db.query<{ r: J }>(`SELECT open_item('[156] ship the fix', NULL, NULL, NULL, NULL, false, $1::jsonb) AS r`, [JSON.stringify(OP)])).rows[0].r;
    const itemId = String((itemR.item as J).id);
    await raw("item", itemId, 3, "source");
    await raw("item", itemId, 1, "agent");
    await review();
    const beforeDone = !!(await pending(itemId));
    await db.query(`SELECT set_item_status($1, 'done', NULL, $2::jsonb)`, [itemId, JSON.stringify(OP)]);
    await review();
    const doneRows = await findings(itemId);
    // …and the writers' step reads it settled too: an agent's statement on the done item opens nothing.
    const onDone = await say(itemId, 2, BOT, { kind: "item" });
    assert(beforeDone && doneRows.every((f) => f.status !== "pending") && doneRows.some((f) => f.status === "moot")
        && onDone.outcome === "asserted" && onDone.override_finding === null && !(await pending(itemId)),
      `an open item's override, the item done since: no pending override, the one it had moot; an agent's statement on it then opens none (${doneRows.map((f) => f.status).join(", ")}; ${JSON.stringify(onDone.override_finding)})`);

    // set_priority by an agent key opens it at once, the reply naming it; the same call again opens no second.
    const liveT = await thought("[156] a note an agent states below its source");
    await say(liveT, 3, SRC);
    const first = await say(liveT, 2, BOT);
    const live = await pending(liveT);
    const again = await say(liveT, 2, BOT);
    const liveRows = await findings(liveT);
    assert(first.outcome === "asserted" && first.override_finding?.step === "found" && first.override_finding.status === "pending" && first.override_finding.id === live?.id
        && JSON.stringify(live?.assertion_ids) === JSON.stringify([first.assertion!.id, (await db.query<{ id: string }>(`SELECT id::text FROM priority_assertions WHERE item_key = $1 AND tier = 2`, [liveT])).rows[0].id])
        && again.outcome === "unchanged" && again.override_finding?.step === "unchanged" && again.override_finding.id === live?.id
        && liveRows.length === 1,
      `an agent key's set_priority under its source opens one pending override at once, its reply naming it; the same call again is unchanged, naming it, and opens no second (${JSON.stringify(first.override_finding)} → ${JSON.stringify(again.override_finding)}, ${liveRows.length})`);
    // The scan and the step write alike: the scan after it refreshes nothing (its statements, evidence and window the same).
    const scan2 = await review();
    const liveAfter = await pending(liveT);
    assert(liveAfter?.id === live?.id && liveAfter?.refreshed_at === live?.refreshed_at && JSON.stringify(liveAfter?.evidence) === JSON.stringify(live?.evidence),
      `the scan after the step finds the same finding and rewrites nothing: the two write alike (${JSON.stringify(scan2)})`);
    // A second agent at another level joins it: refreshed, both agents named, oldest first.
    const second = await say(liveT, 1, BOT2);
    const both = await pending(liveT);
    assert(second.override_finding?.step === "refreshed" && both?.id === live?.id && (both?.evidence.agents as J[]).length === 2
        && JSON.stringify((both?.evidence.agents as J[]).map((a) => a.maker)) === JSON.stringify(["[156] bot", "[156] bot2"]) && both?.assertion_ids.length === 3,
      `a second agent's 1 refreshes the same finding, both agents named, oldest first, and the source's (${JSON.stringify(second.override_finding)})`);
    // Each agent coming to the source's level, or clearing: the last one moots it inline.
    const agree = await say(liveT, 3, BOT);
    const stillOne = await pending(liveT);
    const gone = await clear(liveT, BOT2);
    const mooted = (await findings(liveT)).find((f) => f.id === live?.id);
    assert(agree.override_finding?.step === "refreshed" && (stillOne?.evidence.agents as J[]).length === 1
        && gone.outcome === "cleared" && gone.override_finding?.step === "moot" && gone.override_finding.id === live?.id && mooted?.status === "moot" && mooted.moot_at !== null,
      `an agent's new statement at the source's level leaves one agent named; the other's clear moots the finding inline, its reply naming it (${JSON.stringify(agree.override_finding)}, ${JSON.stringify(gone.override_finding)})`);
    // A statement at the source's level moots it inline too, from set_priority.
    const mootT = await thought("[156] a note an agent comes round on");
    await say(mootT, 3, SRC);
    const opened = await say(mootT, 1, BOT);
    const roundOn = await say(mootT, 3, BOT);
    assert(opened.override_finding?.step === "found" && roundOn.override_finding?.step === "moot" && roundOn.override_finding.id === opened.override_finding.id
        && (await findings(mootT))[0]?.status === "moot",
      `a new agent statement at the source's level moots its finding inline (${JSON.stringify(roundOn.override_finding)})`);
    // Review pass 3, the maintainer's choice: a level flapping across the source's reopens the item's one moot finding
    // within the window, the same id and found_at, one row for the item; a moot one past the window is left to the
    // scan's prune, and a new row is written.
    const foundAt = async (id: string) => (await db.query<{ f: string }>(`SELECT found_at::text AS f FROM priority_findings WHERE id = $1::uuid`, [id])).rows[0].f;
    const firstFound = await foundAt(opened.override_finding!.id);
    const flapped = await say(mootT, 1, BOT);
    const flapRows = await findings(mootT);
    assert(flapped.override_finding?.step === "reopened" && flapped.override_finding.id === opened.override_finding!.id && flapped.override_finding.status === "pending"
        && flapRows.length === 1 && flapRows[0].status === "pending" && flapRows[0].moot_at === null && (await foundAt(flapped.override_finding.id)) === firstFound
        && JSON.stringify(flapRows[0].assertion_ids) === JSON.stringify([flapped.assertion!.id, (await db.query<{ id: string }>(`SELECT id::text FROM priority_assertions WHERE item_key = $1 AND tier = 2 AND closed_at IS NULL`, [mootT])).rows[0].id]),
      `the agent's level crossing the source's again reopens the same finding: pending, the same id and found_at, its statements the new ones, one row for the item (${JSON.stringify(flapped.override_finding)}, ${flapRows.length})`);
    const scanFlap = await review();
    await say(mootT, 3, BOT);
    await db.query(`UPDATE priority_findings SET moot_at = now() - interval '61 days' WHERE id = $1::uuid`, [opened.override_finding!.id]);
    const pastWindow = await say(mootT, 2, BOT);
    assert((scanFlap.found as number) === 0 && pastWindow.override_finding?.step === "found" && pastWindow.override_finding.id !== opened.override_finding!.id
        && (await findings(mootT)).length === 2,
      `a moot finding past the window is not reopened: a new row is written (${JSON.stringify(pastWindow.override_finding)})`);
    // The operator's word moots the agent's override (its word the winner); its clear, leaving the source the
    // winner over the differing agent again, reopens the same finding.
    const opClearT = await thought("[156] a note the operator steps back from");
    await say(opClearT, 3, SRC);
    const quiet = await say(opClearT, 1, BOT);
    const opWord = await say(opClearT, 2, OP);
    const opGone = await clear(opClearT, OP);
    assert(quiet.override_finding?.step === "found" && opWord.override_finding?.step === "moot" && opGone.override_finding?.step === "reopened"
        && opGone.override_finding.id === quiet.override_finding.id && !!(await pending(opClearT)),
      `the operator stating moots the agent's override (its word the winner), and its clear opens it again, the same finding, the source the winner again (${JSON.stringify(opWord.override_finding)}, ${JSON.stringify(opGone.override_finding)})`);

    // An operator accepting with a level: its statement the winner, the finding accepted (not moot, though its writer's
    // step mooted it on the way); a later disagree (the operator's 1 against the source's 3) is raised, not held back.
    const accT = await thought("[156] a note the operator decides on");
    await say(accT, 3, SRC);
    const accOpen = await say(accT, 1, BOT);
    const acc = await decide(accOpen.override_finding!.id, "accept", { level: 1 });
    const accRow = (await findings(accT)).find((f) => f.id === accOpen.override_finding!.id);
    // Review pass 1: the writer's step named this finding moot; the answer returned and the one stored do not say so.
    const accStored = (await db.query<{ o: J | null }>(`SELECT outcome AS o FROM priority_findings WHERE id = $1::uuid`, [accOpen.override_finding!.id])).rows[0].o;
    const winner = (await db.query<{ tier: number; level: number; maker_name: string }>(`SELECT tier, level, maker_name FROM ob1_priority_winner('thought', $1)`, [accT])).rows[0];
    await review();
    assert(acc.ok === true && acc.status === "accepted" && accRow?.status === "accepted" && accRow.moot_at === null && winner.tier === 1 && winner.level === 1 && winner.maker_name === "[156] op"
        && !(await pending(accT)) && !!(await pending(accT, "disagree")),
      `accepting the override with level 1 makes the operator's statement the winner, the finding accepted and not moot; a disagree (1 against the source's 3) follows (${JSON.stringify(acc).slice(0, 120)})`);
    assert((acc.answer as J).outcome === "asserted" && "override_finding" in (acc.answer as J) && (acc.answer as J).override_finding === null
        && accStored?.outcome === "asserted" && accStored.override_finding === null,
      `the accept's answer, returned and stored, does not name the accepted finding moot (${JSON.stringify((acc.answer as J).override_finding)}, ${JSON.stringify(accStored?.override_finding)})`);
    // An accepted override is held back by its levels too: the operator's clear brings the source back as the winner over
    // the same agent's same level, which raises nothing, nor does that level said again; the agent's new level does.
    const accBack = await clear(accT, OP);
    const accSame = await say(accT, 1, BOT, { reason: "[156] still low, said again" });
    const accNew = await say(accT, 2, BOT);
    assert(accBack.override_finding?.step === "suppressed" && accBack.override_finding.status === "accepted" && accSame.outcome === "asserted" && accSame.override_finding?.step === "suppressed"
        && accNew.override_finding?.step === "found",
      `an accepted override: the operator's clear, and the agent's same level with a new reason, raise nothing; the agent's new level does (${JSON.stringify(accBack.override_finding)}, ${JSON.stringify(accSame.override_finding)}, ${JSON.stringify(accNew.override_finding)})`);

    // A reject holds it back while its levels stand: the scan and the same call raise none; a new level raises it.
    const rejT = await thought("[156] a note the operator leaves to its source");
    await say(rejT, 3, SRC);
    const rejOpen = await say(rejT, 2, BOT);
    const rej = await decide(rejOpen.override_finding!.id, "reject");
    const scan3 = await review();
    const restate = await say(rejT, 2, BOT);
    // Held back by its levels (the maintainer, review pass 1): the agent's same level with a new reason, a new
    // statement, raises nothing, the scan after it neither.
    const reworded = await say(rejT, 2, BOT, { reason: "[156] medium, and here is why" });
    const scan4 = await review();
    const held = !(await pending(rejT));
    const fresh = await say(rejT, 1, BOT);
    assert(rej.ok === true && (scan3.suppressed as number) >= 1 && restate.outcome === "unchanged" && restate.override_finding?.step === "suppressed"
        && restate.override_finding.id === rejOpen.override_finding!.id && restate.override_finding.status === "rejected"
        && reworded.outcome === "asserted" && reworded.override_finding?.step === "suppressed" && (scan4.suppressed as number) >= 1 && held
        && fresh.override_finding?.step === "found" && fresh.override_finding.id !== rejOpen.override_finding!.id,
      `a rejected override is held back while its levels stand — the scan, the same call (naming the decision), the agent's same level with a new reason — and the agent's new level raises it again (${JSON.stringify(reworded.override_finding)}, ${JSON.stringify(fresh.override_finding)})`);
    // …and the source's new level raises it again, the agent's unchanged.
    const srcT = await thought("[156] a note whose source moves after a reject");
    await say(srcT, 3, SRC);
    const srcOpen = await say(srcT, 1, BOT);
    await decide(srcOpen.override_finding!.id, "reject");
    // The source's same level in a new statement (board-sync re-stating Linear's level with a new reason or due time)
    // raises nothing: the hold reads its level, not its statement (review pass 2).
    const srcSame = await say(srcT, 3, SRC, { reason: "[156] the board's same level, said again" });
    const srcMoved = await say(srcT, 4, SRC);
    assert(srcSame.outcome === "asserted" && srcSame.override_finding?.step === "suppressed" && srcSame.override_finding.status === "rejected"
        && srcMoved.outcome === "asserted" && srcMoved.override_finding?.step === "found" && srcMoved.override_finding.id !== srcOpen.override_finding!.id,
      `a rejected override is held back by the source's same level in a new statement, and raised again by the source's new level (${JSON.stringify(srcSame.override_finding)}, ${JSON.stringify(srcMoved.override_finding)})`);
    // …and another agent's level raises it again, the first agent's unchanged.
    const twoT = await thought("[156] a note a second agent states on after a reject");
    await say(twoT, 3, SRC);
    const twoOpen = await say(twoT, 1, BOT);
    await decide(twoOpen.override_finding!.id, "reject");
    const twoNew = await say(twoT, 1, BOT2);
    assert(twoNew.override_finding?.step === "found", `a rejected override is raised again by an agent not in the decision (${JSON.stringify(twoNew.override_finding)})`);

    // The other kinds keep 142's rule through the shared write: a rejected disagree is held back while its statements
    // stand, and the operator's new statement raises it again.
    const disT = await thought("[156] a note the operator and its source disagree on");
    await say(disT, 3, SRC);
    await say(disT, 1, OP);
    await review();
    const disOpen = await pending(disT, "disagree");
    if (disOpen) await decide(disOpen.id, "reject");
    await review();
    const disHeld = !(await pending(disT, "disagree"));
    await say(disT, 0, OP);
    await review();
    assert(!!disOpen && disHeld && !!(await pending(disT, "disagree")),
      `a rejected disagree is held back by its statements, 142's rule, through the shared write; the operator's new statement raises it again`);

    // Review pass 1: the step keeps the pending finding's own window, which a scan with another wrote, and so rewrites
    // nothing a statement did not move.
    const winT = await thought("[156] a note scanned with a thirty-day window");
    await say(winT, 3, SRC);
    await say(winT, 1, BOT);
    await db.query(`SELECT ob1_priority_review(30, now())`);
    const win30 = await pending(winT);
    const winSame = await say(winT, 1, BOT);
    const winAfter = await pending(winT);
    const windowOf = async (id: string) => (await db.query<{ w: number }>(`SELECT window_days AS w FROM priority_findings WHERE id = $1::uuid`, [id])).rows[0].w;
    const winDays = win30 ? await windowOf(win30.id) : -1;
    await review();
    assert(!!win30 && winDays === 30 && winSame.override_finding?.step === "unchanged" && winSame.override_finding.id === win30.id && winAfter?.refreshed_at === win30.refreshed_at,
      `a scan with a 30-day window, then the agent's same statement: the step keeps the scan's window and rewrites nothing (${JSON.stringify(winSame.override_finding)})`);

    // The reply's key on every answer: null for a refusal, an inferred statement, a write with nothing to say.
    const roT = await thought("[156] a note a read key tries");
    const refused = await say(roT, 2, { ...BOT, scope: "read" });
    const inferred = await say(infT, 1, BOT, { inferred: true });
    const plain = await say(roT, 2, BOT);
    const noneCleared = await clear(roT, BOT2);
    assert(refused.outcome === "refused" && "override_finding" in refused && refused.override_finding === null && inferred.outcome === "asserted" && inferred.override_finding === null
        && plain.override_finding === null && "override_finding" in plain && noneCleared.outcome === "nothing_to_clear" && noneCleared.override_finding === null && (await findings(infT)).length === 0,
      `override_finding is on every answer, null for a refusal, an inferred statement two below, a write with no source and a clear that closed nothing`);

    // A capture key's own thought: the finding opens (the operator's business), the reply names none, as the winner.
    const capT = await thought("[156] a note a capture key captured", "[156] cap", CAP.agent_id);
    await raw("thought", capT, 3, "source");
    const capSay = await say(capT, 1, CAP);
    assert(capSay.outcome === "asserted" && capSay.override_finding === null && capSay.winner === null && !!(await pending(capT)),
      `a capture key's statement under a source opens the finding, and its reply names none, as it names no winner (${capSay.outcome}, ${JSON.stringify(capSay.override_finding)})`);

    // A role that may set a priority but holds no INSERT on the findings: its statement lands, nothing is opened, nothing raised.
    const ROLE = "ob1_test_155_no_findings";
    await db.exec(`CREATE ROLE ${ROLE} NOLOGIN`);
    for (const st of [`GRANT USAGE ON SCHEMA public TO ${ROLE}`, ...grantStatements(ROLE, { groups: ["capture", "priority"] }), `REVOKE INSERT ON priority_findings FROM ${ROLE}`]) await db.exec(st);
    const roleT = await thought("[156] a note a role without the findings' writes states on");
    await say(roleT, 3, SRC);
    let roleSay = "" as Ans | string;
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${ROLE}`);
        roleSay = (await tx.query<{ r: Ans }>(`SELECT assert_priority('thought', $1, 1, p_actor => $2::jsonb) AS r`, [roleT, JSON.stringify(BOT)])).rows[0].r;
      });
    } catch (e) { roleSay = `raised: ${(e as Error).message.split("\n")[0]}`; }
    const roleRows = await findings(roleT);
    await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);
    await review();
    assert(typeof roleSay === "object" && roleSay.outcome === "asserted" && roleSay.override_finding === null && roleRows.length === 0 && !!(await pending(roleT)),
      `a role holding SELECT and UPDATE but no INSERT on priority_findings sets its priority, no finding opened and nothing raised; the scan finds it after (${typeof roleSay === "string" ? roleSay : JSON.stringify(roleSay.override_finding)})`);

    // A re-apply is a no-op: the findings as they were, the one CHECK, each function's body the same.
    const snapshot = async () => JSON.stringify((await db.query(`SELECT id, kind, status, assertion_ids, evidence, moot_at FROM priority_findings ORDER BY id`)).rows);
    const bodies = async () => JSON.stringify((await db.query(`SELECT proname, md5(prosrc) AS h FROM pg_proc WHERE proname = ANY($1::text[]) ORDER BY 1`,
      [["assert_priority", "clear_priority", "ob1_priority_finding_put", "ob1_priority_override_found", "ob1_priority_override_step", "ob1_priority_review", "review_priority_finding"]])).rows);
    const [snap, body] = [await snapshot(), await bodies()];
    let reapplied: string;
    try { reapplied = await reapply(file); } catch (e) { reapplied = `threw: ${(e as Error).message}`; }
    const checksAfter = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'priority_findings'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\\mkind\\M'`)).rows[0].n;
    assert(reapplied === file && (await snapshot()) === snap && (await bodies()) === body && checksAfter === 1,
      `a re-apply is a no-op: every finding as it was, one CHECK on the kind, the seven bodies the same (${reapplied.slice(0, 80)})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  }
}

// The suite's total is published to the wiki's Test-counts page on a push to
// main (SMD-3614), where db/README.md quoted it and a [doc] check held it to
// the run's (SMD-1805). suiteEnds first fails a row for any part that did not
// run to its end (SMD-4732).
suiteEnds(`width ${EMBEDDING_DIM}`);
