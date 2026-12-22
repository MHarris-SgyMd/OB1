/**
 * part-5.ts — db/test-schema.ts's sections [123]–[142] (SMD-4732).
 *
 * db/test-schema.ts runs the parts in order, each on a database of its own, and reports one total;
 * `./with-postgres.sh bun test-schema/part-5.ts` from db/ runs this part alone and reports it as its own variant.
 * Its database is partBrain()'s: every migration applied once, as [1] leaves one.
 * support.ts has the helpers the sections share.
 */

import { readdirSync, readFileSync } from "node:fs";
import { EMBEDDING_DIM, EMBEDDING_MODEL } from "../config.mjs";
import { grantPresenceSql, grantStatements, grantedObjects } from "../grants.mjs";
import { UPDATE_THOUGHT_SIGNATURE } from "../plan-config.mjs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FUNCTION_COMMENT_SQL, TABLE_COMMENT_SQL } from "../test-support.ts";
import { subjectKeyValid, unscopedKey } from "../../server-portable/subject.ts";
import { subjectRepoValid } from "../../server-portable/subject-repo.ts";
import {
  MIGRATIONS, assert, unit, files, lastDefinerOf, definedIn, brainHelpers, partBrain, partEnds,
} from "./support.ts";

const db = await partBrain(import.meta.url);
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
  // Apart by a few milliseconds: a merge compares when each word was said, and a clock can give two calls one instant.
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
  await Bun.sleep(5);  // the times are what a merge compares, and a clock can give two calls one instant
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
  // Apart by a few milliseconds: the times are what is compared, and a clock can give two calls one instant.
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
  // each has its own instant whatever the clock's grain (PGlite's repeated a millisecond).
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
  await Bun.sleep(5);  // the times are what the merge compares, and a clock can give two calls one instant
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
  await Bun.sleep(5);  // the times are what the merge compares, and a clock can give two calls one instant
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

    // The grant groups as `migrate.ts --grant` gives them (db/grants.mjs's rows): a role holding capture and worker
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
    // This connection's locks alone (pid), the transaction's.
    const repoLock = async (tx: Tx) => (await tx.query<{ m: string }>(`SELECT string_agg(l.mode, ',') AS m FROM pg_locks l
        WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('ob1:subject-repo', 0)`)).rows[0].m;
    let doorMode: string | null = null, setterMode: string | null = null, ticketMode: string | null = "unread";
    const t2fp = await fp(t2), t3fp = await fp(t3);  // read before: a brain's one connection waits on the transaction for a read through db inside it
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
        WHERE EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('ob1:thread:' || k, 0)) ORDER BY k`, [keys])).rows.map((r) => r.k).join(",");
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
    // check's place was read by no row. What one session holds inside the call is test-upgrade [20cq]'s, which held it while this suite ran on PGlite.)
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

await partEnds(db, import.meta);
