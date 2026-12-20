#!/usr/bin/env bun
/**
 * test-upgrade.ts — migrations applied INCREMENTALLY, onto a database with data
 * already in it.
 *
 * Every other suite calls `resetSchema`, which drops everything and applies all
 * ten from scratch against an empty database. That is the one situation a real
 * deployment is never in. A migration that silently only works on an empty
 * table — an ADD COLUMN with a NOT NULL and no default, an ALTER that a trigger
 * refuses, a CREATE OR REPLACE that reverts an earlier one — passes the entire
 * gate and fails the first time somebody upgrades.
 *
 * Migration 010 made that gap concrete: it adds a column to `thought_audit`,
 * which is append-only and enforced by a trigger, and its header claims the
 * existing rows "correctly read NULL". Nothing held that claim. This does, and
 * generalises it, so the next migration is covered before it is written.
 *
 * CI runs this suite beside test-preflight.ts's first shard, each in its own
 * database of one Postgres, as the same role (SMD-2219, SMD-3468), a Postgres
 * the two have to themselves while the data-layer job's other suites run
 * (SMD-3195). What the cluster shares — a role and its settings, pg_locks,
 * pg_stat_activity — is scoped here to the current database, or named for
 * this suite (ob1_upgrade_*, ob1_notemp, tu_*). [12] opens a session in
 * `postgres` on purpose, to hold a lock its count must not see.
 *
 *   ./with-postgres.sh bun test-upgrade.ts
 */

import { SQL } from "bun";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { COLUMN_COMMENT_SQL, TABLE_COMMENT_SQL, TID_PROBE, applyMigrations, createAssert, dropSchema, ledgerStrangers, ledgerNames, loadChunkRows, migrationFiles, migratorEnv, plantLedger, plantLegacyRow, requireDatabaseUrl, resetSchema, runMigrator, runScript, seededRandom, updatedAtTriggerState } from "./test-support.ts";
import { LOCK_TIMEOUT_S, ROLE_GRANT_GROUPS, grantPresenceSql, grantStatements, grantedObjects } from "./config.mjs";
import { UPDATE_THOUGHT_SIGNATURE, UPDATE_THOUGHT_SIGNATURE_9, UPDATE_THOUGHT_SIGNATURE_10, quoteIdent } from "./plan-config.mjs";
import { ACCEPTED_CAVEAT_PREFIX, ACCEPTED_CLAIM_SQL, reembedKey } from "./pass-keys.mjs";
import { supersededStatements } from "./sql-rules.mjs";
import { sameKeys, sweepSubjects } from "./subject-sweep.ts";

/**
 * 032's update_thought, by its own signature — the form a brain holds from 032
 * through 044. UPDATE_THOUGHT_SIGNATURE names the shipped form, 046's
 * 10-argument one (SMD-1730), which the sections that stop at 032, 033 or 035
 * never have; they read this one, as [4] reads 021's.
 */
const UT_9 = UPDATE_THOUGHT_SIGNATURE_9;

const URL_ = requireDatabaseUrl("test-upgrade.ts");
const { assert, report } = createAssert();

const OPTS = { dim: 8, model: "stub-embed" };
const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = migrationFiles();

/** The migrator, from the fixture's shell (test-support's migratorEnv: the test width and model, the overrides the runner would refuse stripped). */
const MIGRATOR_ENV = migratorEnv(URL_, OPTS);
const migrate = (...extra: string[]) => runMigrator(URL_, MIGRATOR_ENV, ...extra);

/** The migrator's lock message, as its one constant spells the timeout — the three modes share the opening. */
const LOCK_RE = new RegExp(`A lock was not granted within the run's ${LOCK_TIMEOUT_S} s lock_timeout`);

/** A script's exit for an assertion label, with its output when it failed. */
const shown = (x: { code: number; out: string }) => `(exit ${x.code})${x.code === 0 ? "" : `:\n${x.out}`}`;

/**
 * The advisory locks held in this database. pg_locks is the cluster's, and CI
 * runs this suite beside test-preflight.ts's first shard, whose captures take
 * the same locks in a database of its own (SMD-2219, SMD-3468).
 */
const advisoryLocksHere = async (sql: SQL) =>
  Number((await sql`SELECT count(*)::int AS c FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0].c);

/**
 * A session in another database, `postgres`, holding an advisory lock until
 * released — so a count that reads the cluster's locks fails here, not only
 * when a neighbour's capture happens to overlap it. Tried, not waited for: a
 * key some other session holds is a lock in another database all the same.
 * Null when this suite's database is `postgres` or the role may not connect
 * there; any other error fails the run.
 */
async function neighbourAdvisoryLock(sql: SQL): Promise<{ release: () => Promise<void> } | null> {
  const [{ db }] = (await sql`SELECT current_database() AS db`) as { db: string }[];
  if (db === "postgres") return null;
  const u = new URL(URL_);
  u.pathname = "/postgres";
  const other = new SQL({ url: u.toString(), max: 1 });
  try {
    await other`SELECT pg_try_advisory_lock(2219)`;
  } catch (e) {
    await other.close();
    if (/^(42501|3D000|55000|28)/.test((e as { errno?: string }).errno ?? "")) return null;
    throw e;
  }
  return { release: async () => { try { await other`SELECT pg_advisory_unlock(2219)`; } finally { await other.close(); } } };
}

/**
 * The corpus every case of 021's evidence backfill reads (SMD-1193, SMD-1421):
 * helpers over one connection, and the three thoughts with their claim rows —
 * a plain succeeded row under the model's own key; an ACCEPTED row (SMD-1067:
 * succeeded, the caveat prefix, the failure's own timestamps), so 021's block,
 * run as written, labels the thought at a model whose pass never wrote its
 * vector; and a thought with both, an earlier pass's plain row under its key
 * then the acceptance under the new key — the latest row, which 021 as
 * written trusts. Written two hours ago, the earlier pass an hour ago, the
 * acceptances now, so 021's bound (updated_at <= finished_at) holds for every
 * row and only the rule decides.
 */
function evidenceFixture(sql: SQL) {
  const vec = `[${[1, ...new Array(OPTS.dim - 1).fill(0)].join(",")}]`;
  const KEY = reembedKey(OPTS.model, OPTS.dim);
  const EARLIER = reembedKey("earlier-model", OPTS.dim);
  const plant = async (content: string) =>
    (await sql`INSERT INTO thoughts (content, metadata, embedding, updated_at) VALUES (${content}, '{}'::jsonb, ${vec}::vector, now() - interval '2 hours') RETURNING id`)[0].id as string;
  const enqueue = (key: string, ids: string[]) => sql.unsafe(`SELECT enqueue_thoughts('${key}', ARRAY[${ids.map((i) => `'${i}'`).join(",")}]::uuid[])`);
  /** The rows as --accept-failed leaves them (SMD-1067): succeeded, the caveat, the failure's own timestamps. */
  const accept = (key: string, ids: string[], caveat = "refused") =>
    sql.unsafe(
      `UPDATE thought_work_claims SET status = 'succeeded', claimed_at = now(), finished_at = now(), last_error = $1 WHERE work_type = $2 AND thought_id IN (${ids.map((i) => `'${i}'`).join(",")})`,
      [ACCEPTED_CAVEAT_PREFIX + caveat, key]
    );
  const labels = async () => Object.fromEntries(((await sql`SELECT id, embedding_model AS m FROM thoughts ORDER BY id`) as { id: string; m: string | null }[]).map((r) => [r.id, r.m]));
  const corpus = async () => {
    const vouched = await plant("a finished pass wrote this vector");
    const accepted = await plant("the provider refused this; the operator accepted the failure");
    const earlierThenAccepted = await plant("an earlier pass wrote this; the pass to the new model was refused and accepted");
    await enqueue(EARLIER, [earlierThenAccepted]);
    await sql`UPDATE thought_work_claims SET status = 'succeeded', finished_at = now() - interval '1 hour' WHERE work_type = ${EARLIER}`;
    await enqueue(KEY, [vouched, accepted, earlierThenAccepted]);
    await sql`UPDATE thought_work_claims SET status = 'succeeded', finished_at = now() WHERE work_type = ${KEY} AND thought_id = ${vouched}::uuid`;
    await accept(KEY, [accepted, earlierThenAccepted], "the provider refused the content on every attempt");
    return { vouched, accepted, earlierThenAccepted };
  };
  return { vec, KEY, plant, enqueue, accept, labels, corpus };
}

/** The schema's shape, as a comparable string: every column, and every function signature. */
async function shape(sql: SQL): Promise<{ columns: string; functions: string }> {
  const cols = await sql`
    SELECT table_name || '.' || column_name || ':' || data_type AS c
      FROM information_schema.columns
     WHERE table_schema = 'public'
     ORDER BY 1`;
  const fns = await sql`
    SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prokind = 'f'
       AND p.proname NOT LIKE 'vector%' AND p.proname NOT LIKE 'halfvec%'
       AND p.proname NOT LIKE 'sparsevec%' AND p.proname NOT LIKE 'ivfflat%'
       AND p.proname NOT LIKE 'hnsw%' AND p.proname NOT LIKE 'l2_%'
       AND p.proname NOT LIKE 'cosine_%' AND p.proname NOT LIKE 'inner_%'
       AND p.proname NOT LIKE 'binary_quantize%' AND p.proname NOT LIKE 'subvector%'
       AND p.proname NOT LIKE 'array_to_%' AND p.proname NOT LIKE '%_to_vector'
       AND p.proname NOT LIKE '%_to_halfvec' AND p.proname NOT LIKE '%_to_sparsevec'
       AND p.proname NOT LIKE 'avg' AND p.proname NOT LIKE 'sum'
       AND p.proname NOT LIKE 'l1_%' AND p.proname NOT LIKE 'jaccard_%'
       AND p.proname NOT LIKE 'hamming_%' AND p.proname NOT LIKE 'quantize%'
     ORDER BY 1`;
  return {
    columns: cols.map((r: { c: string }) => r.c).join("\n"),
    functions: fns.map((r: { f: string }) => r.f).join("\n"),
  };
}

console.log("[1] Every migration applies onto a database that already holds data");
{
  await dropSchema(URL_);
  const sql = new SQL({ url: URL_, max: 1 });

  let written = 0;
  for (const file of MIGRATIONS) {
    await applyMigrations(URL_, { ...OPTS, only: (f) => f === file });

    // From 001 onward there is a `thoughts` table to write to. Each step leaves
    // one more row behind, so a later migration that cannot cope with existing
    // rows fails here rather than in production.
    await sql`INSERT INTO thoughts (content, metadata)
              VALUES (${`written just after ${file}`}, '{}'::jsonb)`;
    written++;
  }

  const [rows] = await sql`SELECT count(*)::int AS c FROM thoughts`;
  assert(rows.c === written,
         `all ${written} rows written between migrations survived every later one (${rows.c})`);

  // The mirror that makes the loop above mean something: an incremental build
  // must end in the SAME schema as a from-scratch one. Without this, a migration
  // could quietly no-op on an existing object and the row count would still pass.
  const incremental = await shape(sql);
  await sql.close();

  await resetSchema(URL_, OPTS);
  const fresh = new SQL({ url: URL_, max: 1 });
  const scratch = await shape(fresh);
  await fresh.close();

  assert(incremental.columns === scratch.columns, "the incremental schema has the same columns as a fresh one");
  assert(incremental.functions === scratch.functions, "…and the same functions");
}

console.log("\n[2] Migration 010 onto a populated 009 — the actual upgrade");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "010" });
  const sql = new SQL({ url: URL_, max: 1 });

  // History written by a server that predates the registry: it has a name,
  // because migration 008 recorded one, and it can never have an id.
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('ob1.actor', ${JSON.stringify({ name: "legacy" })}, true)`;
    await tx`INSERT INTO thoughts (content, metadata) VALUES ('written before 010', '{}'::jsonb)`;
  });

  const [absent] = await sql`
    SELECT count(*)::int AS c FROM information_schema.columns
     WHERE table_name = 'thought_audit' AND column_name = 'canonical_agent_id'`;
  assert(absent.c === 0, "at migration 009 there is no canonical_agent_id column");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("010") });

  const [old] = await sql`SELECT actor_name, canonical_agent_id FROM thought_audit`;
  assert(old.canonical_agent_id === null, "a row written before 010 reads NULL, not a fabricated id");
  assert(old.actor_name === "legacy", "…and keeps the only attribution it ever had");

  /**
   * The mirror. Every assertion above would also pass if 010 had failed to add
   * the column at all, or if the trigger had stopped recording ids — so the
   * next write has to prove the upgrade actually took.
   */
  const agent = (await sql`SELECT resolve_agent(${"a".repeat(64)}, 'laptop', 'write') AS r`)[0].r;
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('ob1.actor', ${JSON.stringify({ name: "laptop", agent_id: agent.agent_id })}, true)`;
    await tx`INSERT INTO thoughts (content, metadata) VALUES ('written after 010', '{}'::jsonb)`;
  });
  const [fresh] = await sql`
    SELECT canonical_agent_id FROM thought_audit
     WHERE thought_id = (SELECT id FROM thoughts WHERE content = 'written after 010')`;
  assert(fresh.canonical_agent_id === agent.agent_id, "a write after the upgrade does carry an id");

  // ALTER TABLE is DDL and the append-only guard is a ROW trigger on UPDATE and
  // DELETE, so adding a column is not supposed to trip it — and the guard is
  // not supposed to be weakened by having done so.
  let refused = "";
  try { await sql`UPDATE thought_audit SET action = 'capture'`; }
  catch (e) { refused = (e as Error).message; }
  assert(/append-only/i.test(refused), "the append-only trigger still refuses UPDATE after the ALTER");

  // A second audit trigger would double-record every mutation from here on.
  const trg = await sql`
    SELECT tgname FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND NOT tgisinternal`;
  const names = trg.map((t: { tgname: string }) => t.tgname).sort();
  assert(names.length === 2 && names[0] === "thoughts_audit",
         `exactly one audit trigger on thoughts, not two (${names.join(", ")})`);
  await sql.close();
}

console.log("\n[3] Re-applying is a no-op, not a second copy");
{
  const sql = new SQL({ url: URL_, max: 1 });
  // [2] left the brain at 010. The rest applies once here FIRST — an apply, not
  // a re-apply, and one that writes: 050's backfill gives [2]'s two rows their
  // writers' marks through 008's trigger, one audit row each (SMD-1726). The
  // baseline is taken after it, so what follows compares a re-run to a brain
  // that has every migration, which is what "re-applying" means.
  await applyMigrations(URL_, OPTS);
  const before = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const agentsBefore = await sql`SELECT count(*)::int AS c FROM ob1_agents`;
  const marksBefore = await sql`SELECT id, metadata FROM thoughts ORDER BY id`;

  // Twice: 010 alone, then the whole set over the top. `bun migrate.ts` tracks
  // what it has applied, but test-support does not, and a migration that is not
  // idempotent breaks a re-run either way.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("010") });
  await applyMigrations(URL_, OPTS);
  assert(JSON.stringify(await sql`SELECT id, metadata FROM thoughts ORDER BY id`) === JSON.stringify(marksBefore), "050's backfill on a re-run finds every row agreeing with the log and writes nothing (SMD-1726)");

  const after = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const agentsAfter = await sql`SELECT count(*)::int AS c FROM ob1_agents`;
  assert(after[0].c === before[0].c, `audit history unchanged by re-applying (${before[0].c} → ${after[0].c})`);
  assert(agentsAfter[0].c === agentsBefore[0].c, "the agent registry is not duplicated either");

  const [dupCol] = await sql`
    SELECT count(*)::int AS c FROM information_schema.columns
     WHERE table_name = 'thought_audit' AND column_name = 'canonical_agent_id'`;
  assert(dupCol.c === 1, "the added column exists exactly once");
  await sql.close();
}

console.log("\n[4] Migration 021 onto a populated 020 — the column, and the function it replaces");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "021" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${[1, ...new Array(OPTS.dim - 1).fill(0)].join(",")}]`;

  // A corpus written before 021: through the writers and around them, and
  // what the claim table remembers of it — the one evidence 021 labels from.
  const [{ r: viaUpsert }] = await sql`SELECT upsert_thought('captured before 021', '{"metadata":{}}'::jsonb, ${vec}::vector) AS r`;
  const viaUpsertId = (viaUpsert as { id: string }).id;
  await sql`INSERT INTO thoughts (content, metadata, embedding) VALUES ('inserted before 021', '{}'::jsonb, ${vec}::vector)`;
  const [{ id: editedId }] = await sql`INSERT INTO thoughts (content, metadata, embedding) VALUES ('re-embedded, then edited', '{}'::jsonb, ${vec}::vector) RETURNING id`;
  const [{ id: nightlyId }] = await sql`INSERT INTO thoughts (content, metadata, embedding) VALUES ('re-embedded under a key naming no model', '{}'::jsonb, ${vec}::vector) RETURNING id`;
  const [{ id: vectorlessId }] = await sql`INSERT INTO thoughts (content, metadata) VALUES ('re-embedded, vector since removed', '{}'::jsonb) RETURNING id`;
  const KEY = `reembed:${OPTS.model}@${OPTS.dim}`;
  // Finished passes: the model's own key over four rows (an earlier pass to
  // another model over one of them, so the LATEST claim must win), a key that
  // names no model over one row. Every claim finished after its row was written.
  await sql.unsafe(`SELECT enqueue_thoughts('reembed:earlier-model@${OPTS.dim}', ARRAY['${viaUpsertId}']::uuid[])`);
  await sql`UPDATE thought_work_claims SET status = 'succeeded', finished_at = now() - interval '1 hour' WHERE work_type = ${"reembed:earlier-model@" + OPTS.dim}`;
  await sql.unsafe(`SELECT enqueue_thoughts('${KEY}', ARRAY['${viaUpsertId}', '${editedId}', '${vectorlessId}']::uuid[])`);
  await sql`UPDATE thought_work_claims SET status = 'succeeded', finished_at = now() WHERE work_type = ${KEY}`;
  await sql.unsafe(`SELECT enqueue_thoughts('reembed:nightly', ARRAY['${nightlyId}']::uuid[])`);
  await sql`UPDATE thought_work_claims SET status = 'succeeded', finished_at = now() WHERE work_type = 'reembed:nightly'`;
  // Written since its pass: the updated_at trigger moves it past finished_at.
  await sql`UPDATE thoughts SET content = 're-embedded, then edited (edited)' WHERE id = ${editedId}::uuid`;
  const [absent] = await sql`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_name = 'thoughts' AND column_name = 'embedding_model'`;
  assert(absent.c === 0, "at migration 020 there is no embedding_model column");
  const [seven] = await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'update_thought' AND pronargs = 7`;
  assert(seven.c === 1, "…and update_thought takes seven arguments");

  const stampsBefore = Object.fromEntries(
    ((await sql`SELECT id, updated_at::text AS u FROM thoughts`) as { id: string; u: string }[]).map((r) => [r.id, r.u])
  );
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("021") });

  const stampsAfter = Object.fromEntries(
    ((await sql`SELECT id, updated_at::text AS u FROM thoughts`) as { id: string; u: string }[]).map((r) => [r.id, r.u])
  );
  assert(Object.keys(stampsBefore).every((id) => stampsBefore[id] === stampsAfter[id]), "labelling moves no row's updated_at — the label is a fact about a vector already there, not an edit");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore), "…and writes no audit row");
  const trg = await updatedAtTriggerState(sql);
  assert(trg === "O", `…and the updated_at trigger is enabled again afterwards (${trg})`);

  const models = Object.fromEntries(
    ((await sql`SELECT content, embedding_model AS m FROM thoughts`) as { content: string; m: string | null }[]).map((r) => [r.content, r.m])
  );
  assert(models["captured before 021"] === OPTS.model, `a row a finished pass wrote, and nothing wrote since, is labelled from its latest succeeded claim (${models["captured before 021"]})`);
  assert(models["inserted before 021"] === null, "a row no pass touched reads NULL — unknown, not stamped with the recorded model");
  assert(models["re-embedded, then edited (edited)"] === null, "a row written since its pass reads NULL — the claim no longer vouches for its vector");
  assert(models["re-embedded under a key naming no model"] === null, "a claim under a key naming no model is no evidence");
  assert(models["re-embedded, vector since removed"] === null, "a row with no vector takes no label, whatever its claim says");
  const forms = (await sql`SELECT pronargs AS n FROM pg_proc WHERE proname = 'update_thought' ORDER BY 1`) as { n: number }[];
  assert(forms.length === 1 && Number(forms[0].n) === 8, `the 7-argument form is gone and the eight-argument one is the only update_thought (${forms.map((f) => f.n).join(",")})`);

  // The mirror: a write after the upgrade carries the label, on both writers.
  const [{ r: after }] = await sql`SELECT upsert_thought('captured after 021', ${{ metadata: {}, embedding_model: OPTS.model }}::jsonb, ${vec}::vector) AS r`;
  const [labelled] = await sql`SELECT embedding_model AS m FROM thoughts WHERE id = ${(after as { id: string }).id}::uuid`;
  assert(labelled.m === OPTS.model, `a capture after the upgrade carries the label (${labelled.m})`);
  const [{ r: edited }] = await sql`SELECT ${sql.unsafe(`update_thought('${(viaUpsert as { id: string }).id}'::uuid, 'captured before 021', NULL::jsonb, '${vec}'::vector, NULL::jsonb, NULL::timestamptz, NULL::jsonb, '${OPTS.model}'::text)`)} AS r`;
  const [relabelled] = await sql`SELECT embedding_model AS m FROM thoughts WHERE id = ${(viaUpsert as { id: string }).id}::uuid`;
  assert((edited as { ok: boolean }).ok === true && relabelled.m === OPTS.model, `a re-embed of a pre-021 row through update_thought labels it (${relabelled.m})`);
  const [still] = await sql`SELECT embedding_model AS m FROM thoughts WHERE content = 'inserted before 021'`;
  assert(still.m === null, "…while the row nothing re-embedded stays unknown");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("021") });
  const [dupCol] = await sql`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_name = 'thoughts' AND column_name = 'embedding_model'`;
  const [dupFn] = await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'update_thought'`;
  // 021's own signature, not UPDATE_THOUGHT_SIGNATURE: that names the form the
  // servers call today (032's nine arguments), and this section stops at 021.
  assert(dupCol.c === 1 && dupFn.c === 1 && (await sql`SELECT to_regprocedure('update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text)') IS NOT NULL AS p`)[0].p === true,
         "re-applying 021 is a no-op: the column once, the function once, at 021's signature");
  await sql.close();
}

console.log("\n[5] Migration 022 onto a populated 021 — the chunks follow the vector on the 3-argument path");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "022" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  // Bound as an object, not pre-stringified: a string binds as a jsonb scalar
  // and jsonb_array_length fails with "cannot get array length of a scalar".
  const chunks = (axis: number) => [{ content: "window", embedding: vec(axis) }];
  const TEXT = "captured long before 022, re-captured short";
  const [{ r }] = await sql`SELECT upsert_thought(${TEXT}, ${{ metadata: {}, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector, ${chunks(1)}::jsonb) AS r`;
  const id = (r as { id: string }).id;
  const windows = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_chunks WHERE thought_id = ${id}::uuid`)[0].c);
  const label = async () => (await sql`SELECT embedding_model AS m FROM thoughts WHERE id = ${id}::uuid`)[0].m as string | null;
  const overloads = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'upsert_thought'`)[0].c);
  const body3 = async () => (await sql`SELECT prosrc FROM pg_proc WHERE oid = 'upsert_thought(text, jsonb, vector)'::regprocedure`)[0].prosrc as string;

  // At 021: the defect this migration removes, shown before it is applied.
  await sql`SELECT upsert_thought(${TEXT}, ${{ metadata: {}, embedding_model: "new-model" }}::jsonb, ${vec(2)}::vector)`;
  let n = await windows();
  let m = await label();
  assert(n === 1 && m === "new-model", `at 021 a chunkless re-capture moves the vector and label and leaves the window under them (${n} window at ${m})`);
  assert(!/ob1:vector-replaces-chunks/.test(await body3()), "…and 021's 3-argument body carries no sentinel");
  const before = await shape(sql);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("022") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "022 adds no column and changes no signature");
  assert((await windows()) === 1, "…and removes nothing on its own: the window left before it stays (no backfill — nothing can tell it from a live one)");
  await sql`SELECT upsert_thought(${TEXT}, ${{ metadata: {}, embedding_model: "new-model" }}::jsonb, ${vec(3)}::vector)`;
  n = await windows();
  assert(n === 1 && (await label()) === "new-model", `after 022 a re-capture at the model the row is labelled with keeps the window — the label vouches for it (${n} window)`);
  await sql`SELECT upsert_thought(${TEXT}, ${{ metadata: {}, embedding_model: "newer-model" }}::jsonb, ${vec(3)}::vector)`;
  n = await windows();
  m = await label();
  assert(n === 0 && m === "newer-model", `…and one at another model removes the window as it moves the vector and label (${n} windows at ${m})`);
  await sql`SELECT upsert_thought(${TEXT}, ${{ metadata: {}, embedding_model: "newer-model" }}::jsonb, ${vec(4)}::vector, ${chunks(5)}::jsonb)`;
  await sql`SELECT upsert_thought(${TEXT}, ${{ metadata: { k: 1 } }}::jsonb, NULL::vector)`;
  n = await windows();
  assert(n === 1 && (await label()) === "newer-model", "a re-capture with no vector keeps the windows with the vector and its label");
  assert((await overloads()) === 3 && /ob1:vector-replaces-chunks/.test(await body3()), "three upsert_thought overloads, the 3-argument body carrying the sentinel");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("022") });
  assert((await overloads()) === 3 && /ob1:vector-replaces-chunks/.test(await body3()) && (await windows()) === 1,
         "re-applying 022 is a no-op: three overloads, the sentinel, the window untouched");
  await sql.close();
}

console.log("\n[6] Migration 023 onto a populated 022 — the legacy rows take their fingerprints once");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "023" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${[1, ...new Array(OPTS.dim - 1).fill(0)].join(",")}]`;
  // A corpus from before 003, or loaded around upsert_thought: NULL
  // fingerprints throughout, and one row captured through the writer.
  const legacy = (content: string, createdAt: string) => plantLegacyRow(sql, content, vec, createdAt);
  const rows = async () => Number((await sql`SELECT count(*)::int AS c FROM thoughts`)[0].c);
  const fp = async (id: string) => (await sql`SELECT content_fingerprint AS fp FROM thoughts WHERE id = ${id}::uuid`)[0].fp as string | null;
  const fns = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'backfill_content_fingerprints'`)[0].c);
  const doubled = await legacy("captured before 003", "2024-01-01");
  const singleton = await legacy("another from before 003", "2024-01-01");
  const twinOld = await legacy("Same Text", "2024-01-01");
  const twinNew = await legacy("same   text", "2024-06-01");
  await sql`SELECT upsert_thought('a fingerprinted note', '{"metadata":{}}'::jsonb, ${vec}::vector)`;
  const owned = await legacy("A Fingerprinted Note", "2020-01-01");

  // At 022: the defect this migration removes, shown before it is applied.
  const before = await rows();
  const [{ r: second }] = await sql`SELECT upsert_thought('captured  before 003', '{"metadata":{}}'::jsonb, ${vec}::vector) AS r`;
  assert((second as { id: string }).id !== doubled && (await rows()) === before + 1, "at 022 a capture of a legacy row's text inserts a second row — ON CONFLICT cannot see a NULL");
  assert((await fns()) === 0, "…and there is no backfill_content_fingerprints");
  const stampsBefore = Object.fromEntries(
    ((await sql`SELECT id, updated_at::text AS u FROM thoughts`) as { id: string; u: string }[]).map((r) => [r.id, r.u])
  );
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const shapeBefore = await shape(sql);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("023") });

  const shapeAfter = await shape(sql);
  const added = shapeAfter.functions.split("\n").filter((f) => !shapeBefore.functions.split("\n").includes(f));
  assert(shapeBefore.columns === shapeAfter.columns && added.length === 1 && added[0] === "backfill_content_fingerprints(p_limit integer)",
         `023 adds no column and one function, backfill_content_fingerprints (${added.join(", ")})`);
  const stampsAfter = Object.fromEntries(
    ((await sql`SELECT id, updated_at::text AS u FROM thoughts`) as { id: string; u: string }[]).map((r) => [r.id, r.u])
  );
  assert(Object.keys(stampsBefore).every((id) => stampsBefore[id] === stampsAfter[id]), "the backfill moves no row's updated_at — the fingerprint is not an edit");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore), "…and writes no audit row");
  const trg = await updatedAtTriggerState(sql);
  assert(trg === "O", `…and the updated_at trigger is enabled again afterwards (${trg})`);
  assert((await fp(singleton)) !== null, "a legacy singleton carries its fingerprint");
  assert((await fp(twinOld)) !== null && (await fp(twinNew)) === null, "of the twins the older carries the key and the newer stays NULL");
  assert((await fp(owned)) === null && (await fp(doubled)) === null, "a NULL row whose text a fingerprinted row holds stays NULL — the note captured through the writer, and the row 022 doubled, whose second copy holds the key");

  // The mirror: the defect is gone for the rows this migration reached.
  const [{ r: merged }] = await sql`SELECT upsert_thought('another  from before 003', '{"metadata":{"k":1}}'::jsonb, ${vec}::vector) AS r`;
  assert((merged as { id: string }).id === singleton && (await rows()) === before + 1, "after 023 a capture of the former singleton's text merges into it — no second row");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("023") });
  const [{ n: found }] = await sql`SELECT backfill_content_fingerprints() AS n`;
  assert((await fns()) === 1 && Number(found) === 0 && (await rows()) === before + 1,
         "re-applying 023 is a no-op: the function once, a further call writes nothing");
  await sql.close();
}

console.log("\n[7] --reapply onto a 020 under a ledger of every file — every migration in one transaction, 021's backfill with the acceptances out of its sight, and what the re-run refuses (SMD-1193, SMD-1421)");
{
  await dropSchema(URL_);
  // A ledger ahead of its schema: the schema as far as 020, applied bare, and a
  // ledger planted with every migration. reembed.ts refuses to run there and
  // names the remedy; this is the remedy.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "021" });
  await plantLedger(URL_);
  // The migrator's shell, for its runs below: the parent's without its OB1_*
  // variables, plus the suite's width and model (test-support's migratorEnv);
  // the bare apply above pinned the same chunk-context default, so the two
  // agree. reembed.ts --status takes the same shell.

  const sql = new SQL({ url: URL_, max: 1 });
  // With 030's row deleted below, the ledger records every file but 030: 030
  // is pending, and a PLAIN run (the compose stack's, which gates the server
  // on it) must not fail with a bare "does not exist". 030 is taken by name:
  // of its two prerequisites a through-020 schema has 015's table and lacks
  // 021's embedding_model column, so it fails by name. migrate.ts tries only
  // the files its ledger lacks (the rows below that skip 030 as recorded,
  // and [11]'s, hold that), so of the core's files the plain run tries 030
  // alone. Were anything else the failure point, the assertion below
  // fails: where the run reached a file, its label quotes the run's first
  // FAILED line, which names that file; a refusal before any file shows in
  // the output it prints (SMD-4728: the list of every later migration and
  // the count guard that stood here caught nothing this assertion does not).
  const the030 = MIGRATIONS.find((f) => f.startsWith("030_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the030}`;
  const plainRun = await migrate();
  const plainOk = plainRun.code === 1 && /030_label_from_claims_excludes_accepted\.sql\s+FAILED: migration 030 needs 015 \(thought_work_claims\) and 021 \(thoughts\.embedding_model\); this schema lacks thoughts\.embedding_model/.test(plainRun.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plainRun.out);
  const plainFailed = plainRun.out.replace(/\x1b\[[0-9;]*m/g, "").split("\n").find((l) => l.includes("FAILED:"))?.trim().replace(/^✗\s+/, "") ?? "no FAILED line";
  assert(plainOk, `a plain run on the brain whose ledger is ahead fails at 030 naming what is missing and --reapply, not with a bare error (exit ${plainRun.code})${plainOk ? "" : ` — its first failure: ${plainFailed}\n${plainRun.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the030}`)[0].c) === 0, "…and records nothing");
  const { vec, KEY, plant, enqueue, accept, labels, corpus } = evidenceFixture(sql);
  const { vouched, accepted, earlierThenAccepted } = await corpus();
  const noEvidence = await plant("nothing ever re-embedded this");
  const column = async () => Number((await sql`SELECT count(*)::int AS c FROM information_schema.columns WHERE table_name = 'thoughts' AND column_name = 'embedding_model'`)[0].c);
  assert((await column()) === 0, "the schema stands at 020 — no embedding_model column — whatever the ledger says");

  // What the operator reads first. --status runs against any schema and says
  // what a run would refuse on; the ledgered remedy is the migrator's command.
  // Its colour codes stripped: a shell with FORCE_COLOR set (MIGRATOR_ENV
  // keeps it) ends the refusal with a reset after --reapply, where the regex
  // anchors the line's end (SMD-2219).
  const statusRun = await runScript(["bun", join(HERE, "reembed.ts"), "--url", URL_, "--status"], { env: MIGRATOR_ENV, cwd: HERE });
  const status = { ...statusRun, out: statusRun.out.replace(/\x1b\[[0-9;]*m/g, "") };
  const recorded021 = async () => Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name LIKE '021%'`)[0].c);
  const ledger = async () => JSON.stringify(await sql`SELECT name, sha256, applied_at::text AS a FROM schema_migrations ORDER BY 1`);
  assert(status.code === 0 && /a run would refuse: the schema predates migration 021/.test(status.out) &&
           /schema_migrations records 021 as\n\s+applied but the schema installed is older\. Re-apply the recorded migrations with the migrator/.test(status.out) &&
           /cd db && bun migrate\.ts --url … --reapply\s*$/m.test(status.out) && !/re-run the body/.test(status.out),
         `reembed.ts --status on the brain whose ledger is ahead names \`migrate.ts --reapply\`, not a paste (exit ${status.code})`);

  // 021 pending too, from here on: a ledger hole on the very file whose block
  // applyShadowed runs with the acceptances out of its sight, so a plain run
  // reaches it.
  await sql`DELETE FROM schema_migrations WHERE name LIKE '021%'`;
  const ledgerBefore = await ledger();

  // --dry-run says what a re-run is, and writes nothing.
  const dry = await migrate("--reapply", "--dry-run");
  assert(dry.code === 0 && /would re-apply every migration/.test(dry.out) && !/^\s+re-applying every migration/m.test(dry.out) &&
           /021_embedding_model_per_row\.sql\s+would apply/.test(dry.out) && /022_capture_replaces_chunks\.sql\s+would re-apply/.test(dry.out) && /030_label_from_claims_excludes_accepted\.sql\s+would apply/.test(dry.out) &&
           new RegExp(`would apply 2, would re-apply ${MIGRATIONS.length - 2}, skipped 0`).test(dry.out),
         `--reapply --dry-run says it would re-apply every recorded migration and apply the pending ones (exit ${dry.code})`);
  assert((await column()) === 0, "…and writes nothing");

  // Refused before BEGIN, nothing written. A shell configured differently from
  // the brain: 006 would re-record ob1_config from it.
  const otherShell = await runMigrator(URL_, { ...MIGRATOR_ENV, OB1_EMBEDDING_MODEL: "other-embed" }, "--reapply");
  assert(otherShell.code === 2 && /refusing --reapply: ob1_config records embedding_model = stub-embed and this shell would re-record it as other-embed/.test(otherShell.out),
         `a shell whose model differs from the record is refused — 006 would re-record it (exit ${otherShell.code})`);
  assert((await sql`SELECT value FROM ob1_config WHERE key = 'embedding_model'`)[0].value === OPTS.model && (await column()) === 0, "…and nothing was written");
  const otherDry = await runMigrator(URL_, { ...MIGRATOR_ENV, OB1_EMBEDDING_MODEL: "other-embed" }, "--reapply", "--dry-run");
  assert(otherDry.code === 2 && /would refuse --reapply: ob1_config records embedding_model = stub-embed/.test(otherDry.out) && !/would re-apply \(/.test(otherDry.out) && !/would re-apply every migration/.test(otherDry.out),
         `…and --dry-run from that shell says it would refuse, the same judgement, with no banner for a run that never begins (exit ${otherDry.code})`);
  // The width is the column's, judged before BEGIN in both modes — 006 would
  // refuse it inside the transaction, after a dry run had said green.
  const otherWidth = await runMigrator(URL_, { ...MIGRATOR_ENV, OB1_EMBEDDING_DIM: "9" }, "--reapply", "--dry-run");
  assert(otherWidth.code === 2 && /would refuse --reapply: thoughts\.embedding is vector\(8\) and this shell says OB1_EMBEDDING_DIM=9/.test(otherWidth.out) && /Set OB1_EMBEDDING_DIM=8/.test(otherWidth.out),
         `a shell whose width differs from the column is refused before BEGIN, dry run included (exit ${otherWidth.code})`);
  // The two rows 021's block labels from and 030 leaves: an acceptance under a
  // SUFFIXED key over an unlabelled thought (030 cannot tell that label from
  // the server's own), and an own-key acceptance over a thought written after
  // the row was enqueued (021's bound is the release, 030's the enqueue), here
  // written between the claim and the release. Until SMD-1421 the run was
  // refused on both and the operator sent to spend the acceptances; now the
  // block never sees them.
  const SUFFIXED = `${KEY}:ctx`;
  const suffixedHazard = await plant("unlabelled; a backfill under a suffixed key was refused and accepted");
  await enqueue(SUFFIXED, [suffixedHazard]);
  await accept(SUFFIXED, [suffixedHazard]);
  const writtenSince = (await sql`INSERT INTO thoughts (content, metadata, embedding, updated_at) VALUES ('unlabelled; written during the attempt that was refused and accepted', '{}'::jsonb, ${vec}::vector, now() - interval '30 minutes') RETURNING id`)[0].id as string;
  await enqueue(KEY, [writtenSince]);
  await sql`UPDATE thought_work_claims SET status = 'succeeded', enqueued_at = now() - interval '2 hours', claimed_at = now() - interval '1 hour', finished_at = now(), last_error = ${ACCEPTED_CAVEAT_PREFIX + "refused"} WHERE work_type = ${KEY} AND thought_id = ${writtenSince}::uuid`;
  // A session holding ACCESS EXCLUSIVE on ob1_config: the checks before the
  // run read it, and would wait for ever without a timeout of their own.
  const excl = new SQL({ url: URL_, max: 1 });
  await excl.unsafe("BEGIN");
  await excl.unsafe("LOCK TABLE ob1_config IN ACCESS EXCLUSIVE MODE");
  const blockedChecks = await migrate("--reapply");
  await excl.unsafe("ROLLBACK");
  await excl.close();
  assert(blockedChecks.code === 1 && /--reapply\s+could not be judged: .*lock timeout/.test(blockedChecks.out) && LOCK_RE.test(blockedChecks.out) && /on the checks' reads before it/.test(blockedChecks.out) && !/re-applying every migration/.test(blockedChecks.out),
         `an exclusive lock on ob1_config fails the checks before the run within their own timeout (exit ${blockedChecks.code})`);
  assert((await column()) === 0 && (await ledger()) === ledgerBefore, "…and nothing was written");
  // A session holding a lock on thoughts — an idle transaction, a server left
  // running: 001's DROP TRIGGER wants ACCESS EXCLUSIVE, the 10 s lock_timeout
  // fails it, and the one transaction rolls back with nothing changed.
  const holder = new SQL({ url: URL_, max: 1 });
  await holder.unsafe("BEGIN");
  await holder.unsafe("SELECT count(*) FROM thoughts");
  const locked = await migrate("--reapply");
  await holder.unsafe("ROLLBACK");
  await holder.close();
  assert(locked.code === 1 && /001_core_schema\.sql\s+FAILED: .*lock timeout/.test(locked.out) && LOCK_RE.test(locked.out) &&
           /it rolled back, nothing was re-applied or applied, and the schema is as it was/.test(locked.out) && !/re-applied\b(?! or)/.test(locked.out.replace(/nothing was re-applied or applied/, "")),
         `a held lock fails the re-run within the lock timeout, at the first file (exit ${locked.code})`);
  assert((await column()) === 0 && (await ledger()) === ledgerBefore, "…and the one transaction rolled back: no column, the ledger as before");

  // A ledger hole — a row deleted or misspelt by hand: the pending file runs in
  // its place in the same transaction and is recorded, so 021's body does not
  // come back over 022's afterwards.
  // Captured after every plant above, so the run's own writes are what is compared.
  const stampsBefore = Object.fromEntries(
    ((await sql`SELECT id, updated_at::text AS u FROM thoughts`) as { id: string; u: string }[]).map((r) => [r.id, r.u])
  );
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  await sql`DELETE FROM schema_migrations WHERE name LIKE '022%'`;
  const ledgerHole = await ledger();
  const run = await migrate("--reapply");
  assert(run.code === 0, `--reapply exits 0 ${shown(run)}`);
  assert(new RegExp(`re-applying every migration \\(${MIGRATIONS.length - 3} recorded, 3 pending\\), in order, in one transaction with a ${LOCK_TIMEOUT_S} s lock timeout`).test(run.out) &&
           /Stop the server and any re-embed or extraction worker first/.test(run.out) &&
           /061 backfills the lineage table from the proposals, the mentions and edges, the chunks and the vectors \(reads; ON CONFLICT DO NOTHING on a re-apply\)\./.test(run.out) &&
           /021_embedding_model_per_row\.sql\s+applied/.test(run.out) && /022_capture_replaces_chunks\.sql\s+applied/.test(run.out) && /030_label_from_claims_excludes_accepted\.sql\s+applied/.test(run.out) &&
           new RegExp(`applied 3, re-applied ${MIGRATIONS.length - 3}, skipped 0`).test(run.out) && !/already applied/.test(run.out),
         "…says what it ran: every file in order, the pending ones (021, the hole at 022, and 030) applied in their place, none skipped, and the operator's precondition");
  const models = await labels();
  assert(models[vouched] === OPTS.model, `a thought a finished pass vouches for is labelled from its plain succeeded row (${models[vouched]})`);
  assert(models[accepted] === null, `a thought whose only row is the operator's acceptance ends NULL — 021's block never saw the acceptance (${models[accepted]})`);
  assert(models[earlierThenAccepted] === "earlier-model", `with the acceptance excluded the latest row before it decides: the earlier pass that did write the vector (${models[earlierThenAccepted]})`);
  assert(models[noEvidence] === null, "a thought no pass touched stays NULL");
  assert(models[suffixedHazard] === null && models[writtenSince] === null, "the acceptance under a suffixed key and the own-key acceptance over a thought written since its enqueue — both rows 021's block as written labels from and 030 leaves — end NULL: the block never saw them");
  // By the one predicate the shadow excludes rows with, so the count and the exclusion cannot drift apart.
  const standing = async () => Number(((await sql.unsafe(`SELECT count(*)::int AS c FROM thought_work_claims c WHERE c.status = 'succeeded' AND ${ACCEPTED_CLAIM_SQL}`)) as { c: number }[])[0].c);
  assert((await standing()) === 4, "…and every acceptance stands, spent by nobody");
  assert(/021_embedding_model_per_row\.sql\s+applied\n\s+·\s+021's evidence backfill labelled 2 thought\(s\) from the claim rows, the operator's acceptances out of its sight/.test(run.out) &&
           /030_label_from_claims_excludes_accepted\.sql\s+applied\n(?!\s+·)/.test(run.out),
         "…and the run says, beside 021's line, what the block wrote with the acceptances out of its sight: the plain row's thought and the earlier pass's — and nothing beside 030: no note follows its line");
  const stampsAfter = Object.fromEntries(
    ((await sql`SELECT id, updated_at::text AS u FROM thoughts`) as { id: string; u: string }[]).map((r) => [r.id, r.u])
  );
  assert(Object.keys(stampsBefore).every((id) => stampsBefore[id] === stampsAfter[id]), "labelling moves no row's updated_at — both files hold the trigger");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore), "…and writes no audit row");
  assert((await updatedAtTriggerState(sql)) === "O", "…and the updated_at trigger is enabled again afterwards");
  const ledgerAfter = JSON.parse(await ledger()) as { name: string; sha256: string; a: string }[];
  assert(JSON.stringify(ledgerAfter.filter((r) => !/^(021|022|030)/.test(r.name))) === JSON.stringify((JSON.parse(ledgerHole) as { name: string }[])) &&
           ["021", "022", "030"].every((n) => ledgerAfter.some((r) => r.name.startsWith(n))),
         "the recorded rows are not touched — every row, sha and applied_at as before — and the pending files are recorded");

  // A hole at 021 ALONE, 030 recorded: nothing follows 021, so what its block
  // does not see it never writes. Here: the `accepted` thought — NULL, its
  // own-key acceptance standing, which 021's block as written labels from —
  // and a thought unlabelled since the upgrade whose only row is an acceptance
  // under a suffixed key. Until SMD-1421 this run was refused on the own-key
  // acceptance.
  await sql`DELETE FROM schema_migrations WHERE name LIKE '021%'`;
  const lateSuffixed = await plant("unlabelled since the upgrade; a backfill under a suffixed key was refused and accepted");
  await enqueue(SUFFIXED, [lateSuffixed]);
  await accept(SUFFIXED, [lateSuffixed]);
  // …and a label from BEFORE 021 — labelled at the model by a paste of the
  // body over an own-key acceptance, nothing written since its enqueue: 030's
  // first statement's to take back, at 030's own run, which the plain run
  // skips and the re-run reaches.
  const pasteMislabel = (await sql`INSERT INTO thoughts (content, metadata, embedding, embedding_model, updated_at) VALUES ('labelled at the model by a paste of 021 over an own-key acceptance', '{}'::jsonb, ${vec}::vector, ${OPTS.model}, now() - interval '2 hours') RETURNING id`)[0].id as string;
  await enqueue(KEY, [pasteMislabel]);
  await accept(KEY, [pasteMislabel]);
  // A session holding a lock on thoughts while the plain run reaches 021: the
  // file's own ADD COLUMN wants ACCESS EXCLUSIVE, and the run's 10 s
  // lock_timeout fails it in its own transaction rather than waiting for ever
  // behind the holder — and nothing is written or recorded.
  const heldPlain = new SQL({ url: URL_, max: 1 });
  await heldPlain.unsafe("BEGIN");
  await heldPlain.unsafe("LOCK TABLE thoughts IN ACCESS EXCLUSIVE MODE");
  const blockedPlain = await migrate();
  await heldPlain.unsafe("ROLLBACK");
  await heldPlain.close();
  assert(blockedPlain.code === 1 && /021_embedding_model_per_row\.sql\s+FAILED: .*lock timeout/.test(blockedPlain.out) && LOCK_RE.test(blockedPlain.out),
         `a held lock on thoughts fails a plain run's 021 within the run's 10 s (exit ${blockedPlain.code})`);
  assert((await recorded021()) === 0 && (await sql`SELECT embedding_model AS m FROM thoughts WHERE id = ${lateSuffixed}::uuid`)[0].m === null,
         "…and 021 is not recorded, nothing labelled");
  const holeAt021 = await migrate();
  assert(holeAt021.code === 0, `with 030 recorded and skipped, a plain run with a hole at 021 applies it ${shown(holeAt021)}`);
  assert(/021_embedding_model_per_row\.sql\s+applied/.test(holeAt021.out) && /030_label_from_claims_excludes_accepted\.sql\s+already applied/.test(holeAt021.out) &&
           /021's evidence backfill labelled 0 thought\(s\) from the claim rows/.test(holeAt021.out) && !/refus/.test(holeAt021.out),
         "…no refusal, 030 skipped as recorded, and the shadow's line says zero: every unlabelled thought's rows are acceptances, out of the block's sight");
  const afterHole = await labels();
  assert(afterHole[accepted] === null && afterHole[lateSuffixed] === null && afterHole[suffixedHazard] === null && afterHole[writtenSince] === null,
         "…the thoughts whose only evidence is an acceptance stay NULL, the new one included");
  assert(afterHole[pasteMislabel] === OPTS.model, "…and the paste's label from before 021 stands: 030's to take back, and 030 did not run");
  assert(afterHole[vouched] === OPTS.model && afterHole[earlierThenAccepted] === "earlier-model" && afterHole[noEvidence] === null,
         "…every other label is as the re-run left it — a labelled row is not in the snapshot");
  assert((await standing()) === 6 && (await updatedAtTriggerState(sql)) === "O" && (await recorded021()) === 1,
         "…every acceptance stands, the trigger is enabled again, and 021 is recorded");
  // The re-run over the same corpus: 021's block sees no acceptance and labels
  // nothing; 030 at its own place takes the paste's label back — and 022's
  // and 025's redefinitions of upsert_thought, which the plain run of 021
  // alone put 021's body over, are restored (the state preflight's `atomic
  // capture` names, with this remedy).
  const again = await migrate("--reapply");
  assert(again.code === 0 && /021's evidence backfill labelled 0 thought\(s\)/.test(again.out), `a second --reapply labels nothing at 021 — the acceptances out of its sight ${shown(again)}`);
  assert(JSON.stringify(await labels()) === JSON.stringify({ ...afterHole, [pasteMislabel]: null }), "…and 030, at its own place, takes the paste's label back; every other label as before");

  // Every recorded file, not a range: 022 and 025 redefine 021's 3-argument
  // upsert_thought, and a re-run of 021 by itself would have put 021's body
  // back — the very state preflight's `atomic capture` check warns about.
  const forms = (await sql`SELECT pronargs AS n FROM pg_proc WHERE proname = 'update_thought' ORDER BY 1`) as { n: number }[];
  // …and 021's 8-argument update_thought would have stayed beside 032's.
  assert(forms.length === 1 && Number(forms[0].n) === 11, `the eleven-argument update_thought, alone — 032 ran after 021 and dropped 021's, 046 after 033 and dropped its, 061 after 060 and dropped its (${forms.map((f) => f.n).join(",")})`);
  const body3 = (await sql`SELECT prosrc FROM pg_proc WHERE oid = 'upsert_thought(text, jsonb, vector)'::regprocedure`)[0].prosrc as string;
  assert(/ob1:vector-replaces-chunks/.test(body3) && /derived_from/.test(body3), "the 3-argument upsert_thought is the LAST definer's body (022's sentinel, 025's provenance), not 021's");

  // Refused, nothing written: a value beside the flag (the old shape, or a
  // typo); a flag the runner does not have; the retired --baseline beside it; a recorded
  // file changed since it was applied — before anything runs.
  const value = await migrate("--reapply", "021");
  assert(value.code === 2 && /unknown argument 4: a value where no flag takes one/.test(value.out), `--reapply takes no value; one beside it is refused, not dropped (exit ${value.code})`);
  const typo = await migrate("--reapply=021");
  assert(typo.code === 2 && /argument 3 gives --reapply a value with "=", and --reapply takes none/.test(typo.out), `a flag the runner does not have is refused, not a silent plain run (exit ${typo.code})`);
  const joined = await migrate("--url=postgres://u:s3cret@h/d");
  assert(joined.code === 2 && /argument 3 joins a value to --url with "="/.test(joined.out) && !/s3cret/.test(joined.out), `a value joined with "=" is refused without echoing it — a URL carries a password (exit ${joined.code})`);
  const both = await migrate("--reapply", "--baseline");
  assert(both.code === 2 && /--baseline was retired \(SMD-3325\)/.test(both.out), `--reapply beside the retired --baseline is refused (exit ${both.code})`);
  await sql`UPDATE schema_migrations SET sha256 = 'edited-after-apply' WHERE name LIKE '024%'`;
  const drift = await migrate("--reapply");
  assert(drift.code === 1 && /refusing --reapply: 024_thought_stats_summary\.sql \(was edited-after-apply, now [0-9a-f]{12}\) changed after being applied/.test(drift.out),
         `a drifted recorded file refuses the whole re-run before anything runs (exit ${drift.code})`);
  assert(!/re-applied/.test(drift.out), "…and nothing was re-applied");

  // The mirror: a schema this re-run produced is the schema a fresh apply
  // produces. The ledger is the migrator's, not the schema's — applyMigrations
  // never creates one — so it is dropped before the two are compared.
  await sql`DROP TABLE schema_migrations`;
  const reapplied = await shape(sql);
  await sql.close();
  await resetSchema(URL_, OPTS);
  const fresh = new SQL({ url: URL_, max: 1 });
  const scratch = await shape(fresh);
  await fresh.close();
  assert(reapplied.columns === scratch.columns, "the re-applied schema has the same columns as a fresh one");
  assert(reapplied.functions === scratch.functions, "…and the same functions");
}

console.log("\n[8] Migration 030 onto a populated 029 — a label whose only evidence is an acceptance goes back to unknown (SMD-1193)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "030" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${[1, ...new Array(OPTS.dim - 1).fill(0)].join(",")}]`;
  const M = OPTS.model;
  const OWN = `reembed:${M}@${OPTS.dim}`;
  const SUFFIXED = `${OWN}:ctx`;
  const OTHER_OWN = `reembed:other-model@${OPTS.dim}`;
  const EARLIER = `reembed:earlier-model@${OPTS.dim}`;
  const CAVEAT = ACCEPTED_CAVEAT_PREFIX + "the provider refused the content on every attempt";
  // The corpus a brain has after following the old remedy — 021's body pasted
  // over accepted rows — beside the labels 030 must leave alone. Every thought
  // written two hours ago unless said otherwise.
  const plant = async (content: string, label: string | null, updatedAgo = "2 hours") =>
    (await sql`INSERT INTO thoughts (content, metadata, embedding, embedding_model, updated_at) VALUES (${content}, '{}'::jsonb, ${vec}::vector, ${label}, now() - ${updatedAgo}::interval) RETURNING id`)[0].id as string;
  const enqueue = (key: string, id: string) => sql.unsafe(`SELECT enqueue_thoughts('${key}', ARRAY['${id}']::uuid[])`);
  // A row's enqueue precedes its claim, which precedes its release: a minute
  // before the claim unless said otherwise — 030's bound is the enqueue.
  const row = async (key: string, id: string, opts: { accepted?: boolean; ago?: string; claimedAgo?: string; enqueuedAgo?: string } = {}) => {
    await enqueue(key, id);
    const claimedAgo = opts.claimedAgo ?? opts.ago ?? "0 seconds";
    await sql`UPDATE thought_work_claims SET status = 'succeeded', enqueued_at = now() - ${opts.enqueuedAgo ?? claimedAgo}::interval - interval '1 minute',
                 claimed_at = now() - ${claimedAgo}::interval, finished_at = now() - ${opts.ago ?? "0 seconds"}::interval,
                 last_error = ${opts.accepted ? CAVEAT : null} WHERE work_type = ${key} AND thought_id = ${id}::uuid`;
  };
  const mislabelled = await plant("labelled at M by a paste of 021 over an acceptance under M's own key", M);
  await row(OWN, mislabelled, { accepted: true });
  const legitOtherKey = await plant("at M by a real pass; the pass to another model was refused and accepted", M);
  await row(OWN, legitOtherKey, { ago: "1 hour" });
  await row(OTHER_OWN, legitOtherKey, { accepted: true });
  const suffixed = await plant("at M by the server's own capture; a backfill under a suffixed key was refused and accepted", M);
  await row(SUFFIXED, suffixed, { accepted: true });
  const editedSince = await plant("labelled at M by a paste, then edited by a server at M", M, "0 seconds");
  await row(OWN, editedSince, { accepted: true, ago: "1 hour" });
  const relabel = await plant("unlabelled; an earlier pass wrote it, the pass to M was refused and accepted", null);
  await row(EARLIER, relabel, { ago: "1 hour" });
  await row(OWN, relabel, { accepted: true });
  const mislabelledWithEarlier = await plant("labelled at M by a paste over an acceptance; an earlier pass did write it", M);
  await row(EARLIER, mislabelledWithEarlier, { ago: "1 hour" });
  await row(OWN, mislabelledWithEarlier, { accepted: true });
  const plain = await plant("unlabelled; a plain succeeded row under M's own key", null);
  await row(OWN, plain);
  const untouched = await plant("labelled at M; no claim row at all", M);
  // The worker wrote a head window at M (label M, updated_at moved) after the
  // claim and before the row failed and was accepted: the label is the worker's
  // own, and the bound is the attempt's read, not the release.
  const headWindow = await plant("the worker wrote a head window at M, then the whole-content call failed and the operator accepted", M, "30 minutes");
  await row(OWN, headWindow, { accepted: true, claimedAgo: "1 hour", ago: "0 seconds" });
  // The pool took the thought unlabelled; a server capture at M landed before
  // the worker claimed it; the provider failed; the operator accepted (a
  // thought at the target is accepted whatever its timestamps). The label is
  // the server's, and the bound — the enqueue — says so.
  const capturedBeforeClaim = await plant("captured at M by the server between the row's enqueue and its claim; the attempt failed and was accepted", M, "90 minutes");
  await row(OWN, capturedBeforeClaim, { accepted: true, enqueuedAgo: "2 hours", claimedAgo: "1 hour", ago: "0 seconds" });
  // A paste's mislabel, then a switch to another model that pooled the thought
  // (its label is not B), refused, and accepted again: the later acceptance
  // under B's key is the latest row, and vouches for nothing about M.
  const twiceAccepted = await plant("labelled at M by a paste over an acceptance under M's own key; later refused and accepted under B's own key", M);
  await row(OWN, twiceAccepted, { accepted: true, ago: "1 hour" });
  await row(OTHER_OWN, twiceAccepted, { accepted: true });

  const stampsBefore = Object.fromEntries(
    ((await sql`SELECT id, updated_at::text AS u FROM thoughts`) as { id: string; u: string }[]).map((r) => [r.id, r.u])
  );
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const before = await shape(sql);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("030") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "030 adds no column and no function");
  const label = async (id: string) => (await sql`SELECT embedding_model AS m FROM thoughts WHERE id = ${id}::uuid`)[0].m as string | null;
  assert((await label(mislabelled)) === null, "a label whose only evidence is an acceptance under the model's own key goes back to unknown");
  assert((await label(legitOtherKey)) === M, "a label a real pass wrote stays, though a later pass to another model was accepted");
  assert((await label(suffixed)) === M, "an acceptance under a suffixed key is not read against the label — a backfill pools thoughts at the model too");
  assert((await label(editedSince)) === M, "a thought written since the acceptance keeps its label — the write is a server's, and the label is the server's");
  assert((await label(relabel)) === "earlier-model", "an unlabelled thought is labelled from the latest row that is not an acceptance — the earlier pass that did write it");
  assert((await label(mislabelledWithEarlier)) === "earlier-model", "…and a mislabelled one is taken back and labelled from that earlier pass, in the one block");
  assert((await label(plain)) === M, "a plain succeeded row labels as 021 would");
  assert((await label(untouched)) === M, "a label with no claim row is not this migration's to read");
  assert((await label(headWindow)) === M, "a thought the worker itself labelled between the claim and the failure keeps its label — written after the enqueue");
  assert((await label(capturedBeforeClaim)) === M, "a thought the server captured at the model between the enqueue and the claim keeps its label — the pool saw it unlabelled, the server wrote it since");
  assert((await label(twiceAccepted)) === null, "a mislabel accepted again under another model's own key goes back to unknown — the later acceptance is the latest row, and vouches for nothing about the label");
  const stampsAfter = Object.fromEntries(
    ((await sql`SELECT id, updated_at::text AS u FROM thoughts`) as { id: string; u: string }[]).map((r) => [r.id, r.u])
  );
  assert(Object.keys(stampsBefore).every((id) => stampsBefore[id] === stampsAfter[id]), "no row's updated_at moves — the label is not an edit");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore), "…and no audit row is written");
  assert((await updatedAtTriggerState(sql)) === "O", "…and the updated_at trigger is enabled again afterwards");

  const labelsOnce = JSON.stringify(await sql`SELECT id, embedding_model FROM thoughts ORDER BY id`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("030") });
  assert(JSON.stringify(await sql`SELECT id, embedding_model FROM thoughts ORDER BY id`) === labelsOnce, "re-applying 030 is a no-op: every label as after the first run");
  await sql.close();
}

console.log("\n[9] Migration 031 on a schema without 015 — refused up front, naming 015 and --reapply (SMD-1023)");
{
  // A brain with a ledger planted through 031 whose schema stops
  // before 015. 031's CREATE FUNCTION would succeed there (plpgsql resolves
  // the table at first run) and its column COMMENT would fail bare; the file
  // opens with 030's guard instead, so a plain run — the compose stack's,
  // gating the server — fails naming what is missing and the remedy.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "015" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the031 = MIGRATIONS.find((f) => f.startsWith("031_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the031}`;
  const plain = await migrate();
  const ok = plain.code === 1 && /031_renew_claims\.sql\s+FAILED: migration 031 needs 015 \(thought_work_claims\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 031 naming 015 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the031}`)[0].c) === 0, "…records nothing");
  assert((await sql`SELECT to_regprocedure('renew_claims(text, text, int)') IS NULL AS absent`)[0].absent === true, "…and defines nothing: the guard runs before the function");
  await sql.close();
}

console.log("\n[10] Migration 032 onto a populated 031 — the nine-argument update_thought replaces 021's, the ACL crosses, and no row moves (SMD-1323)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "032" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${[1, ...new Array(OPTS.dim - 1).fill(0)].join(",")}]`;
  const UT_8 = "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text)";

  // A corpus at 031: provenance set at capture through 025's envelope, and the
  // 8-argument form hardened — PUBLIC revoked, one role granted — the way a
  // Supabase brain's would be.
  const [{ r: olderR }] = await sql`SELECT upsert_thought('the earlier note', '{"metadata":{}}'::jsonb, ${vec}::vector) AS r`;
  const older = (olderR as { id: string }).id;
  const [{ r: newerR }] = await sql`SELECT upsert_thought('the later note', ${{ metadata: {}, supersedes: older, derived_from: [older] }}::jsonb, ${vec}::vector) AS r`;
  const newer = (newerR as { id: string }).id;
  const forms = async () => ((await sql`SELECT pronargs AS n FROM pg_proc WHERE proname = 'update_thought' ORDER BY 1`) as { n: number }[]).map((f) => Number(f.n));
  assert(JSON.stringify(await forms()) === "[8]", `at 031 update_thought takes eight arguments (${(await forms()).join(",")})`);
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_editor32') THEN CREATE ROLE ob1_upgrade_editor32 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${UT_8} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${UT_8} TO ob1_upgrade_editor32`);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, supersedes, derived_from, updated_at::text AS u FROM thoughts ORDER BY id`);
  const before = await snapshot();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("032") });

  assert(JSON.stringify(await forms()) === "[9]" && (await sql`SELECT to_regprocedure(${UT_9}) IS NOT NULL AS p`)[0].p === true,
         `after 032 one update_thought, of nine arguments, at 032's signature (${(await forms()).join(",")})`);
  assert((await snapshot()) === before, "no row moved: supersedes, derived_from and updated_at as they were");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore), "…and no audit row was written");
  const acl = String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${UT_9}::regprocedure`)[0].a ?? "");
  assert(!/(^\{|,)=X\//.test(acl) && /ob1_upgrade_editor32=X\//.test(acl), `the 8-argument form's ACL crossed the DROP: PUBLIC still revoked, the role still granted (${acl})`);

  // The mirror: an 8-argument positional call — reembed.ts's — still resolves,
  // through the default; the envelope clears the capture-time pointer; and the
  // review function is 032's, calling update_thought.
  const [{ r: eight }] = await sql`SELECT ${sql.unsafe(`update_thought('${newer}'::uuid, 'the later note', NULL::jsonb, '${vec}'::vector, NULL::jsonb, NULL::timestamptz, NULL::jsonb, '${OPTS.model}'::text)`)} AS r`;
  assert((eight as { ok: boolean }).ok === true, "an 8-argument positional call resolves through the ninth parameter's default");
  const [{ r: cleared }] = await sql`SELECT update_thought(${newer}::uuid, NULL::text, NULL::jsonb, NULL::vector, NULL::jsonb, NULL::timestamptz, NULL::jsonb, NULL::text, '{"supersedes": null}'::jsonb) AS r`;
  const [row] = await sql`SELECT supersedes AS s, derived_from AS d FROM thoughts WHERE id = ${newer}::uuid`;
  assert((cleared as { ok: boolean }).ok === true && row.s === null && JSON.stringify(row.d) === JSON.stringify([older]), "…and the envelope clears the pointer set at capture, leaving derived_from");
  const review = (await sql`SELECT prosrc FROM pg_proc WHERE oid = 'review_supersession_proposal(uuid, text, text, text, jsonb, boolean)'::regprocedure`)[0].prosrc as string;
  assert(/update_thought\(/.test(review) && !/UPDATE\s+thoughts\b/i.test(review), "review_supersession_proposal is 032's: it writes through update_thought");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("032") });
  const again = String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${UT_9}::regprocedure`)[0].a ?? "");
  assert(JSON.stringify(await forms()) === "[9]" && again === acl, "re-applying 032 is a no-op: one function, the ACL as it was");
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_editor32`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_editor32`);
  await sql.close();
}

console.log("\n[11] 021 with the acceptances out of its sight on a plain run — the column absent, 030 recorded then pending, and a role without TEMP (SMD-1421)");
{
  /** A brain through 020 with the fixture's corpus and an acceptance under a SUFFIXED key over an unlabelled thought — the row 030 can never correct. */
  const build = async () => {
    await resetSchema(URL_, { ...OPTS, only: (f) => f < "021" });
    const sql = new SQL({ url: URL_, max: 1 });
    const fx = evidenceFixture(sql);
    const corpus = await fx.corpus();
    const suffixed = await fx.plant("unlabelled; a backfill under a suffixed key was refused and accepted");
    await fx.enqueue(`${fx.KEY}:ctx`, [suffixed]);
    await fx.accept(`${fx.KEY}:ctx`, [suffixed]);
    return { sql, ...fx, ...corpus, suffixed };
  };

  // The column absent and 030 recorded — a planted ledger with a hole at
  // 021: the block labels from the plain rows alone, the suffixed-key
  // acceptance out of its sight like the own-key ones.
  let b = await build();
  await plantLedger(URL_);
  await b.sql`DELETE FROM schema_migrations WHERE name LIKE '021%'`;
  const absent = await migrate();
  assert(absent.code === 0, `a plain run with a hole at 021 on a schema without the column applies it ${shown(absent)}`);
  assert(/021_embedding_model_per_row\.sql\s+applied\n\s+·\s+021's evidence backfill labelled 2 thought\(s\) from the claim rows, the operator's acceptances out of its sight/.test(absent.out) &&
           /030_label_from_claims_excludes_accepted\.sql\s+already applied/.test(absent.out),
         "…two labelled — the plain row's thought and the earlier pass's — 030 skipped as recorded");
  let now = await b.labels();
  assert(now[b.vouched] === OPTS.model && now[b.accepted] === null && now[b.earlierThenAccepted] === "earlier-model" && now[b.suffixed] === null,
         "…and the labels are the rule's: the acceptance-only thoughts unknown, the suffixed key's too, the earlier pass's at its model");
  await b.sql.close();

  // The same brain with both files pending — the ordinary upgrade, by ledger
  // hole, the column truly absent — a fresh own-key acceptance besides, and
  // the database's search_path listing pg_temp LAST, the hardening shape: the
  // view shadows only because the migrator strips the entry for 021's
  // transaction, and the run's "labelled 2" says it did.
  b = await build();
  const late = await b.plant("unlabelled; a pass to the model was refused and accepted");
  await b.enqueue(b.KEY, [late]);
  await b.accept(b.KEY, [late]);
  await plantLedger(URL_);
  await b.sql`DELETE FROM schema_migrations WHERE name LIKE '021%' OR name LIKE '030%'`;
  const [{ db }] = (await b.sql`SELECT current_database() AS db`) as { db: string }[];
  await b.sql.unsafe(`ALTER DATABASE "${db}" SET search_path = "$user", public, pg_temp`);
  let both: { code: number; out: string };
  try {
    both = await migrate();
  } finally {
    await b.sql.unsafe(`ALTER DATABASE "${db}" RESET search_path`);
  }
  assert(both.code === 0, `a plain run with 021 and 030 pending, on a database whose search_path lists pg_temp last, applies both ${shown(both)}`);
  assert(/021_embedding_model_per_row\.sql\s+applied\n\s+·\s+021's evidence backfill labelled 2 thought\(s\)/.test(both.out) && /030_label_from_claims_excludes_accepted\.sql\s+applied\n/.test(both.out),
         "…021 labels the two thoughts with plain rows and 030 applies at its own place");
  now = await b.labels();
  assert(now[b.vouched] === OPTS.model && now[b.accepted] === null && now[b.earlierThenAccepted] === "earlier-model" && now[b.suffixed] === null && now[late] === null,
         "…and every acceptance-only thought is unknown, the suffixed key's and the fresh one's included");
  assert((await updatedAtTriggerState(b.sql)) === "O", "…and the updated_at trigger is enabled again afterwards");

  // A role without TEMP on the database: refused before anything runs, dry run
  // included, naming the GRANT — where the copy would otherwise fail at 021
  // after the files before it had committed.
  // The role is the cluster's, not the schema's: a leftover from an
  // interrupted run is removed first, and whatever happens the grant to PUBLIC
  // comes back and the role goes.
  const dropRole = async () => {
    await b.sql.unsafe("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_notemp') THEN EXECUTE 'DROP OWNED BY ob1_notemp'; EXECUTE 'DROP ROLE ob1_notemp'; END IF; END $$");
  };
  await dropRole();
  const noTempUrl = new URL(URL_);
  noTempUrl.username = "ob1_notemp";
  noTempUrl.password = "notemp";
  try {
    await b.sql.unsafe("CREATE ROLE ob1_notemp LOGIN PASSWORD 'notemp'");
    await b.sql.unsafe(`REVOKE TEMP ON DATABASE "${db}" FROM PUBLIC`);
    await b.sql.unsafe(`GRANT CONNECT ON DATABASE "${db}" TO ob1_notemp`);
    await b.sql.unsafe("GRANT USAGE, CREATE ON SCHEMA public TO ob1_notemp");
    await b.sql.unsafe("GRANT SELECT ON ALL TABLES IN SCHEMA public TO ob1_notemp");
    const noTemp = await runMigrator(noTempUrl.href, { ...MIGRATOR_ENV, DATABASE_URL: noTempUrl.href }, "--reapply", "--dry-run");
    assert(noTemp.code === 2 && /would refuse --reapply: this role may not create a temp relation, and 021's evidence backfill needs one/.test(noTemp.out) &&
             new RegExp(`GRANT TEMPORARY ON DATABASE "${db}" TO "ob1_notemp"; then run again`).test(noTemp.out) && !/would re-apply every migration/.test(noTemp.out),
           `a role without TEMP is refused before anything runs, with the GRANT, and the dry run says so too (exit ${noTemp.code})`);
  } finally {
    await b.sql.unsafe(`GRANT TEMP ON DATABASE "${db}" TO PUBLIC`);
    await dropRole();
    await b.sql.close();
  }
}

console.log("\n[12] Migration 033 onto a populated 032 — both capture forms take the fingerprint lock, no signature, row or privilege moves (SMD-1043)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "033" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const chunks = (axis: number) => [{ content: "window", embedding: vec(axis) }];
  const TWO = "upsert_thought(text, jsonb)";
  const THREE = "upsert_thought(text, jsonb, vector)";
  const bodyOf = async (sig: string) => (await sql`SELECT prosrc FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].prosrc as string;
  const aclOf = async (sig: string) => String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].a ?? "");

  // A corpus at 032: a windowed thought with provenance, a 2-argument
  // capture, and the 3-argument form hardened the way a Supabase brain's is.
  const TEXT = "captured at 032 with a window, re-captured under 033";
  const [{ r: olderR }] = await sql`SELECT upsert_thought('the note it supersedes', '{"metadata":{}}'::jsonb, ${vec(0)}::vector) AS r`;
  const older = (olderR as { id: string }).id;
  const [{ r }] = await sql`SELECT upsert_thought(${TEXT}, ${{ metadata: {}, embedding_model: OPTS.model, supersedes: older }}::jsonb, ${vec(1)}::vector, ${chunks(2)}::jsonb) AS r`;
  const id = (r as { id: string }).id;
  await sql`SELECT upsert_thought('a two-argument capture at 032', '{"metadata":{},"actor":{"name":"before","source":"test"}}'::jsonb)`;
  const windows = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_chunks WHERE thought_id = ${id}::uuid`)[0].c);
  assert(!/ob1:capture-takes-fingerprint-lock/.test(await bodyOf(THREE)) && !/pg_advisory_xact_lock/.test(await bodyOf(TWO)), "at 032 neither capture body takes an advisory lock");
  const edit032 = await bodyOf(UT_9);
  assert(edit032.indexOf("FROM thoughts WHERE id = p_id FOR NO KEY UPDATE") < edit032.indexOf("pg_advisory_xact_lock(hashtextextended"), "…and update_thought takes its row before the fingerprint lock (018's order)");
  const [{ a: unattributed }] = await sql`SELECT actor_name AS a FROM thought_audit WHERE action = 'capture' AND thought_id = (SELECT id FROM thoughts WHERE content = 'a two-argument capture at 032')`;
  assert(unattributed === null, "…and a capture through the 2-argument form is unattributed — 005's body never read the actor");
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_capturer33') THEN CREATE ROLE ob1_upgrade_capturer33 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${THREE} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${THREE} TO ob1_upgrade_capturer33`);
  const acl = await aclOf(THREE);
  const before = await shape(sql);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, content_fingerprint, supersedes, derived_from, embedding_model, updated_at::text AS u FROM thoughts ORDER BY id`);
  const rows = await snapshot();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("033") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "033 adds no column and changes no signature — three upsert_thought overloads as before");
  assert((await snapshot()) === rows && (await windows()) === 1, "no row moved and no window went: nothing here is a backfill");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore), "…and no audit row was written");
  assert((await aclOf(THREE)) === acl && !/(^\{|,)=X\//.test(acl), `CREATE OR REPLACE under the same signature keeps the 3-argument form's ACL: PUBLIC still revoked, the role still granted (${acl})`);
  const LOCK = "PERFORM pg_advisory_xact_lock(hashtextextended(v_fingerprint, 0));";
  assert((await bodyOf(TWO)).includes(LOCK) && (await bodyOf(THREE)).includes(LOCK) && (await bodyOf(UT_9)).includes(LOCK), "both capture bodies spell the fingerprint lock as update_thought does");
  const edit = await bodyOf(UT_9);
  assert(Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'update_thought'`)[0].c) === 1 && edit.indexOf(LOCK) < edit.indexOf("FROM thoughts WHERE id = p_id FOR NO KEY UPDATE") && /ob1:unchanged-edit-not-duplicate/.test(edit),
         "…and update_thought, one function still, takes the fingerprint lock before its row read, 018's sentinel kept");
  assert(/ob1:vector-replaces-chunks/.test(await bodyOf(THREE)) && /p_payload->'derived_from'/.test(await bodyOf(THREE)) && /validate_derived_from\(/.test(await bodyOf(THREE)), "…the 3-argument body carrying 022's sentinel and 025's envelope, through 032's validate_derived_from");

  // The mirror: the paths a brain uses the day after. A same-model
  // re-capture keeps the window (022's rule, unchanged); a re-capture naming
  // provenance the row already has leaves it (025, unchanged); the 2-argument
  // form resolves and, since 033, attributes; and no lock outlives a call in
  // this database, counted while another database holds one.
  await sql`SELECT upsert_thought(${TEXT}, ${{ metadata: { k: 1 }, embedding_model: OPTS.model, supersedes: id }}::jsonb, ${vec(3)}::vector)`;
  const [row] = await sql`SELECT supersedes AS s, (metadata->>'k')::int AS k FROM thoughts WHERE id = ${id}::uuid`;
  assert((await windows()) === 1 && row.s === older && row.k === 1, "after 033 a same-model re-capture keeps the window and the pointer it already had, merging the metadata");
  const [{ r: twoR }] = await sql`SELECT upsert_thought('a two-argument capture at 033', '{"metadata":{},"actor":{"name":"after","source":"test"}}'::jsonb) AS r`;
  const [{ a: attributed }] = await sql`SELECT actor_name AS a FROM thought_audit WHERE action = 'capture' AND thought_id = ${(twoR as { id: string }).id}::uuid`;
  assert(attributed === "after", `…a capture through the 2-argument form resolves and is attributed (${attributed})`);
  const neighbour = await neighbourAdvisoryLock(sql);
  try {
    assert((await advisoryLocksHere(sql)) === 0, `…and no advisory lock is held once the calls return (${neighbour ? "counted while another database holds one" : "no lock could be planted in another database"})`);
  } finally {
    await neighbour?.release();
  }

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("033") });
  assert((await aclOf(THREE)) === acl && JSON.stringify(await shape(sql)) === JSON.stringify(after) && (await windows()) === 1, "re-applying 033 is a no-op: the ACL, the shape and the window as they were");
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_capturer33`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_capturer33`);
  await sql.close();
}

console.log("\n[13] Migration 035 onto a populated 033 — a re-capture no longer fills provenance, no capture takes the supersession lock, no row or privilege moves (SMD-1453)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "035" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const TWO = "upsert_thought(text, jsonb)";
  const THREE = "upsert_thought(text, jsonb, vector)";
  const bodyOf = async (sig: string) => (await sql`SELECT prosrc FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].prosrc as string;
  const aclOf = async (sig: string) => String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].a ?? "");
  type R = { id: string; existed?: boolean };
  const cap = async (content: string, payload: Record<string, unknown>, axis: number) =>
    (await sql`SELECT upsert_thought(${content}, ${payload}::jsonb, ${vec(axis)}::vector) AS r`)[0].r as R;
  const pointer = async (id: string) => (await sql`SELECT supersedes AS s FROM thoughts WHERE id = ${id}::uuid`)[0].s as string | null;
  const twoRowLoops = async () => Number((await sql`SELECT count(*)::int AS c FROM thoughts a JOIN thoughts b ON b.id = a.supersedes AND b.supersedes = a.id AND a.id < b.id`)[0].c);

  // A corpus at 033, with the loop 033's header states written the way it
  // could be: R with no pointer, X superseding R, R's text re-captured
  // naming X. And a first-hand thought, and a hardened 3-argument form.
  const R_TEXT = "upgrade 035: the earlier note";
  const r = await cap(R_TEXT, { metadata: {} }, 0);
  const x = await cap("upgrade 035: the later note", { metadata: {}, supersedes: r.id }, 1);
  const filled = await cap(R_TEXT, { metadata: {}, supersedes: x.id }, 0);
  assert(filled.existed === undefined && (await pointer(r.id)) === x.id && (await twoRowLoops()) === 1, "at 033 a re-capture naming supersedes fills R's NULL pointer — R → X → R, one row from the header's query — and the return has no existed");
  assert(/supersession-review/.test(await bodyOf(THREE)) && /COALESCE\(thoughts\.supersedes/.test(await bodyOf(THREE)) && !/ob1:re-capture-writes-no-provenance/.test(await bodyOf(THREE)), "…the 3-argument body takes the supersession lock, fills, and carries no 035 sentinel");
  const plain = await cap("upgrade 035: a first-hand note", { metadata: {} }, 2);
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_capturer34') THEN CREATE ROLE ob1_upgrade_capturer34 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${THREE} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${THREE} TO ob1_upgrade_capturer34`);
  const acl = await aclOf(THREE);
  const before = await shape(sql);
  const editBefore = await bodyOf(UT_9);
  const twoBefore = await bodyOf(TWO);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, content_fingerprint, supersedes, derived_from, embedding_model, updated_at::text AS u FROM thoughts ORDER BY id`);
  const rows = await snapshot();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("035") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "035 adds no column and changes no signature — three upsert_thought overloads as before");
  assert((await snapshot()) === rows && (await twoRowLoops()) === 1, "no row moved: the loop a re-capture wrote at 033 stays — nothing here is a backfill (the header says how to find and clear one)");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore), "…and no audit row was written");
  assert((await aclOf(THREE)) === acl && !/(^\{|,)=X\//.test(acl), `CREATE OR REPLACE under the same signature keeps the 3-argument form's ACL: PUBLIC still revoked, the role still granted (${acl})`);
  const three = await bodyOf(THREE);
  assert(/ob1:re-capture-writes-no-provenance/.test(three) && /ob1:capture-takes-fingerprint-lock/.test(three) && /ob1:vector-replaces-chunks/.test(three) && !/supersession-review/.test(three) && !/COALESCE\(thoughts\.(supersedes|derived_from)/.test(three),
         "…the 3-argument body carries 035's sentinel beside 022's and 033's, takes no supersession lock and fills nothing");
  assert((await bodyOf(TWO)) === twoBefore, "…the 2-argument body is byte-identical to 033's — carried, not changed");
  assert((await bodyOf(UT_9)) === editBefore && Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'update_thought'`)[0].c) === 1, "…and update_thought is untouched: one function, 033's body byte for byte");

  // The mirror: the day after. A re-capture naming supersedes over a row with
  // none fills nothing and says existed; a first capture naming one writes
  // it; the loop written at 033 is found by the header's query and cleared
  // through the envelope; no advisory lock outlives a call.
  const plainAgain = await cap("upgrade 035: a first-hand note", { metadata: { k: 1 }, supersedes: x.id }, 2);
  const [pRow] = await sql`SELECT supersedes AS s, (metadata->>'k')::int AS k FROM thoughts WHERE id = ${plain.id}::uuid`;
  assert(plainAgain.id === plain.id && plainAgain.existed === true && pRow.s === null && pRow.k === 1, "after 035 a re-capture naming supersedes over a row with none fills nothing, says existed: true, and merges the metadata as before");
  const fresh = await cap("upgrade 035: a note captured after", { metadata: {}, supersedes: plain.id }, 3);
  assert(fresh.existed === false && (await pointer(fresh.id)) === plain.id, "…a first capture naming supersedes writes it, existed: false");
  const cleared = (await sql`SELECT update_thought(${r.id}::uuid, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '{"supersedes": null}'::jsonb) AS r`)[0].r as { ok: boolean };
  assert(cleared.ok === true && (await twoRowLoops()) === 0 && (await pointer(x.id)) === r.id, "…the loop written at 033 is cleared through update_thought's envelope, X → R kept");
  const again = (await sql`SELECT update_thought(${r.id}::uuid, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${{ supersedes: x.id }}::jsonb) AS r`)[0].r as { ok: boolean; error?: string };
  assert(again.ok === false && again.error === "WOULD_CYCLE", `…and cannot be re-written by the one path left to it (${again.error})`);
  assert((await advisoryLocksHere(sql)) === 0, "…and no advisory lock is held once the calls return");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("035") });
  assert((await aclOf(THREE)) === acl && JSON.stringify(await shape(sql)) === JSON.stringify(after) && (await bodyOf(THREE)) === three, "re-applying 035 is a no-op: the ACL, the shape and the body as they were");
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_capturer34`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_capturer34`);
  await sql.close();
}

console.log("\n[14] Migration 037 onto a populated 036 — match_thoughts gains its gate; no signature, row or privilege moves; and a hand-re-applied 014's 4-argument form is dropped as 020 dropped it (SMD-1463)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "037" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const SIX = "match_thoughts(vector, float, int, jsonb, float, float)";
  const bodyOf = async (sig: string) => (await sql`SELECT prosrc FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].prosrc as string;
  const aclOf = async (sig: string) => String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].a ?? "");
  const forms = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'match_thoughts'`)[0].c);
  const answer = async (kind: string) => JSON.stringify((await sql`SELECT id FROM match_thoughts(${vec(0)}::vector, -1.0, 10, ${{ kind }}::jsonb)`).map((r: { id: string }) => r.id).sort());

  // A corpus at 035 — thirty rows of two kinds, both filters under the exact
  // threshold and the table far under the gate's floor — and a hardened
  // 6-argument form.
  for (let i = 0; i < 30; i++) {
    await sql`SELECT upsert_thought(${`upgrade 037: note ${i}`}, ${{ metadata: { kind: i % 10 === 0 ? "rare" : "common" } }}::jsonb, ${vec(i % OPTS.dim)}::vector)`;
  }
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_searcher36') THEN CREATE ROLE ob1_upgrade_searcher36 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO ob1_upgrade_searcher36`);
  const acl = await aclOf(SIX);
  const before = await shape(sql);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, content_fingerprint, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const rows = await snapshot();
  const rareBefore = await answer("rare");
  const commonBefore = await answer("common");
  assert(!/TABLESAMPLE/.test(await bodyOf(SIX)) && (await forms()) === 1, "at 035 match_thoughts has no sample before its routing count, and one form");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("037") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "037 adds no column and changes no signature — one match_thoughts, as before");
  assert((await snapshot()) === rows, "no row moved — nothing here is a backfill");
  assert((await aclOf(SIX)) === acl && !/(^\{|,)=X\//.test(acl), `CREATE OR REPLACE under the same signature keeps the hardened ACL: PUBLIC still revoked, the role still granted (${acl})`);
  const body = await bodyOf(SIX);
  assert(/TABLESAMPLE SYSTEM \(v_pct\)/.test(body) && /IF NOT v_broad THEN/.test(body) && /ob1:filter-inside-scan/.test(body), "…the body samples the heap before it counts, runs the collection only when the sample did not decide, and carries 014's sentinel");
  const [{ cfg, prorows }] = await sql`SELECT array_to_string(proconfig, ',') AS cfg, prorows FROM pg_proc WHERE oid = ${SIX}::regprocedure`;
  assert(/hnsw\.iterative_scan=relaxed_order/.test(String(cfg)) && /enable_seqscan=off/.test(String(cfg)) && Number(prorows) === 10, `…with 014's and 019's clauses carried (${cfg}; ROWS ${prorows})`);
  assert((await answer("rare")) === rareBefore && (await answer("common")) === commonBefore, "…and both filters — 3 and 27 matching rows — return exactly the rows they returned at 035");

  // The state a hand re-apply of 014 leaves — the 4-argument form back beside
  // the 6-argument one, every 4-argument call ambiguous — and what the last
  // definer applied ALONE does about it, since that is what preflight's
  // remedy and the suites' restoreShipped apply: 037 carries 020's DROP.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("014") });
  assert((await forms()) === 2, "014 re-applied by hand puts the 4-argument form back beside 037's");
  let ambiguous = "";
  try {
    await sql`SELECT count(*) FROM match_thoughts(${vec(0)}::vector, 0.0, 10, '{}'::jsonb)`;
  } catch (e) {
    ambiguous = (e as Error).message;
  }
  assert(/not unique/.test(ambiguous), `…and a 4-argument call is ambiguous (${ambiguous.split("\n")[0] || "it succeeded"})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("037") });
  assert((await forms()) === 1 && (await aclOf(SIX)) === acl && (await bodyOf(SIX)) === body,
         "re-applying 037 alone drops the 4-argument form again and leaves the 6-argument form's ACL and body as they were — the last definer restores the shipped state by itself");
  assert((await answer("rare")) === rareBefore, "…and the filtered call answers as before");
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM ob1_upgrade_searcher36`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO PUBLIC`);
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_searcher36`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_searcher36`);
  await sql.close();
}

console.log("\n[15] A kept bench corpus's ledger against the tree: a schema applied bare has none, the migrator's names only the tree's files, and a name the tree lacks is reported where the migrator would not notice it (SMD-1493)");
{
  // bench-hnsw.ts reuses a corpus kept across runs only under a schema the
  // tree vouches for: migrate.ts brings a pending file onto it and refuses a
  // drifted one, and test-support's ledgerStrangers covers the case the
  // runner cannot — a ledger from another branch's tree.
  await resetSchema(URL_, OPTS);
  const sql = new SQL({ url: URL_, max: 1 });
  assert((await ledgerStrangers(sql)) === null, "a schema applied bare (applyMigrations) has no ledger, so nothing vouches for it");
  await dropSchema(URL_);
  const fresh = await migrate();
  assert(fresh.code === 0 && /^applied \d+, skipped 0$/m.test(fresh.out), `the migrator applies the tree onto the empty database and records every file ${shown(fresh)}`);
  assert(JSON.stringify(await ledgerStrangers(sql)) === "[]", "…and its ledger names only files the tree carries");
  await sql`INSERT INTO schema_migrations (name, sha256) VALUES ('999_from_another_branch.sql', '000000000000')`;
  assert(JSON.stringify(await ledgerStrangers(sql)) === JSON.stringify(["999_from_another_branch.sql"]), "a recorded name no file carries is reported by name");
  const again = await migrate();
  assert(again.code === 0 && /^applied 0, skipped \d+$/m.test(again.out), `…which a plain run of the migrator does not notice: it skips everything and exits 0 — the blind spot SMD-1504 closes, when this assertion inverts ${shown(again)}`);
  await sql.close();
}

console.log("\n[16] Migration 038 onto a populated 037 — the gate's sample is drawn by TID range; no signature, row or privilege moves; and a hand-re-applied 014's 4-argument form is dropped as 020 dropped it (SMD-1526)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "038" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const SIX = "match_thoughts(vector, float, int, jsonb, float, float)";
  const bodyOf = async (sig: string) => (await sql`SELECT prosrc FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].prosrc as string;
  const aclOf = async (sig: string) => String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].a ?? "");
  const forms = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'match_thoughts'`)[0].c);
  const answer = async (kind: string) => JSON.stringify((await sql`SELECT id FROM match_thoughts(${vec(0)}::vector, -1.0, 10, ${{ kind }}::jsonb)`).map((r: { id: string }) => r.id).sort());

  // A corpus at 037 — thirty rows of two kinds, both filters under the exact
  // threshold and the table far under the gate's floor — and a hardened
  // 6-argument form.
  for (let i = 0; i < 30; i++) {
    await sql`SELECT upsert_thought(${`upgrade 038: note ${i}`}, ${{ metadata: { kind: i % 10 === 0 ? "rare" : "common" } }}::jsonb, ${vec(i % OPTS.dim)}::vector)`;
  }
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_searcher38') THEN CREATE ROLE ob1_upgrade_searcher38 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO ob1_upgrade_searcher38`);
  const acl = await aclOf(SIX);
  const before = await shape(sql);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, content_fingerprint, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const rows = await snapshot();
  const rareBefore = await answer("rare");
  const commonBefore = await answer("common");
  assert(/TABLESAMPLE SYSTEM \(v_pct\)/.test(await bodyOf(SIX)) && !TID_PROBE.test(await bodyOf(SIX)) && (await forms()) === 1, "at 037 match_thoughts samples through TABLESAMPLE SYSTEM, and has one form");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("038") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "038 adds no column and changes no signature — one match_thoughts, as before");
  assert((await snapshot()) === rows, "no row moved — nothing here is a backfill");
  assert((await aclOf(SIX)) === acl && !/(^\{|,)=X\//.test(acl), `CREATE OR REPLACE under the same signature keeps the hardened ACL: PUBLIC still revoked, the role still granted (${acl})`);
  const body = await bodyOf(SIX);
  assert(TID_PROBE.test(body) && !/TABLESAMPLE/.test(body) && /IF NOT v_broad THEN/.test(body) && /ob1:filter-inside-scan/.test(body), "…the body draws its sample by TID range and carries no TABLESAMPLE, runs the collection only when the sample did not decide, and carries 014's sentinel");
  const [{ cfg, prorows }] = await sql`SELECT array_to_string(proconfig, ',') AS cfg, prorows FROM pg_proc WHERE oid = ${SIX}::regprocedure`;
  assert(/hnsw\.iterative_scan=relaxed_order/.test(String(cfg)) && /enable_seqscan=off/.test(String(cfg)) && Number(prorows) === 10, `…with 014's and 019's clauses carried (${cfg}; ROWS ${prorows})`);
  assert((await answer("rare")) === rareBefore && (await answer("common")) === commonBefore, "…and both filters — 3 and 27 matching rows — return exactly the rows they returned at 037");

  // The state a hand re-apply of 014 leaves — the 4-argument form back beside
  // the 6-argument one, every 4-argument call ambiguous — and what the last
  // definer applied ALONE does about it, since that is what preflight's
  // remedy and the suites' restoreShipped apply: 038 carries 020's DROP.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("014") });
  assert((await forms()) === 2, "014 re-applied by hand puts the 4-argument form back beside 038's");
  let ambiguous = "";
  try {
    await sql`SELECT count(*) FROM match_thoughts(${vec(0)}::vector, 0.0, 10, '{}'::jsonb)`;
  } catch (e) {
    ambiguous = (e as Error).message;
  }
  assert(/not unique/.test(ambiguous), `…and a 4-argument call is ambiguous (${ambiguous.split("\n")[0] || "it succeeded"})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("038") });
  assert((await forms()) === 1 && (await aclOf(SIX)) === acl && (await bodyOf(SIX)) === body,
         "re-applying 038 alone drops the 4-argument form again and leaves the 6-argument form's ACL and body as they were — the last definer restores the shipped state by itself");
  assert((await answer("rare")) === rareBefore, "…and the filtered call answers as before");
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM ob1_upgrade_searcher38`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO PUBLIC`);
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_searcher38`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_searcher38`);
  await sql.close();
}

console.log("\n[17] Migration 039 onto a populated 038 — both HNSW indexes swapped for half precision under their names with rows in place; no signature, row or privilege moves; the walk agrees with the exact answer before and after; a re-apply rebuilds nothing, 001 re-applied leaves it, a staging index built beforehand is adopted and an invalid one is not (SMD-1501)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "039" });
  const sql = new SQL({ url: URL_, max: 1 });
  const { unitVector } = seededRandom(1501);
  const lit = () => `[${unitVector(OPTS.dim).join(",")}]`;
  const SIX = "match_thoughts(vector, float, int, jsonb, float, float)";
  const bodyOf = async (sig: string) => (await sql`SELECT prosrc FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].prosrc as string;
  const aclOf = async (sig: string) => String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].a ?? "");
  const def = async (name: string) => String((await sql`SELECT pg_get_indexdef(to_regclass(${name})) AS d`)[0].d ?? "");
  const oid = async (name: string) => (await sql`SELECT to_regclass(${name})::oid::text AS o`)[0].o as string | null;
  const validOf = async (name: string) => (await sql`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass(${name})`)[0]?.valid as boolean | undefined;
  const HALF = new RegExp(`USING hnsw \\(\\(\\(embedding\\)::halfvec\\(${OPTS.dim}\\)\\) halfvec_cosine_ops\\)$`);

  // A corpus at 038: three hundred random rows (content `row N`, the shape
  // loadChunkRows derives its rows from), a chunk row on every fifth carrying
  // its parent's vector (so the exact answer is the thoughts table's), and a
  // hardened 6-argument form.
  for (let i = 0; i < 300; i++) {
    await sql`SELECT upsert_thought(${`row ${i}`}, ${{ metadata: { kind: i % 3 === 0 ? "a" : "b" } }}::jsonb, ${lit()}::vector)`;
  }
  await loadChunkRows(sql, 5);
  await sql.unsafe(`VACUUM ANALYZE thoughts`);
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_searcher38') THEN CREATE ROLE ob1_upgrade_searcher38 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO ob1_upgrade_searcher38`);
  const acl = await aclOf(SIX);
  const before = await shape(sql);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, content_fingerprint, metadata, embedding::text AS e, updated_at::text AS u FROM thoughts ORDER BY id`);
  const rows = await snapshot();
  assert(/USING hnsw \(embedding vector_cosine_ops\)$/.test(await def("thoughts_embedding_idx")) && /USING hnsw \(embedding vector_cosine_ops\)$/.test(await def("thought_chunks_embedding_idx")),
         "at 038 both indexes are 001's and 007's, over the vector column");
  const queries = Array.from({ length: 5 }, lit);
  // Exact by construction, not by the planner's mood: with the vector index
  // present the raw-column ORDER BY has an index path, so it is kept out.
  const exact = (q: string) => sql.begin(async (tx: SQL) => {
    await tx.unsafe(`SET LOCAL enable_indexscan = off`);
    await tx.unsafe(`SET LOCAL enable_bitmapscan = off`);
    return (await tx.unsafe(`SELECT id FROM thoughts ORDER BY embedding <=> $1::vector, id LIMIT 10`, [q])).map((r: { id: string }) => r.id) as string[];
  });
  const wants: string[][] = [];
  for (const q of queries) wants.push(await exact(q));
  const overlap = async () => {
    let o = 0;
    for (const [i, q] of queries.entries()) o += (await sql.unsafe(`SELECT id FROM match_thoughts($1::vector, -1.0, 10, '{}'::jsonb)`, [q])).filter((r: { id: string }) => wants[i].includes(r.id)).length;
    return o / (queries.length * 10);
  };
  const overlapBefore = await overlap();
  assert(overlapBefore >= 0.9, `at 038 the unfiltered walk agrees with the exact top-10 on 300 rows (overlap ${overlapBefore.toFixed(2)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "039 adds no column and changes no signature — one match_thoughts, as before");
  assert((await snapshot()) === rows, "no row moved — the stored vectors are what they were (reembed.ts has nothing to do)");
  assert((await aclOf(SIX)) === acl && !/(^\{|,)=X\//.test(acl), `CREATE OR REPLACE under the same signature keeps the hardened ACL (${acl})`);
  assert(HALF.test(await def("thoughts_embedding_idx")) && HALF.test(await def("thought_chunks_embedding_idx")),
         `both indexes are HNSW over (embedding)::halfvec(${OPTS.dim}) with halfvec_cosine_ops, under their names`);
  assert((await oid("thoughts_embedding_halfvec_idx")) === null && (await oid("thought_chunks_embedding_halfvec_idx")) === null, "…and no staging index remains");
  const body = await bodyOf(SIX);
  const CAST = `embedding::halfvec(${OPTS.dim}) <=> query_embedding::halfvec(${OPTS.dim})`;
  assert(body.split(CAST).length - 1 === 4 && TID_PROBE.test(body) && /ob1:filter-inside-scan/.test(body),
         "…the body orders the four walk ORDER BYs by the cast on both sides and carries 038's gate and 014's sentinel");
  const [{ cfg, prorows }] = await sql`SELECT array_to_string(proconfig, ',') AS cfg, prorows FROM pg_proc WHERE oid = ${SIX}::regprocedure`;
  assert(/hnsw\.iterative_scan=relaxed_order/.test(String(cfg)) && /enable_seqscan=off/.test(String(cfg)) && Number(prorows) === 10, `…with 014's and 019's clauses carried (${cfg}; ROWS ${prorows})`);
  const plan = await sql.begin(async (tx: SQL) => {
    await tx.unsafe(`SET LOCAL enable_seqscan = off`);
    return (await tx.unsafe(`EXPLAIN SELECT id FROM thoughts ORDER BY ${CAST.replace("query_embedding", `'${queries[0]}'::vector`)} LIMIT 10`)).map((r: Record<string, string>) => Object.values(r)[0]).join(" ");
  });
  assert(/Index Scan using thoughts_embedding_idx/.test(plan), "…and the body's ORDER BY reaches the swapped index by its name");
  const overlapAfter = await overlap();
  assert(overlapAfter >= 0.9, `after 039 the unfiltered walk agrees with the exact top-10 on the same rows (overlap ${overlapAfter.toFixed(2)}, was ${overlapBefore.toFixed(2)})`);

  const oids = async () => JSON.stringify([await oid("thoughts_embedding_idx"), await oid("thought_chunks_embedding_idx")]);
  const kept = await oids();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });
  assert((await oids()) === kept, "re-applying 039 rebuilds nothing: both indexes keep their OIDs");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("001") });
  assert((await oids()) === kept && HALF.test(await def("thoughts_embedding_idx")), "001 re-applied by hand leaves it: CREATE INDEX IF NOT EXISTS finds the name");
  // The CONCURRENTLY path: a valid staging index built beforehand is adopted
  // (renamed, the same relation); an INVALID one — an interrupted concurrent
  // build — is dropped and a fresh one built.
  const stage = async () => {
    await sql.unsafe(`DROP INDEX thoughts_embedding_idx`);
    await sql.unsafe(`CREATE INDEX thoughts_embedding_idx ON thoughts USING hnsw (embedding vector_cosine_ops)`);
    await sql.unsafe(`CREATE INDEX thoughts_embedding_halfvec_idx ON thoughts USING hnsw ((embedding::halfvec(${OPTS.dim})) halfvec_cosine_ops)`);
    return oid("thoughts_embedding_halfvec_idx");
  };
  const staged = await stage();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });
  assert((await oid("thoughts_embedding_idx")) === staged && (await oid("thoughts_embedding_halfvec_idx")) === null, "a valid staging index built by hand is adopted under the shipped name — the same relation");
  const invalid = await stage();
  await sql.unsafe(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('thoughts_embedding_halfvec_idx')`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });
  assert(HALF.test(await def("thoughts_embedding_idx")) && (await oid("thoughts_embedding_idx")) !== invalid && (await validOf("thoughts_embedding_idx")) === true, "an INVALID staging index is dropped and a fresh one built and renamed");
  assert((await overlap()) >= 0.9, "…and the walk still agrees with the exact answer over the rebuilt index");
  // An INVALID halfvec index under the SHIPPED name — a by-hand CREATE INDEX
  // CONCURRENTLY under that name, interrupted: the planner ignores it and
  // every walk seq-scans — is not "already done"; it is rebuilt (review pass 1).
  const broken = await oid("thoughts_embedding_idx");
  await sql.unsafe(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('thoughts_embedding_idx')`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });
  assert((await oid("thoughts_embedding_idx")) !== broken && (await validOf("thoughts_embedding_idx")) === true && HALF.test(await def("thoughts_embedding_idx")),
         "an INVALID halfvec index under the shipped name is rebuilt, not kept");
  // A valid index of another shape under the staging name is refused by
  // name, never renamed into place; dropped by hand, the re-run proceeds.
  await sql.unsafe(`DROP INDEX thoughts_embedding_idx`);
  await sql.unsafe(`CREATE INDEX thoughts_embedding_idx ON thoughts USING hnsw (embedding vector_cosine_ops)`);
  await sql.unsafe(`CREATE INDEX thoughts_embedding_halfvec_idx ON thoughts USING hnsw (embedding vector_cosine_ops)`);
  let refused = "";
  try {
    await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });
  } catch (e) {
    refused = (e as Error).message;
  }
  assert(/migration 039: thoughts_embedding_halfvec_idx exists but is not an HNSW index over \(embedding::halfvec\(8\)\)/.test(refused) && !HALF.test(await def("thoughts_embedding_idx")),
         `a staging index of another shape is refused by name and nothing is renamed (${refused.split("\n")[0] || "it was adopted"})`);
  await sql.unsafe(`DROP INDEX thoughts_embedding_halfvec_idx`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });
  assert(HALF.test(await def("thoughts_embedding_idx")) && (await oid("thoughts_embedding_halfvec_idx")) === null, "…dropped by hand, the re-run builds and swaps as on a fresh table");
  // A valid index under the SHIPPED name that names halfvec but is not this
  // shape — an IVFFlat over the cast — is refused, not taken for done.
  await sql.unsafe(`DROP INDEX thoughts_embedding_idx`);
  await sql.unsafe(`CREATE INDEX thoughts_embedding_idx ON thoughts USING ivfflat ((embedding::halfvec(${OPTS.dim})) halfvec_cosine_ops) WITH (lists = 1)`);
  refused = "";
  try {
    await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });
  } catch (e) {
    refused = (e as Error).message;
  }
  assert(/migration 039: thoughts_embedding_idx exists but is not an HNSW index over \(embedding::halfvec\(8\)\)/.test(refused) && /USING ivfflat/.test(await def("thoughts_embedding_idx")),
         `an IVFFlat index over the cast under the shipped name is refused by name (${refused.split("\n")[0] || "it was kept"})`);
  await sql.unsafe(`DROP INDEX thoughts_embedding_idx`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("039") });
  assert(HALF.test(await def("thoughts_embedding_idx")), "…dropped by hand, the re-run builds the HNSW index under the name");
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM ob1_upgrade_searcher38`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO PUBLIC`);
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_searcher38`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_searcher38`);
  await sql.close();
}

console.log("\n[18] Migration 040 onto a populated 039 — match_thoughts gains jit = off and nothing else: the body byte for byte 039's, no signature, row or privilege moves, and a hand-re-applied 014's 4-argument form is dropped as 020 dropped it (SMD-1624)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "040" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const SIX = "match_thoughts(vector, float, int, jsonb, float, float)";
  const bodyOf = async (sig: string) => (await sql`SELECT prosrc FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].prosrc as string;
  const aclOf = async (sig: string) => String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].a ?? "");
  const settingsOf = async (sig: string) => String((await sql`SELECT array_to_string(proconfig, ',') AS c FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].c ?? "");
  const forms = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'match_thoughts'`)[0].c);
  const answer = async (kind: string) => JSON.stringify((await sql`SELECT id FROM match_thoughts(${vec(0)}::vector, -1.0, 10, ${{ kind }}::jsonb)`).map((r: { id: string }) => r.id).sort());

  // A corpus at 039 — thirty rows of two kinds, both filters under the exact
  // threshold and the table far under the gate's floor — and a hardened
  // 6-argument form.
  for (let i = 0; i < 30; i++) {
    await sql`SELECT upsert_thought(${`upgrade 040: note ${i}`}, ${{ metadata: { kind: i % 10 === 0 ? "rare" : "common" } }}::jsonb, ${vec(i % OPTS.dim)}::vector)`;
  }
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_searcher40') THEN CREATE ROLE ob1_upgrade_searcher40 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO ob1_upgrade_searcher40`);
  const acl = await aclOf(SIX);
  const before = await shape(sql);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, content_fingerprint, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const rows = await snapshot();
  const rareBefore = await answer("rare");
  const commonBefore = await answer("common");
  const body039 = await bodyOf(SIX);
  const settings039 = await settingsOf(SIX);
  assert(TID_PROBE.test(body039) && /enable_seqscan=off/.test(settings039) && !/jit=off/.test(settings039) && (await forms()) === 1, `at 039 match_thoughts samples by TID range, carries 014's and 019's clauses and no jit clause (${settings039}), and has one form`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("040") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "040 adds no column and changes no signature — one match_thoughts, as before");
  assert((await snapshot()) === rows, "no row moved — nothing here is a backfill");
  assert((await aclOf(SIX)) === acl && !/(^\{|,)=X\//.test(acl), `CREATE OR REPLACE under the same signature keeps the hardened ACL: PUBLIC still revoked, the role still granted (${acl})`);
  assert((await bodyOf(SIX)) === body039, "…the body is 039's byte for byte — 040 adds a SET clause and changes no statement");
  const [{ cfg, prorows }] = await sql`SELECT array_to_string(proconfig, ',') AS cfg, prorows FROM pg_proc WHERE oid = ${SIX}::regprocedure`;
  assert(/hnsw\.iterative_scan=relaxed_order/.test(String(cfg)) && /enable_seqscan=off/.test(String(cfg)) && /(^|,)jit=off(,|$)/.test(String(cfg)) && Number(prorows) === 10, `…with 014's and 019's clauses carried and jit = off beside them (${cfg}; ROWS ${prorows})`);
  assert((await answer("rare")) === rareBefore && (await answer("common")) === commonBefore, "…and both filters — 3 and 27 matching rows — return exactly the rows they returned at 039");

  // The state a hand re-apply of 014 leaves — the 4-argument form back beside
  // the 6-argument one, every 4-argument call ambiguous — and what the last
  // definer applied ALONE does about it, since that is what preflight's
  // remedy and the suites' restoreShipped apply: 040 carries 020's DROP.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("014") });
  assert((await forms()) === 2, "014 re-applied by hand puts the 4-argument form back beside 040's");
  let ambiguous = "";
  try {
    await sql`SELECT count(*) FROM match_thoughts(${vec(0)}::vector, 0.0, 10, '{}'::jsonb)`;
  } catch (e) {
    ambiguous = (e as Error).message;
  }
  assert(/not unique/.test(ambiguous), `…and a 4-argument call is ambiguous (${ambiguous.split("\n")[0] || "it succeeded"})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("040") });
  assert((await forms()) === 1 && (await aclOf(SIX)) === acl && (await bodyOf(SIX)) === body039 && /(^|,)jit=off(,|$)/.test(await settingsOf(SIX)),
         "re-applying 040 alone drops the 4-argument form again and leaves the 6-argument form's ACL, body and clauses as they were — the last definer restores the shipped state by itself");
  assert((await answer("rare")) === rareBefore, "…and the filtered call answers as before");
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM ob1_upgrade_searcher40`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO PUBLIC`);
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_searcher40`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_searcher40`);
  await sql.close();
}

console.log("\n[19] Migration 041 onto a populated 040 — match_thoughts gains enable_nestloop = on and enable_tidscan = on and nothing else: the body byte for byte 040's (039's), no signature, row or privilege moves, and a hand-re-applied 014's 4-argument form is dropped as 020 dropped it (SMD-1677, SMD-1703)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "041" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const SIX = "match_thoughts(vector, float, int, jsonb, float, float)";
  const bodyOf = async (sig: string) => (await sql`SELECT prosrc FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].prosrc as string;
  const aclOf = async (sig: string) => String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].a ?? "");
  const settingsOf = async (sig: string) => String((await sql`SELECT array_to_string(proconfig, ',') AS c FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].c ?? "");
  const forms = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'match_thoughts'`)[0].c);
  const answer = async (kind: string) => JSON.stringify((await sql`SELECT id FROM match_thoughts(${vec(0)}::vector, -1.0, 10, ${{ kind }}::jsonb)`).map((r: { id: string }) => r.id).sort());

  // A corpus at 040 — thirty rows of two kinds, both filters under the exact
  // threshold and the table far under the gate's floor — and a hardened
  // 6-argument form.
  for (let i = 0; i < 30; i++) {
    await sql`SELECT upsert_thought(${`upgrade 041: note ${i}`}, ${{ metadata: { kind: i % 10 === 0 ? "rare" : "common" } }}::jsonb, ${vec(i % OPTS.dim)}::vector)`;
  }
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_searcher41') THEN CREATE ROLE ob1_upgrade_searcher41 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO ob1_upgrade_searcher41`);
  const acl = await aclOf(SIX);
  const before = await shape(sql);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, content_fingerprint, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const rows = await snapshot();
  const rareBefore = await answer("rare");
  const commonBefore = await answer("common");
  const body040 = await bodyOf(SIX);
  const settings040 = await settingsOf(SIX);
  assert(TID_PROBE.test(body040) && /enable_seqscan=off/.test(settings040) && /(^|,)jit=off(,|$)/.test(settings040) && !/enable_nestloop/.test(settings040) && !/enable_tidscan/.test(settings040) && (await forms()) === 1, `at 040 match_thoughts samples by TID range, carries 014's, 019's and 040's clauses and no pinned path (${settings040}), and has one form`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("041") });

  const after = await shape(sql);
  assert(before.columns === after.columns && before.functions === after.functions, "041 adds no column and changes no signature — one match_thoughts, as before");
  assert((await snapshot()) === rows, "no row moved — nothing here is a backfill");
  assert((await aclOf(SIX)) === acl && !/(^\{|,)=X\//.test(acl), `CREATE OR REPLACE under the same signature keeps the hardened ACL: PUBLIC still revoked, the role still granted (${acl})`);
  assert((await bodyOf(SIX)) === body040, "…the body is 040's byte for byte — 041 adds two SET clauses and changes no statement");
  const [{ cfg, prorows }] = await sql`SELECT array_to_string(proconfig, ',') AS cfg, prorows FROM pg_proc WHERE oid = ${SIX}::regprocedure`;
  assert(/hnsw\.iterative_scan=relaxed_order/.test(String(cfg)) && /enable_seqscan=off/.test(String(cfg)) && /(^|,)jit=off(,|$)/.test(String(cfg)) && /(^|,)enable_nestloop=on(,|$)/.test(String(cfg)) && /(^|,)enable_tidscan=on(,|$)/.test(String(cfg)) && Number(prorows) === 10, `…with 014's, 019's and 040's clauses carried and the two pins beside them (${cfg}; ROWS ${prorows})`);
  assert((await answer("rare")) === rareBefore && (await answer("common")) === commonBefore, "…and both filters — 3 and 27 matching rows — return exactly the rows they returned at 040");

  // The state a hand re-apply of 014 leaves — the 4-argument form back beside
  // the 6-argument one, every 4-argument call ambiguous — and what the last
  // definer applied ALONE does about it, since that is what preflight's
  // remedy and the suites' restoreShipped apply: 041 carries 020's DROP.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("014") });
  assert((await forms()) === 2, "014 re-applied by hand puts the 4-argument form back beside 041's");
  let ambiguous = "";
  try {
    await sql`SELECT count(*) FROM match_thoughts(${vec(0)}::vector, 0.0, 10, '{}'::jsonb)`;
  } catch (e) {
    ambiguous = (e as Error).message;
  }
  assert(/not unique/.test(ambiguous), `…and a 4-argument call is ambiguous (${ambiguous.split("\n")[0] || "it succeeded"})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("041") });
  assert((await forms()) === 1 && (await aclOf(SIX)) === acl && (await bodyOf(SIX)) === body040 && /(^|,)jit=off(,|$)/.test(await settingsOf(SIX)) && /(^|,)enable_nestloop=on(,|$)/.test(await settingsOf(SIX)) && /(^|,)enable_tidscan=on(,|$)/.test(await settingsOf(SIX)),
         "re-applying 041 alone drops the 4-argument form again and leaves the 6-argument form's ACL, body and clauses as they were — the last definer restores the shipped state by itself");
  assert((await answer("rare")) === rareBefore, "…and the filtered call answers as before");
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIX} FROM ob1_upgrade_searcher41`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIX} TO PUBLIC`);
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_searcher41`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_searcher41`);
  await sql.close();
}

console.log("\n[20] Migration 043 on a schema without 034 — refused up front, naming 034 and --reapply, and applied once the table exists (SMD-1749)");
{
  // A brain with a ledger planted through 043 whose schema stops before 034:
  // a ledger ahead of its schema, damaged from outside.
  // 043's two COMMENTs would fail bare there (relation "query_log" does not
  // exist), and a plain run — the compose stack's, gating the server — would
  // stop with no remedy named; the file opens with 031's guard instead.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "034" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the043 = MIGRATIONS.find((f) => f.startsWith("043_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the043}`;
  const plain = await migrate();
  const ok = plain.code === 1 && /043_query_log_tool_comment\.sql\s+FAILED: migration 043 needs 034 \(query_log\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 043 naming 034 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the043}`)[0].c) === 0, "…records nothing");
  // The guard is the only thing between the file and the table: with 034's
  // table in place the same pending file applies and both comments land.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("034") });
  const applied = await migrate();
  assert(applied.code === 0 && /043_query_log_tool_comment\.sql\s+applied/.test(applied.out), `…and once 034's table exists the plain run applies 043 (exit ${applied.code})${applied.code === 0 ? "" : `:\n${applied.out}`}`);
  const [{ c: col }] = (await sql.unsafe(COLUMN_COMMENT_SQL, ["query_log", "tool"])) as { c: string | null }[];
  const [{ c: tbl }] = (await sql.unsafe(TABLE_COMMENT_SQL, ["query_log"])) as { c: string | null }[];
  assert(/<writer>\/<pointer>/.test(col ?? "") && /<writer>\/<pointer>/.test(tbl ?? ""), "…and both live comments name <writer>/<pointer>");
  await sql.close();
  // The ledger records 035–043 already; applying them completes the schema
  // behind it, so this section leaves a full brain as every section before it
  // did, and [21] can start from it (second and fourth review passes). Bounded
  // at the file under test, which the migrator has just applied and recorded:
  // an open-ended `>= "035"` re-applied it bare a second time (fifth pass).
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "035" && f < the043 });
}

console.log("\n[20b] Migration 046 onto a populated 044 — the audit row gains the event shape, the door moves from the blob to a column on rows already written, the append-only rule holds after the ALTER, update_thought's tenth argument crosses with its ACL, and no thought or audit row moves (SMD-1730)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "046" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const aclOf = async (sig: string) => String((await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = ${sig}::regprocedure`)[0].a ?? "");
  const cols = async (table: string) => (await sql`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table} ORDER BY 1`).map((r: { c: string }) => r.c);
  type Ev = { actor_name: string | null; source: string | null; actor_context: Record<string, unknown> | null; actor_kind?: string | null; trust?: string | null; origin?: string | null; stance?: string | null; backfilled_at?: string | null };
  // The row as whichever schema holds it: every column, read by name at call
  // time, so the same helper serves before and after the ALTER.
  const rowOf = async (id: string) => (await sql.unsafe(`SELECT ${(await cols("thought_audit")).join(", ")} FROM thought_audit WHERE thought_id = '${id}' AND action = 'capture'`))[0] as Ev;

  // A corpus at 044: a key resolved through 010; a write through a SMD-1541
  // server — the door in the blob — and one through the main server as it
  // was, its actor naming `source: "mcp"`; and a hardened 9-argument
  // update_thought.
  const laptop = (await sql`SELECT resolve_agent(${"a".repeat(64)}, 'laptop', 'write') AS r`)[0].r as { agent_id: string };
  const viaRow = (await sql`SELECT upsert_thought('upgrade 046: through a vendored door', ${{ metadata: { source: "planted" }, actor: { name: "MCP_ACCESS_KEY", via: "rest-api" } }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  const mcpRow = (await sql`SELECT upsert_thought('upgrade 046: through the main server as it was', ${{ metadata: { source: "mcp" }, actor: { name: "laptop", agent_id: laptop.agent_id, source: "mcp" } }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string };
  let ev = await rowOf(viaRow.id);
  assert(ev.actor_context?.via === "rest-api" && ev.source === "planted" && !("origin" in ev), "at 044 the door rides in actor_context.via and there is no origin column");
  ev = await rowOf(mcpRow.id);
  assert(ev.source === "mcp" && ev.actor_context === null, "…and an actor's source is written into the column over the row's own");
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_editor45') THEN CREATE ROLE ob1_upgrade_editor45 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${UT_9} FROM PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${UT_9} TO ob1_upgrade_editor45`);
  // A capturing role as 044 granted it — INSERT on thought_audit, nothing on
  // ob1_agents — is NOT granted the SELECT by the apply: that is --grant's, by
  // the convention every privilege has landed under, and preflight names it.
  // Asserted so a later hand does not put an in-file grant back (ninth
  // review pass cut one after three passes of catalog edges).
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_capturer45') THEN CREATE ROLE ob1_upgrade_capturer45 NOLOGIN; END IF; END $r$`);
  await sql.unsafe(`GRANT INSERT ON thought_audit TO ob1_upgrade_capturer45`);
  const readsAgents = async () => (await sql`SELECT has_table_privilege('ob1_upgrade_capturer45', 'ob1_agents', 'SELECT') AS p`)[0].p as boolean;
  assert((await readsAgents()) === false, "at 044 a capturing role holds no SELECT on ob1_agents — the audit trigger did not read it");
  const acl9 = await aclOf(UT_9);
  const snapshot = async () => JSON.stringify(await sql`SELECT id, content_fingerprint, metadata, embedding_model, updated_at::text AS u FROM thoughts ORDER BY id`);
  const rows = await snapshot();
  // 008's and 010's columns on every audit row, byte for byte.
  const auditSnapshot = async () => JSON.stringify(await sql`SELECT thought_id, action, source, actor_name, canonical_agent_id, author_session_id, diff, actor_context, created_at::text AS t FROM thought_audit ORDER BY created_at, thought_id`);
  const auditRows = await auditSnapshot();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const before = await cols("thought_audit");
  assert(!before.includes("actor_kind") && !(await cols("ob1_agents")).includes("kind"), "…no actor_kind on thought_audit, no kind on ob1_agents");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("046") });

  const after = await cols("thought_audit");
  assert(after.length === before.length + 8 && ["actor_kind", "trust", "origin", "stance", "cites", "valid_from", "valid_until", "backfilled_at"].every((c) => after.includes(c)) && (await cols("ob1_agents")).includes("kind"),
    "046 adds eight columns to thought_audit and kind to ob1_agents, each exactly once");
  assert((await snapshot()) === rows, "no thought moved");
  assert((await auditSnapshot()) === auditRows && Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) === Number(auditBefore), "…no audit row was added, and 008's and 010's columns on every existing row are byte for byte what they were");
  assert((await readsAgents()) === false, "…and 046 grants it to nobody: the SELECT on ob1_agents its trigger needs is ROLE_GRANTS' row since 046, --grant's to issue and preflight's to name (ninth review pass)");
  ev = await rowOf(viaRow.id);
  assert(ev.origin === "rest-api" && ev.backfilled_at != null && ev.actor_context?.via === "rest-api" && ev.actor_kind === null && ev.trust === null,
    `the file's own backfill call gives the SMD-1541 row its origin from the blob, stamped — the blob untouched, no kind: nobody has classified MCP_ACCESS_KEY (${ev.origin}, ${ev.backfilled_at})`);
  ev = await rowOf(mcpRow.id);
  assert(ev.origin === null && ev.backfilled_at == null && ev.source === "mcp" && ev.actor_kind === null, "…the main server's row names no door and is left as it was: source mcp, nothing derived, nothing stamped");
  let refused = "";
  try { await sql`UPDATE thought_audit SET action = 'update' WHERE thought_id = ${viaRow.id}::uuid`; } catch (e) { refused = (e as Error).message; }
  assert(/append-only/i.test(refused), "the append-only trigger still refuses UPDATE after the ALTER (010's lesson, [2])");
  const forms = await sql`SELECT p.pronargs AS n FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace WHERE p.proname = 'update_thought' AND ns.nspname = 'public'`;
  assert(forms.length === 1 && Number(forms[0].n) === 10, `one update_thought, of ten arguments — the 9-argument form dropped (${forms.map((f: { n: number }) => f.n).join(", ")})`);
  // 046's form is the 10-argument one — UPDATE_THOUGHT_SIGNATURE names 061's
  // eleven, which this brain, at 046, does not have (SMD-1731).
  const acl10 = await aclOf(UPDATE_THOUGHT_SIGNATURE_10);
  assert(acl10 === acl9 && !/(^\{|,)=X\//.test(acl10) && /ob1_upgrade_editor45=X\//.test(acl10), `the 9-argument form's ACL crosses the DROP onto the 10-argument one: PUBLIC still revoked, the role still granted (${acl10})`);
  const nine = (await sql`SELECT update_thought(${mcpRow.id}::uuid, NULL, ${{ k: 1 }}::jsonb, NULL, NULL, NULL, ${{ name: "laptop", agent_id: laptop.agent_id }}::jsonb, NULL, NULL) AS r`)[0].r as { ok: boolean };
  assert(nine.ok === true, "a 9-argument call — every caller before this change — still resolves, through the default");

  // The mirror: the day after. A key classified, a write through it stamps
  // the kind; the backfill called again classifies the rows already written.
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const fresh = (await sql`SELECT upsert_thought('upgrade 046: a note captured after', ${{ metadata: { source: "mcp" }, actor: { name: "laptop", agent_id: laptop.agent_id, via: "open-brain" }, event: { stance: "stated" } }}::jsonb, ${vec(2)}::vector) AS r`)[0].r as { id: string };
  ev = await rowOf(fresh.id);
  assert(ev.actor_kind === "operator" && ev.trust === "operator" && ev.origin === "open-brain" && ev.actor_context === null && ev.backfilled_at == null && ev.stance === "stated",
    "after 046 a write through a classified key stamps its kind, trust and door, and the event");
  // Two passes at once — the capture and the edit are the two rows to fill: A
  // takes one and holds its transaction open; B, started meanwhile, waits on
  // that row's lock, and when A commits re-reads it as filled and skips it
  // (READ COMMITTED; the UPDATE's WHERE is re-evaluated on the locked row), so
  // B fills the other row only and counts one — not two, and A's stamp is not
  // written over (run-it, first review pass: the first UPDATE re-stamped and
  // re-counted every row the other pass had filled).
  const passA = new SQL({ url: URL_, max: 1 });
  await passA`BEGIN`;
  const bfA = (await passA`SELECT backfill_thought_audit_events(1) AS r`)[0].r as { rows: number };
  const bPid = Number((await sql`SELECT pg_backend_pid() AS p`)[0].p);
  // .execute(): Bun runs a query when it is awaited, not when it is written — the
  // first form of this arm never had B in flight before A committed.
  const pendingB = sql`SELECT backfill_thought_audit_events() AS r`.execute();
  // B must actually be waiting on A's lock before A commits, or the arm proves
  // nothing about the re-evaluated WHERE (third review pass: a sleep alone
  // passed the same assertions when B simply ran after A). Watched from A's
  // own connection, the section's only other connection being B's. Each poll
  // clears A's view first: inside an open transaction Postgres keeps the
  // sessions and their query text as first read, only the wait columns live.
  // B's session is in A's view already, so this poll sees B's wait either
  // way; the clear keeps it from depending on that (SMD-2742).
  let waited = false;
  for (let i = 0; i < 100 && !waited; i++) {
    await passA`SELECT pg_stat_clear_snapshot()`;
    const [w] = await passA`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${bPid}`;
    waited = w?.t === "Lock";
    if (!waited) await new Promise((r) => setTimeout(r, 50));
  }
  await passA`COMMIT`;
  await passA.close();
  const bf = (await pendingB)[0].r as { rows: number; awaiting_kind: number };
  ev = await rowOf(mcpRow.id);
  const stamps = (await sql`SELECT count(DISTINCT backfilled_at)::int AS c FROM thought_audit WHERE thought_id = ${mcpRow.id}::uuid AND backfilled_at IS NOT NULL`)[0].c as number;
  assert(waited, "the second pass was seen waiting on the first's row lock before the first committed — the state the re-evaluated WHERE exists for");
  assert(bfA.rows === 1 && bf.rows === 1 && Number(stamps) === 2 && ev.actor_kind === "operator" && ev.trust === "operator" && ev.backfilled_at != null && ev.source === "mcp",
    `…and the backfill classifies the rows written before — the capture and the edit — by their agent id, stamped; two passes at once fill one row each and neither re-stamps the other's (${bfA.rows} + ${bf.rows}, ${stamps} stamp(s)); the source stays what 044 wrote`);
  assert(bf.awaiting_kind === 1, `…leaving the SMD-1541 row waiting on a kind for MCP_ACCESS_KEY (${bf.awaiting_kind})`);

  const shapeAfter = await shape(sql);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("046") });
  assert(JSON.stringify(await shape(sql)) === JSON.stringify(shapeAfter) && (await aclOf(UPDATE_THOUGHT_SIGNATURE_10)) === acl10 && ((await sql`SELECT backfill_thought_audit_events() AS r`)[0].r as { rows: number }).rows === 0,
    "re-applying 046 is a no-op: the shape and the ACL as they were, the backfill finds nothing");
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_editor45`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_editor45`);
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_capturer45`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_capturer45`);
  await sql.close();
}

console.log("\n[20c] Migration 047 on a schema without 034 — refused up front, naming 034 and --reapply, and applied once the table exists (SMD-1492)");
{
  // 047's guard is 043's ([20]) verbatim: on a brain with a ledger planted through
  // 047 whose schema stops before 034, its CREATE INDEX would fail bare (relation
  // "query_log" does not exist), and a plain run — the compose stack's, gating the
  // server — would stop with no remedy named. [20] drives 043's guard and [20b]
  // 046's; 045 and 047 carry the same guard but had no driver, so a typo in 047's
  // refusal message or a guard that failed to fire went uncaught. This drives it.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "034" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the047 = MIGRATIONS.find((f) => f.startsWith("047_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the047}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /047_query_log_logged_at_index\.sql\s+FAILED: migration 047 needs 034 \(query_log\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 047 naming 034 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the047}`)[0].c) === 0, "…047 records nothing");
  // The guard is the only thing between the file and the table: with 034..046 in
  // place the same pending file applies — the heading's second half, asserted
  // (the apply throwing was its only check before SMD-1726's boyscout pass).
  // [20e] drops and rebuilds its own brain later, so this is the file's own
  // mirror, not [21]'s fixture.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "034" });
  assert((await sql`SELECT 1 FROM pg_indexes WHERE tablename = 'query_log' AND indexname = 'query_log_logged_at_idx'`).length === 1,
    "…and applied once the table exists: 047's index is on query_log");
  await sql.close();
}

console.log("\n[20d] Migration 049 on a schema without 010 — refused up front, naming 010 and --reapply (SMD-1298)");
{
  // 049's guard is 047's ([20c]) on 010's table: its `'ob1_agent_keys'::regclass`
  // would otherwise fail bare (tenth review pass: every sibling carried the
  // guard, this file did not). Same drive: a ledger planted over a schema that
  // stops before 010, 049 alone made pending.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "010" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the049 = MIGRATIONS.find((f) => f.startsWith("049_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the049}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /049_agent_key_scope_capture\.sql\s+FAILED: migration 049 needs 010 \(ob1_agent_keys\.scope\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 049 naming 010 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the049}`)[0].c) === 0, "…049 records nothing");
  await sql.close();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "010" });
}

console.log("\n[20e] Migration 050 onto a populated 046 — every thought gains its writer's mark from the log, a planted claim is corrected, updated_at does not move, one audit row per row written, the trigger stamps every write after, and a re-apply writes nothing (SMD-1726)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "050" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const marks = async (id: string) => { const [r] = await sql`SELECT metadata->>'actor_kind' AS k, metadata->>'actor_name' AS n FROM thoughts WHERE id = ${id}::uuid`; return `${r.k ?? "-"}/${r.n ?? "-"}`; };
  // A corpus at 046: a classified key resolved through 010 writing through the
  // main server; an unclassified vendored key whose payload claims the operator's
  // mark; a raw load with no envelope. No row carries a database mark yet.
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const laptop = (await sql`SELECT resolve_agent(${"a".repeat(64)}, 'laptop', 'write') AS r`)[0].r as { agent_id: string };
  const opRow = (await sql`SELECT upsert_thought('upgrade 050: typed by the operator', ${{ metadata: { source: "mcp" }, actor: { name: "laptop", agent_id: laptop.agent_id, via: "open-brain" } }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  const claimRow = (await sql`SELECT upsert_thought('upgrade 050: an agent claiming the operator', ${{ metadata: { actor_kind: "operator", actor_name: "laptop", source: "planted" }, actor: { name: "MCP_ACCESS_KEY", via: "rest-api" } }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string };
  const RAW = "47474747-4747-4747-8747-474747474750";
  await sql.unsafe(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${RAW}', 'upgrade 050: a raw load', '{"source": "load"}'::jsonb, '${vec(2)}'::vector)`);
  assert((await marks(opRow.id)) === "-/-" && (await marks(claimRow.id)) === "operator/laptop" && (await marks(RAW)) === "-/-", "at 046 no row carries a mark the database wrote, and a payload's claim sits in metadata unchecked");
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, updated_at::text AS u, embedding_model, content_fingerprint FROM thoughts ORDER BY id`);
  const before = await stamps();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert((await sql`SELECT 1 FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND tgname = 'thoughts_stamp_actor'`).length === 0, "…and there is no stamp trigger");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("050") });

  assert((await sql`SELECT tgtype FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND tgname = 'thoughts_stamp_actor'`)[0]?.tgtype === 23, "050 adds the BEFORE INSERT OR UPDATE row trigger");
  assert((await marks(opRow.id)) === "operator/laptop", `the file's own backfill call gives the operator's row its mark from the capture's audit row, by the agent id 010 resolved (${await marks(opRow.id)})`);
  assert((await marks(claimRow.id)) === "-/MCP_ACCESS_KEY", `…corrects the planted claim to the log's writer — the vendored key's name, no kind since nobody has classified it (${await marks(claimRow.id)})`);
  assert((await marks(RAW)) === "-/-" && (await sql`SELECT metadata->>'source' AS s FROM thoughts WHERE id = ${RAW}::uuid`)[0].s === "load", "…and leaves the raw load unmarked, its own metadata kept: no audit row names a writer");
  assert((await stamps()) === before, "no thought's content, fingerprint, label or updated_at moved: a stamp is not an edit");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore) + 2, `one audit row per row written, and none for the row already agreeing (${Number(auditAfter) - Number(auditBefore)})`);
  const bfRows = await sql`SELECT thought_id, action, actor_name, origin, diff->'metadata'->'after'->>'actor_kind' AS k FROM thought_audit WHERE origin = 'backfill_thought_actors' ORDER BY thought_id`;
  assert(bfRows.length === 2 && bfRows.every((r: { action: string; actor_name: string | null }) => r.action === "update" && r.actor_name === null) && bfRows.some((r: { thought_id: string; k: string | null }) => r.thought_id === opRow.id && r.k === "operator"),
    "…each an update under the backfill's door and nobody's name, its diff the mark arriving");

  // The mirror: the day after. A write through a classified key is stamped by
  // the trigger with no backfill; the vendored key classified, the next pass
  // fills its row.
  const fresh = (await sql`SELECT upsert_thought('upgrade 050: a note captured after', ${{ metadata: { source: "mcp" }, actor: { name: "laptop", agent_id: laptop.agent_id, via: "open-brain" } }}::jsonb, ${vec(3)}::vector) AS r`)[0].r as { id: string };
  assert((await marks(fresh.id)) === "operator/laptop", "after 050 a write through a classified key is stamped as it lands");
  let bf = (await sql`SELECT backfill_thought_actors() AS r`)[0].r as { rows: number; differing: number; awaiting: number };
  assert(bf.rows === 0 && bf.differing === 0 && bf.awaiting === 1, `a pass after finds every row agreeing with the log and the vendored key's row awaiting a kind (${JSON.stringify(bf)})`);
  await sql`SELECT set_agent_kind('MCP_ACCESS_KEY', 'ingested')`;
  bf = (await sql`SELECT backfill_thought_actors() AS r`)[0].r as { rows: number; differing: number; awaiting: number };
  assert(bf.rows === 1 && bf.awaiting === 0 && (await marks(claimRow.id)) === "ingested/MCP_ACCESS_KEY", `once the key is classified the next pass fills its row (${JSON.stringify(bf)}, ${await marks(claimRow.id)})`);

  // An edit in flight: B holds update_thought's row lock (FOR NO KEY UPDATE)
  // and has not written yet; the pass must wait for B's transaction, not
  // deadlock against it (run-it, first review pass: the ALTER's SHARE ROW
  // EXCLUSIVE did not conflict with B's ROW SHARE, B's UPDATE then waited on
  // the table while the pass waited on the row, and the pass was the victim).
  const passB = new SQL({ url: URL_, max: 1 });
  await passB`BEGIN`;
  await passB`SELECT id FROM thoughts WHERE id = ${fresh.id}::uuid FOR NO KEY UPDATE`;
  const aPid = Number((await sql`SELECT pg_backend_pid() AS p`)[0].p);
  await sql.unsafe(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  await sql.unsafe(`UPDATE thoughts SET metadata = metadata - 'actor_kind' - 'actor_name' WHERE id = '${opRow.id}'`);
  await sql.unsafe(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  const pendingA = sql`SELECT backfill_thought_actors() AS r`.execute();
  let waitedOnB = false;
  for (let i = 0; i < 100 && !waitedOnB; i++) {
    await passB`SELECT pg_stat_clear_snapshot()`;  // as [20b]'s poll: the polled session (aPid, sql's one connection) is in the view already (SMD-2742)
    const [w] = await passB`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${aPid}`;
    waitedOnB = w?.t === "Lock";
    if (!waitedOnB) await new Promise((r) => setTimeout(r, 50));
  }
  const bEdit = (await passB`SELECT update_thought(${fresh.id}::uuid, 'upgrade 050: edited while a pass waited', NULL, NULL, NULL, NULL, ${{ name: "laptop", agent_id: laptop.agent_id }}::jsonb, NULL, NULL, NULL) AS r`)[0].r as { ok: boolean };
  await passB`COMMIT`;
  await passB.close();
  const passRes = (await pendingA)[0].r as { rows: number };
  assert(waitedOnB && bEdit.ok === true && passRes.rows === 1 && (await marks(opRow.id)) === "operator/laptop" && (await marks(fresh.id)) === "operator/laptop",
    `a pass meeting an edit in flight waits for it (seen waiting on a lock), the edit lands, the pass then writes its one row and neither deadlocks (${JSON.stringify(passRes)})`);
  // Two passes at once: the second waits on the first's table lock and,
  // re-checking the marks under it, writes and counts nothing the first did.
  await sql.unsafe(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  await sql.unsafe(`UPDATE thoughts SET metadata = metadata - 'actor_kind' - 'actor_name' WHERE id IN ('${opRow.id}', '${fresh.id}')`);
  await sql.unsafe(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  const passC = new SQL({ url: URL_, max: 1 });
  await passC`BEGIN`;
  const bfC = (await passC`SELECT backfill_thought_actors() AS r`)[0].r as { rows: number };
  const pendingD = sql`SELECT backfill_thought_actors() AS r`.execute();
  let waitedOnC = false;
  for (let i = 0; i < 100 && !waitedOnC; i++) {
    await passC`SELECT pg_stat_clear_snapshot()`;  // as [20b]'s poll: the polled session (aPid, sql's one connection) is in the view already (SMD-2742)
    const [w] = await passC`SELECT wait_event_type AS t FROM pg_stat_activity WHERE pid = ${aPid}`;
    waitedOnC = w?.t === "Lock";
    if (!waitedOnC) await new Promise((r) => setTimeout(r, 50));
  }
  await passC`COMMIT`;
  await passC.close();
  const bfD = (await pendingD)[0].r as { rows: number; differing: number };
  assert(waitedOnC && bfC.rows === 2 && bfD.rows === 0 && bfD.differing === 2,
    `two passes at once: the second waits, finds the first's marks under the lock and writes nothing — rows ${bfC.rows} + ${bfD.rows} (run-it, first review pass: each had reported every row)`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM thought_audit WHERE origin = 'backfill_thought_actors'`)[0].c) === 2 + 1 + 1 + 2, "…and the audit rows count what was written, once");

  const shapeAfter = await shape(sql);
  const again = await stamps();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("050") });
  assert(JSON.stringify(await shape(sql)) === JSON.stringify(shapeAfter) && (await stamps()) === again && Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) === Number(auditAfter) + 9,
    "re-applying 050 is a no-op: the shape as it was, no row moved, no audit row added beyond the nine above — the capture, the classified key's pass, three raw strips of the marks (008 records a metadata change), the edit in flight, its pass, and the two-pass arm's two");
  await sql.close();
}

console.log("\n[20f] Migration 052 on a schema without 008, and on 008's table without 046's columns — refused up front, naming the migration and --reapply, and applied once both are there (SMD-1296)");
{
  // 052's guard is 047's shape ([20c]): a brain with a ledger planted through
  // 052 whose schema stops before 008 would take the function and fail at its
  // first call with a bare "relation thought_audit does not exist"; the file
  // refuses at apply instead, naming 008 — and, on 008's table as a hand-applied
  // 008 leaves it, naming 046. A guard with no driver is prose ([20c]'s
  // lesson), so both are driven.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "008" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the052 = MIGRATIONS.find((f) => f.startsWith("052_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the052}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /052_thought_changes\.sql\s+FAILED: migration 052 needs 008 \(thought_audit\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 052 naming 008 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the052}`)[0].c) === 0, "…052 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "008" && f < "046" });
  const half = await migrate();
  assert(half.code === 1 && /052_thought_changes\.sql\s+FAILED: migration 052 needs 046 \(thought_audit\.actor_kind, origin\); this schema lacks it/.test(half.out),
    `…and on 008's table without 046's columns it names 046 (exit ${half.code})${half.code === 1 ? "" : `:\n${half.out}`}`);
  // Complete the schema (046 onward) so [21] resets a full brain, through 052 —
  // and say so: the heading promises the file applies once both are there, and
  // an apply that did not throw is not the function present.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "046" });
  assert((await sql`SELECT to_regprocedure('thought_changes(timestamptz, uuid, text, text, text[], int)') IS NOT NULL AS ok`)[0].ok === true, "…and applied once both are there: the function is present");
  await sql.close();
}

console.log("\n[20g] Migration 053 on a schema without 016, and on 016's tables without 042's — refused up front, naming the missing migration and --reapply, and applied once both are there (SMD-1867)");
{
  // 053's guard is 052's shape ([20f]): a brain with a ledger planted through
  // 053 whose schema stops before 016 would fail at source_thought's SQL body
  // — validated at CREATE — with a bare "column n.supersedes does not exist"
  // (025's column; a plpgsql body is not checked against the catalog until it
  // runs), and one through 041 at the link index with a bare "relation
  // thought_facets does not exist"; the file refuses at apply instead, naming
  // 016 — and, with 016's tables but not 042's thought_facets, naming 042. A guard
  // with no driver is prose ([20c]'s lesson), so both are driven (eighth
  // review pass: the guard had none).
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "016" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the053 = MIGRATIONS.find((f) => f.startsWith("053_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the053}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /053_thought_sources_and_links\.sql\s+FAILED: migration 053 needs 016 \(ob1_entity_edges\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 053 naming 016 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the053}`)[0].c) === 0, "…053 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "016" && f < "042" });
  const half = await migrate();
  assert(half.code === 1 && /053_thought_sources_and_links\.sql\s+FAILED: migration 053 needs 042 \(thought_facets\); this schema lacks it/.test(half.out),
    `…and with 016's tables but not 042's it names 042 (exit ${half.code})${half.code === 1 ? "" : `:\n${half.out}`}`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "042" });
  const present = (await sql`SELECT to_regclass('thought_sources') IS NOT NULL AS t, to_regprocedure('record_source_links(uuid, text, jsonb)') IS NOT NULL AS f`)[0] as { t: boolean; f: boolean };
  assert(present.t === true && present.f === true, "…and applied once both are there: the table and the writer are present");
  await sql.close();
}

console.log("\n[20h] Migration 054 on a schema without 010 — refused up front, naming 010 and --reapply (SMD-2090)");
{
  // 054's guard is 049's ([20d]): a plpgsql body is not checked against the
  // catalog at CREATE, so without it 054 would apply over a pre-010 schema and
  // fail bare at its COMMENT ON COLUMN. Same drive: a ledger planted over a
  // schema that stops before 010, 054 alone made pending.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "010" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the054 = MIGRATIONS.find((f) => f.startsWith("054_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the054}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /054_resolve_agent_stale_touch\.sql\s+FAILED: migration 054 needs 010 \(ob1_agent_keys\.last_used_at, revoked_at, scope\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 054 naming 010 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the054}`)[0].c) === 0, "…054 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "010" });
  // An apply that did not throw is not the function present ([20c]'s lesson): read 054's sentinel off the live body.
  const [body] = await sql`SELECT prosrc AS s FROM pg_proc WHERE oid = to_regprocedure('resolve_agent(text, text, text)')`;
  assert(/ob1:stale-only-touch/.test(String(body?.s ?? "")), "…and applied once 010's table is there: the live resolve_agent is 054's");
  await sql.close();
}

console.log("\n[20i] Migration 055 onto a populated brain at the file before it — every capture row written before gains its payload from the log and the row at apply, the pass writes no event and moves no row, a second pass finds nothing; and on a schema without 046 or 050 the file is refused up front, naming the migration and --reapply (SMD-2115)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "055" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const laptop = (await sql`SELECT resolve_agent(${"a".repeat(64)}, 'laptop', 'write') AS r`)[0].r as { agent_id: string };
  const actor = { name: "laptop", agent_id: laptop.agent_id, via: "open-brain" };
  // A corpus at 053, in 046's shape: a thought whose text later moved, one
  // deleted, one standing, and a backdated raw record (ingest-records' shape).
  const moved = (await sql`SELECT upsert_thought('upgrade 055: the first text', ${{ metadata: { source: "mcp" }, actor }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  await sql`SELECT update_thought(${moved.id}::uuid, 'upgrade 055: the second text', NULL, NULL, NULL, NULL, ${actor}::jsonb, NULL, NULL, NULL)`;
  const gone = (await sql`SELECT upsert_thought('upgrade 055: deleted before 055', ${{ metadata: { source: "mcp" }, actor }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string };
  await sql`SELECT delete_thought(${gone.id}::uuid, ${actor}::jsonb, false)`;
  const still = (await sql`SELECT upsert_thought('upgrade 055: still standing', ${{ metadata: { source: "mcp" }, actor }}::jsonb, ${vec(2)}::vector) AS r`)[0].r as { id: string };
  const RAW = "54545454-2054-4054-8054-000000000001";
  await sql.unsafe(`INSERT INTO thoughts (id, content, metadata, embedding, created_at) VALUES ('${RAW}', 'upgrade 055: a backdated record', '{"source": "load"}'::jsonb, '${vec(3)}'::vector, '2024-02-03T04:05:06Z')`);
  const waiting = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit WHERE action = 'capture' AND NOT COALESCE(diff ? 'content', false) AND jsonb_typeof(COALESCE(diff, '{}'::jsonb)) = 'object'`)[0].c);
  const captureOf = async (id: string) => (await sql`SELECT diff FROM thought_audit WHERE thought_id = ${id}::uuid AND action = 'capture' ORDER BY created_at, seq LIMIT 1`)[0]?.diff as Record<string, unknown> | undefined;
  assert((await waiting()) === 4 && !("content" in (await captureOf(moved.id))!) && !("created_at" in (await captureOf(RAW))!), "at 053 four capture rows carry no content, and the backdated record's event no created_at — the log alone cannot rebuild them");
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, content_fingerprint, updated_at::text AS u FROM thoughts ORDER BY id`);
  const before = await stamps();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const shapeBefore = await shape(sql);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("055") });

  assert((await waiting()) === 0, `the file's own backfill call fills every waiting capture row (${await waiting()} left)`);
  assert((await captureOf(moved.id))?.content === "upgrade 055: the first text", "…the moved thought's capture holds the text AS CAPTURED, from the update's before — not the text that stands");
  assert((await captureOf(gone.id))?.content === "upgrade 055: deleted before 055", "…the deleted thought's from its tombstone");
  assert((await captureOf(still.id))?.content === "upgrade 055: still standing" && !("created_at" in (await captureOf(still.id))!), "…the standing thought's from its row, and no created_at for a row that took now()");
  const raw = (await sql`SELECT (a.diff->>'created_at')::timestamptz = t.created_at AS same, a.diff->>'content' AS c FROM thought_audit a JOIN thoughts t ON t.id = a.thought_id WHERE a.thought_id = ${RAW}::uuid AND a.action = 'capture'`)[0] as { same: boolean; c: string };
  assert(raw.same === true && raw.c === "upgrade 055: a backdated record", "…and the backdated record's from its row, with the row's own created_at since it differs from the event's");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore) && (await stamps()) === before, "the pass is an amendment, not an event: no audit row written, no thought's content, key or updated_at moved");
  let bf = (await sql`SELECT backfill_thought_payloads() AS r`)[0].r as { rows: number; unrecoverable: number; awaiting: number };
  assert(bf.rows === 0 && bf.unrecoverable === 0 && bf.awaiting === 0, `a second pass fills nothing (${JSON.stringify(bf)})`);
  // The mirror: the day after, a capture carries its content as it lands and
  // a backdated raw insert its created_at; an edit carries the key's move.
  const fresh = (await sql`SELECT upsert_thought('upgrade 055: captured after', ${{ metadata: { source: "mcp" }, actor }}::jsonb, ${vec(4)}::vector) AS r`)[0].r as { id: string };
  assert((await captureOf(fresh.id))?.content === "upgrade 055: captured after", "after 055 a capture's event carries the content as it lands");
  const RAW2 = "54545454-2054-4054-8054-000000000002";
  await sql.unsafe(`INSERT INTO thoughts (id, content, metadata, created_at) VALUES ('${RAW2}', 'upgrade 055: backdated after', '{"source": "load"}'::jsonb, '2024-02-03T04:05:07Z')`);
  const raw2 = (await sql`SELECT (a.diff->>'created_at')::timestamptz = t.created_at AS same FROM thought_audit a JOIN thoughts t ON t.id = a.thought_id WHERE a.thought_id = ${RAW2}::uuid AND a.action = 'capture'`)[0] as { same: boolean };
  assert(raw2.same === true, "…a backdated raw insert its created_at");
  await sql`SELECT update_thought(${fresh.id}::uuid, 'upgrade 055: edited after', NULL, NULL, NULL, NULL, ${actor}::jsonb, NULL, NULL, NULL)`;
  const move = (await sql`SELECT diff->'content_fingerprint' AS k FROM thought_audit WHERE thought_id = ${fresh.id}::uuid AND action = 'update'`)[0]?.k as { before: string | null; after: string | null } | null;
  assert(typeof move?.before === "string" && typeof move?.after === "string" && move.before !== move.after, `…and an edit the key's move (${JSON.stringify(move)})`);
  // Re-apply: a no-op.
  const shapeAfter = await shape(sql), again = await stamps();
  const [{ c: auditAgain }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("055") });
  assert(JSON.stringify(await shape(sql)) === JSON.stringify(shapeAfter) && (await stamps()) === again && Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) === Number(auditAgain) && JSON.stringify(shapeAfter) !== JSON.stringify(shapeBefore),
    "re-applying 055 is a no-op: the shape as it left it (six functions and an index more than 053), no row moved, no audit row added, nothing to fill");
  await sql.close();

  // The guard, driven ([20g]'s shape): a brain with a ledger planted through
  // 055 whose schema stops before 046, then before 050.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "046" });
  await plantLedger(URL_);
  const sql2 = new SQL({ url: URL_, max: 1 });
  const the055 = MIGRATIONS.find((f) => f.startsWith("055_"))!;
  await sql2`DELETE FROM schema_migrations WHERE name = ${the055}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /055_capture_event_payload\.sql\s+FAILED: migration 055 needs 046 \(thought_audit\.actor_kind, ob1_registry_kind\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 055 naming 046 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql2`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the055}`)[0].c) === 0, "…055 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "046" && f < "050" });
  const half = await migrate();
  assert(half.code === 1 && /055_capture_event_payload\.sql\s+FAILED: migration 055 needs 050 \(thought_audit\.seq, ob1_stamp_actor\); this schema lacks it/.test(half.out),
    `…and with 046's columns but not 050's it names 050 (exit ${half.code})${half.code === 1 ? "" : `:\n${half.out}`}`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "050" && f < "055" });
  const full = await migrate();
  const present = (await sql2`SELECT to_regprocedure('backfill_thought_payloads(integer)') IS NOT NULL AS f, to_regclass('thought_audit_awaiting_payload_idx') IS NOT NULL AS i`)[0] as { f: boolean; i: boolean };
  assert(full.code === 0 && present.f === true && present.i === true, `…and applied once both are there: the backfill and the index are present (exit ${full.code})`);
  await sql2.close();
}

console.log("\n[20j] Migration 056 on a schema without 016, and on 016's tables without 053's — refused up front, naming the missing migration and --reapply, and applied once both are there (SMD-1935)");
{
  // 056's guard is 053's ([20g]): without it a schema stopping before 016
  // would fail at entity_type_gate's SQL body — validated at CREATE — with a
  // bare "function normalize_entity_name(text) does not exist", and one with
  // 016's tables but not 053's would apply, installing 053's writer body — the
  // structured-wins rule — without the table and facet kind 053 ships beside it.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "016" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the056 = MIGRATIONS.find((f) => f.startsWith("056_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the056}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /056_entity_name_gate\.sql\s+FAILED: migration 056 needs 016 \(ob1_entity_edges\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 056 naming 016 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the056}`)[0].c) === 0, "…056 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "016" && f < "053" });
  const half = await migrate();
  assert(half.code === 1 && /056_entity_name_gate\.sql\s+FAILED: migration 056 needs 053 \(thought_sources, and its record_thought_entities body\); this schema lacks it/.test(half.out),
    `…and with 016's tables but not 053's it names 053 (exit ${half.code})${half.code === 1 ? "" : `:\n${half.out}`}`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "053" });
  // An apply that did not throw is not the function present ([20c]'s lesson): read 056's sentinel off the live body.
  // 061, applied in the same run, moved the writer to seven arguments and dropped the six (SMD-1731): whichever form stands is the live body.
  const [body] = await sql`SELECT prosrc AS s FROM pg_proc WHERE oid = COALESCE(to_regprocedure('record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)'), to_regprocedure('record_thought_entities(uuid, text, jsonb, jsonb, text, uuid)'))`;
  assert(/ob1:name-gate/.test(String(body?.s ?? "")) && (await sql`SELECT to_regprocedure('apply_entity_type_gate()') IS NOT NULL AS p`)[0].p === true, "…and applied once both are there: the live writer carries 056's gate (under 061's seven-argument form) and the pass is present");
  await sql.close();
}

console.log("\n[20k] Migration 058 on a schema without 025, and on 025's pointer without 053's tables — refused up front, naming the missing migration and --reapply, and applied once both are there (SMD-2074)");
{
  // 058's bodies are SQL, validated at CREATE: without the guard a schema
  // stopping before 025 would fail at node_lifecycle() with a bare "column
  // s.supersedes does not exist", and one with 025 but not 053 at
  // node_dependencies() with "relation thought_sources does not exist".
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "025" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the058 = MIGRATIONS.find((f) => f.startsWith("058_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the058}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /058_node_state\.sql\s+FAILED: migration 058 needs 025 \(thoughts\.supersedes\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 058 naming 025 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the058}`)[0].c) === 0, "…058 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "025" && f < "053" });
  const half = await migrate();
  assert(half.code === 1 && /058_node_state\.sql\s+FAILED: migration 058 needs 053 \(thought_sources, source_thought\); this schema lacks it/.test(half.out),
    `…and with 025's pointer but not 053's tables it names 053 (exit ${half.code})${half.code === 1 ? "" : `:\n${half.out}`}`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "053" });
  // An apply that did not throw is not the function present ([20c]'s lesson): call it.
  const [probe] = await sql`SELECT to_regprocedure('node_state(uuid[])') IS NOT NULL AS p, (SELECT count(*)::int FROM node_state()) AS n, (SELECT count(*)::int FROM thoughts) AS t`;
  assert(probe.p === true && probe.n === probe.t, `…and applied once both are there: node_state() is present and reads every thought (${probe.n} of ${probe.t})`);
  await sql.close();
}

console.log("\n[20l] Migration 059 on a schema without 058, and on 058 without 045's query_log.arm — refused up front, naming the missing migration and --reapply, and applied once both are there (SMD-2255)");
{
  // 059's function body is SQL, validated at CREATE: without the guard a schema
  // stopping before 058 would fail at the wrapper with a bare "function
  // node_state(unknown) does not exist". 027 is older than every schema that
  // reaches 058, so the checks that can be reached here are 058 and 045.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "058" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the058 = MIGRATIONS.find((f) => f.startsWith("058_"))!;
  const the059 = MIGRATIONS.find((f) => f.startsWith("059_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the059}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /059_search_prefers_current\.sql\s+FAILED: migration 059 needs 058 \(node_state\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 059 naming 058 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the059}`)[0].c) === 0, "…059 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the058 });
  await sql`ALTER TABLE query_log DROP COLUMN arm`;
  const half = await migrate();
  assert(half.code === 1 && /059_search_prefers_current\.sql\s+FAILED: migration 059 needs 045 \(query_log\.arm\); this schema lacks it/.test(half.out),
    `…and with 058 but without query_log.arm it names 045 (exit ${half.code})${half.code === 1 ? "" : `:\n${half.out}`}`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "045" && f < "046" });
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "059" });
  // An apply that did not throw is not the function present ([20c]'s lesson): read its signature and the widened CHECK.
  const [probe] = await sql`SELECT to_regprocedure('search_thoughts_current(vector, text, float, int, jsonb, float, float)') IS NOT NULL AS p,
                                   pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'query_log_arm_check')) AS chk`;
  assert(probe.p === true && /'current'/.test(String(probe.chk)), `…and applied once both are there: the wrapper is present and query_log.arm admits current (${probe.chk})`);
  await sql.close();
}

console.log("\n[20m] Migration 060 onto a populated brain at the file before it — the snapshot seeded from every row holding key, model and vector and no other, no audit row written, no row moved, the writers redefined; a re-apply a no-op; refused up front without 042, 050 or 055, naming the migration and --reapply (SMD-2116)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "060" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const laptop = (await sql`SELECT resolve_agent(${"a".repeat(64)}, 'laptop', 'write') AS r`)[0].r as { agent_id: string };
  const actor = { name: "laptop", agent_id: laptop.agent_id, via: "open-brain" };
  // A corpus at 058, the file before this one: a labelled vector, an unlabelled one (021: a vector of
  // unknown model), a row without a vector, a raw row with a NULL key, and
  // one edited so its stamp differs from its clock.
  const labelled = (await sql`SELECT upsert_thought('upgrade 060: labelled', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  await sql`SELECT upsert_thought('upgrade 060: unlabelled', ${{ metadata: { source: "mcp" }, actor }}::jsonb, ${vec(1)}::vector)`;
  await sql`SELECT upsert_thought('upgrade 060: no vector', ${{ metadata: { source: "mcp" }, actor }}::jsonb)`;
  const RAW = "57575757-2057-4057-8057-000000000001";
  await sql.unsafe(`INSERT INTO thoughts (id, content, metadata, embedding, embedding_model) VALUES ('${RAW}', 'upgrade 060: raw, no key', '{"source": "load"}'::jsonb, '${vec(2)}'::vector, '${OPTS.model}')`);
  await sql.unsafe(`UPDATE thoughts SET content_fingerprint = NULL WHERE id = '${RAW}'`);
  const edited = (await sql`SELECT upsert_thought('upgrade 060: edited once', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(3)}::vector) AS r`)[0].r as { id: string };
  await sql`SELECT update_thought(${edited.id}::uuid, NULL, '{"k": 1}'::jsonb, NULL, NULL, NULL, ${actor}::jsonb, NULL, NULL, NULL)`;
  assert((await sql`SELECT to_regclass('ob1_embedding_snapshot') IS NULL AS none`)[0].none === true, "before 060 there is no snapshot table");
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, content_fingerprint, metadata, embedding::text AS e, embedding_model, updated_at::text AS u FROM thoughts ORDER BY id`);
  const before = await stamps();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const shapeBefore = await shape(sql);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("060") });

  const snap = await sql`SELECT s.content_fingerprint AS fp, s.embedding_model AS m, s.embedding::text AS e, s.dims, s.taken_at::text AS t, t.id::text AS id, COALESCE(t.updated_at, t.created_at)::text AS stamp FROM ob1_embedding_snapshot s JOIN thoughts t ON t.content_fingerprint = s.content_fingerprint ORDER BY t.id` as { fp: string; m: string; e: string; dims: number; t: string; id: string; stamp: string }[];
  assert(snap.length === 2 && snap.every((r) => r.m === OPTS.model && r.dims === OPTS.dim && r.t === r.stamp) && snap.some((r) => r.id === labelled.id && r.e === vec(0)) && snap.some((r) => r.id === edited.id && r.e === vec(3)),
    `the seed holds exactly the rows with key, model and vector — the labelled and the edited thought, each under its key with the row's stamp as taken_at — and not the unlabelled vector, the row without one or the raw row with no key (${JSON.stringify(snap.map((r) => [r.id === labelled.id ? "labelled" : r.id === edited.id ? "edited" : r.id, r.m, r.dims]))})`);
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore) && (await stamps()) === before, "the seed is a read of the rows: no audit row written, no thought's content, key, vector or updated_at moved");
  for (const [fn, sig] of [["upsert_thought", "upsert_thought(text, jsonb, vector)"], ["update_thought", "update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb)"], ["delete_thought", "delete_thought(uuid, jsonb, boolean)"]]) {
    const [body] = await sql`SELECT prosrc AS s FROM pg_proc WHERE oid = to_regprocedure(${sig})`;
    assert(/ob1:capture-appends-then-projects/.test(String(body?.s ?? "")), `${fn} is 060's body`);
  }
  const [trigBody] = await sql`SELECT prosrc AS s FROM pg_proc WHERE oid = to_regprocedure('thoughts_write_audit()')`;
  assert(/ob1:projection-checked-against-its-event/.test(String(trigBody?.s ?? "")) && /ob1:capture-event-carries-content/.test(String(trigBody?.s ?? "")), "the audit trigger is 060's check, carrying 055's sentinel");
  // The mirror: the day after, a capture is an event first and its row the
  // projection; an identical re-capture writes nothing; the snapshot follows.
  const fresh = (await sql`SELECT upsert_thought('upgrade 060: captured after', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(4)}::vector) AS r`)[0].r as { id: string };
  const [freshEv] = await sql`SELECT count(*)::int AS c, min(diff->>'content') AS content FROM thought_audit WHERE thought_id = ${fresh.id}::uuid`;
  const [freshRow] = await sql`SELECT content, updated_at = created_at AS same FROM thoughts WHERE id = ${fresh.id}::uuid`;
  assert(Number(freshEv.c) === 1 && freshEv.content === "upgrade 060: captured after" && freshRow.content === freshEv.content && freshRow.same === true && Number((await sql`SELECT count(*)::int AS c FROM ob1_embedding_snapshot WHERE embedding_model = ${OPTS.model}`)[0].c) === 3,
    "after 060 a capture's event carries the content, the row is its image and the snapshot gains the vector");
  const [{ u: stampBefore }] = await sql`SELECT updated_at::text AS u FROM thoughts WHERE id = ${fresh.id}::uuid`;
  await sql`SELECT upsert_thought('upgrade 060: captured after', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(4)}::vector)`;
  const [{ u: stampAfter }] = await sql`SELECT updated_at::text AS u FROM thoughts WHERE id = ${fresh.id}::uuid`;
  assert(stampAfter === stampBefore && Number((await sql`SELECT count(*)::int AS c FROM thought_audit WHERE thought_id = ${fresh.id}::uuid`)[0].c) === 1, "…and an identical re-capture writes no event and moves no updated_at (the accepted delta)");
  // Re-apply: a no-op — the seed's ON CONFLICT DO NOTHING keeps the trigger's rows.
  const shapeAfter = await shape(sql), again = await stamps();
  const snapAfter = JSON.stringify(await sql`SELECT content_fingerprint, embedding_model, embedding::text AS e, taken_at::text AS t FROM ob1_embedding_snapshot ORDER BY 1, 2`);
  const [{ c: auditAgain }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("060") });
  assert(JSON.stringify(await shape(sql)) === JSON.stringify(shapeAfter) && (await stamps()) === again && Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) === Number(auditAgain)
    && JSON.stringify(await sql`SELECT content_fingerprint, embedding_model, embedding::text AS e, taken_at::text AS t FROM ob1_embedding_snapshot ORDER BY 1, 2`) === snapAfter && JSON.stringify(shapeAfter) !== JSON.stringify(shapeBefore),
    "re-applying 060 is a no-op: the shape as it left it (four functions and a table more than 058), no row moved, no audit row added, no snapshot row re-seeded");
  await sql.close();

  // The guard, driven ([20g]'s shape): a brain with a ledger planted through
  // 060 whose schema stops before 042, then before 050, then before 055.
  for (const [stop, needs] of [["042", "migration 060 needs 042 \\(delete_thought\\(uuid, jsonb, boolean\\), thoughts_guard_citation_sources\\); this schema lacks it"], ["050", "migration 060 needs 050 \\(ob1_stamp_actor, thought_audit\\.seq\\); this schema lacks it"], ["055", "migration 060 needs 055 \\(ob1_thought_diff, ob1_append_thought_event, ob1_actor_stamp, ob1_actor_stamp_kept\\); this schema lacks it"]] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    await plantLedger(URL_);
    const sql2 = new SQL({ url: URL_, max: 1 });
    const the060 = MIGRATIONS.find((f) => f.startsWith("060_"))!;
    await sql2`DELETE FROM schema_migrations WHERE name = ${the060}`;
    const plain = await migrate();
    const ok = plain.code === 1 && new RegExp(`060_append_then_project\\.sql\\s+FAILED: ${needs}`).test(plain.out) &&
      /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
    assert(ok, `a plain run fails at 060 naming ${stop} and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
    assert(Number((await sql2`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the060}`)[0].c) === 0, `…060 records nothing without ${stop}`);
    await sql2.close();
  }
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "055" });
  const sql3 = new SQL({ url: URL_, max: 1 });
  const [present] = await sql3`SELECT to_regprocedure('ob1_project_thought_event(uuid, vector, text, boolean)') IS NOT NULL AS p, to_regprocedure('ob1_refresh_thought_vector(uuid, vector, text)') IS NOT NULL AS r, to_regclass('ob1_embedding_snapshot') IS NOT NULL AS s`;
  assert(present.p === true && present.r === true && present.s === true, "…and applied once every prerequisite is there: the projector, the refresh and the snapshot are present");
  await sql3.close();
}

console.log("\n[20n] Migration 061 onto a populated brain at the file before it — every artifact standing gains its lineage row, marked legacy, at the thought's current fingerprint: the vectors (a raw row's NULL key hashed again), the chunk set, the extraction under each key, the proposals (the judge key parsed where it has 029's shape); no audit row written, no row moved, three arities moved under their own DROP; a re-apply a no-op; refused up front without 013, 029, 056 or 060, naming the migration and --reapply (SMD-1731)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "061" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const laptop = (await sql`SELECT resolve_agent(${"a".repeat(64)}, 'laptop', 'write') AS r`)[0].r as { agent_id: string };
  const actor = { name: "laptop", agent_id: laptop.agent_id, via: "open-brain" };
  // A corpus at 060, the file before this one: a labelled vector, an
  // unlabelled one, a row without a vector, a raw row with a NULL key, a
  // windowed thought, an extraction under two keys, two proposals — one under
  // a judge key of another shape.
  const labelled = (await sql`SELECT upsert_thought('upgrade 061: labelled', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  const unlabelled = (await sql`SELECT upsert_thought('upgrade 061: unlabelled', ${{ metadata: { source: "mcp" }, actor }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  await sql`SELECT upsert_thought('upgrade 061: no vector', ${{ metadata: { source: "mcp" }, actor }}::jsonb)`;
  const RAW = "57575757-2061-4061-8061-000000000001";
  await sql.unsafe(`INSERT INTO thoughts (id, content, metadata, embedding, embedding_model) VALUES ('${RAW}', 'upgrade 061: raw, no key', '{"source": "load"}'::jsonb, '${vec(2)}'::vector, '${OPTS.model}')`);
  await sql.unsafe(`UPDATE thoughts SET content_fingerprint = NULL WHERE id = '${RAW}'`);
  const windowed = (await sql`SELECT upsert_thought('upgrade 061: windowed', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(3)}::vector, ${[{ content: "w1", embedding: vec(3) }, { content: "w2", embedding: vec(4) }]}::jsonb) AS r`)[0].r as { id: string; fingerprint: string };
  const e1 = (await sql`SELECT record_thought_entities(${labelled.id}::uuid, 'extract:m@p2', '[{"name": "Alice", "type": "person", "confidence": 0.9}]'::jsonb, '[]'::jsonb, NULL, ${laptop.agent_id}::uuid) AS r`)[0].r as { ok: boolean };
  const e2 = (await sql`SELECT record_thought_entities(${labelled.id}::uuid, 'source:test', '[{"name": "Open Brain", "type": "project", "confidence": 1}]'::jsonb, '[]'::jsonb, NULL, NULL) AS r`)[0].r as { ok: boolean };
  assert(e1.ok === true && e2.ok === true, "the corpus at 060 carries an extraction under two keys");
  const p1 = (await sql`SELECT record_supersession_proposal(${labelled.id}::uuid, ${unlabelled.id}::uuid, 'newer_supersedes_older', 0.9, 'because', 0.8, 'consolidate:judge@p3', ${laptop.agent_id}::uuid) AS id`)[0].id as string;
  const p2 = (await sql`SELECT record_supersession_proposal(${labelled.id}::uuid, ${windowed.id}::uuid, 'conflict_undirected', 0.6, NULL, 0.7, 'test:1731') AS id`)[0].id as string;
  assert((await sql`SELECT to_regclass('derivations') IS NULL AS none`)[0].none === true, "before 061 there is no lineage table");
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, content_fingerprint, metadata, embedding::text AS e, embedding_model, updated_at::text AS u FROM thoughts ORDER BY id`);
  const before = await stamps();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const shapeBefore = await shape(sql);
  const [arities] = await sql`SELECT (SELECT pronargs FROM pg_proc WHERE proname = 'update_thought') AS u, (SELECT pronargs FROM pg_proc WHERE proname = 'record_thought_entities') AS e, (SELECT pronargs FROM pg_proc WHERE proname = 'record_supersession_proposal') AS p`;
  assert(Number(arities.u) === 10 && Number(arities.e) === 6 && Number(arities.p) === 10, "at 060 the three producers stand at ten, six and ten arguments");
  // db/reembed.ts on this brain refuses naming 061 and the plain run through
  // it — not 046, which this brain has (cold read, first review pass: the
  // refusal named 061 and told the operator to apply through 046).
  const status060 = await runScript(["bun", join(HERE, "reembed.ts"), "--url", URL_, "--status"], { env: MIGRATOR_ENV, cwd: HERE });
  const out060 = status060.out.replace(/\x1b\[[0-9;]*m/g, "");
  assert(status060.code === 0 && /a run would refuse: update_thought predates migration 061/.test(out060) && /eleven-argument update_thought/.test(out060) && /every file through 061, in order/.test(out060) && !/through 046/.test(out060),
         `reembed.ts --status on a brain at 060 names 061 as the missing file and the plain run through it as the remedy (exit ${status060.code}: ${out060.split("\n").find((l) => /would refuse/.test(l))?.trim().slice(0, 200)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("061") });

  type L = { kind: string; artifact: string; by: string; fps: string[]; recipe: Record<string, unknown>; at: string; agent: string | null };
  const rows = (await sql`SELECT artifact_kind AS kind, artifact_id::text AS artifact, produced_by AS by, input_fingerprints AS fps, recipe, produced_at::text AS at, canonical_agent_id::text AS agent FROM derivations ORDER BY artifact_kind, artifact_id, produced_by`) as L[];
  const of = (kind: string, artifact?: string) => rows.filter((r) => r.kind === kind && (artifact === undefined || r.artifact === artifact));
  assert(rows.length === 9 && rows.every((r) => r.recipe.legacy === true) && rows.every((r) => r.fps.every((f) => typeof f === "string" && f.length > 0)),
    `nine rows, every one legacy, no NULL fingerprint (${rows.map((r) => r.kind).join(",")})`);
  const rawFp = (await sql`SELECT content_fingerprint_of('upgrade 061: raw, no key') AS f`)[0].f as string;
  assert(of("vector").length === 4 && of("vector", RAW)[0]?.fps[0] === rawFp && of("vector", unlabelled.id)[0]?.recipe.model === undefined && of("vector", labelled.id)[0]?.recipe.model === OPTS.model && of("vector").every((r) => r.recipe.dims === OPTS.dim && r.by === "thoughts_record_vector_lineage" && r.recipe.deterministic === true),
    "four vector rows — the raw row's NULL key hashed again, the unlabelled row's model absent, every width the column's — under the trigger's name; the row without a vector has none");
  assert(of("chunks").length === 1 && of("chunks")[0].artifact === windowed.id && of("chunks")[0].recipe.count === 2 && of("chunks")[0].recipe.model === OPTS.model && of("chunks")[0].by === "capture", "one chunks row for the windowed thought: the set's size, the parent's label");
  assert(of("entities").map((r) => r.by).join() === "extract:m@p2,source:test" && of("entities").every((r) => r.fps[0] === labelled.fingerprint) && of("entities")[0].recipe.deterministic === false && of("entities")[1].recipe.deterministic === true && of("entities")[0].agent === laptop.agent_id,
    "two entities rows, one per key, at the thought's current fingerprint — the extraction non-deterministic, the structured pass deterministic — the agent carried from the mentions");
  const pj = of("proposal", p1)[0], pt = of("proposal", p2)[0];
  assert(pj !== undefined && pj.recipe.model === "judge" && pj.recipe.prompt_version === 3 && pj.fps.length === 2 && pj.agent === laptop.agent_id && pt !== undefined && !("model" in pt.recipe) && !("prompt_version" in pt.recipe) && pt.recipe.key === "test:1731",
    "two proposal rows: the judge key parsed into model and prompt version where it has 029's shape, the key alone where it has not");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore) && (await stamps()) === before, "the backfill is a read of the artifacts: no audit row written, no thought moved");
  const [after] = await sql`SELECT (SELECT pronargs FROM pg_proc WHERE proname = 'update_thought') AS u, (SELECT count(*)::int FROM pg_proc WHERE proname = 'update_thought') AS un, (SELECT pronargs FROM pg_proc WHERE proname = 'record_thought_entities') AS e, (SELECT count(*)::int FROM pg_proc WHERE proname = 'record_thought_entities') AS en, (SELECT pronargs FROM pg_proc WHERE proname = 'record_supersession_proposal') AS p, (SELECT count(*)::int FROM pg_proc WHERE proname = 'record_supersession_proposal') AS pn`;
  assert(Number(after.u) === 11 && Number(after.un) === 1 && Number(after.e) === 7 && Number(after.en) === 1 && Number(after.p) === 11 && Number(after.pn) === 1, "…and the three producers stand alone at eleven, seven and eleven arguments — the older forms dropped");
  for (const [fn, sig] of [["upsert_thought", "upsert_thought(text, jsonb, vector)"], ["update_thought", UPDATE_THOUGHT_SIGNATURE], ["record_thought_entities", "record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)"], ["record_supersession_proposal", "record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text, jsonb)"]]) {
    const [body] = await sql`SELECT prosrc AS s FROM pg_proc WHERE oid = to_regprocedure(${sig})`;
    assert(/ob1:derivation-recorded-with-its-artifact/.test(String(body?.s ?? "")), `${fn} is 061's body`);
  }
  // The mirror: the day after, a capture with a vector records its row live,
  // not marked legacy; a re-apply re-seeds nothing and moves no produced_at.
  const fresh = (await sql`SELECT upsert_thought('upgrade 061: captured after', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(5)}::vector) AS r`)[0].r as { id: string };
  const freshRows = (await sql`SELECT artifact_kind AS kind, recipe FROM derivations WHERE artifact_id = ${fresh.id}::uuid`) as { kind: string; recipe: Record<string, unknown> }[];
  assert(freshRows.length === 1 && freshRows[0].kind === "vector" && freshRows[0].recipe.legacy === undefined, "after 061 a capture's vector row is written live, not marked legacy");
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_kind, artifact_id, produced_by, produced_at::text AS at, recipe FROM derivations ORDER BY 1, 2, 3`);
  const shapeAfter = await shape(sql), again = await stamps(), lineageAfter = await lineage();
  const [{ c: auditAgain }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("061") });
  assert(JSON.stringify(await shape(sql)) === JSON.stringify(shapeAfter) && (await stamps()) === again && Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) === Number(auditAgain) && (await lineage()) === lineageAfter && JSON.stringify(shapeAfter) !== JSON.stringify(shapeBefore),
    "re-applying 061 is a no-op: the shape as it left it (a table and five functions more than 060), no row moved, no audit row added, no lineage row re-seeded or moved");
  await sql.close();

  // The guard, driven ([20g]'s shape): a brain with a ledger planted through
  // 061 whose schema stops before 013, then 029, then 056, then 060.
  for (const [stop, needs] of [["013", "migration 061 needs 013 \\(thought_chunks\\.context, the 4-argument upsert_thought's context arm\\); this schema lacks it"], ["029", "migration 061 needs 029 \\(supersession_proposals\\); this schema lacks it"], ["056", "migration 061 needs 056 \\(entity_type_gate, record_thought_entities' body\\); this schema lacks it"], ["060", "migration 061 needs 060 \\(ob1_refresh_thought_vector, ob1_embedding_snapshot\\); this schema lacks it"]] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    await plantLedger(URL_);
    const sql2 = new SQL({ url: URL_, max: 1 });
    const the061 = MIGRATIONS.find((f) => f.startsWith("061_"))!;
    await sql2`DELETE FROM schema_migrations WHERE name = ${the061}`;
    const plain = await migrate();
    const ok = plain.code === 1 && new RegExp(`061_derivations\\.sql\\s+FAILED: ${needs}`).test(plain.out) &&
      /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
    assert(ok, `a plain run fails at 061 naming ${stop} and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
    assert(Number((await sql2`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the061}`)[0].c) === 0, `…061 records nothing without ${stop}`);
    await sql2.close();
  }
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "060" });
  const sql3 = new SQL({ url: URL_, max: 1 });
  const [present] = await sql3`SELECT to_regclass('derivations') IS NOT NULL AS t, to_regprocedure('ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)') IS NOT NULL AS w, to_regprocedure('record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)') IS NOT NULL AS e`;
  assert(present.t === true && present.w === true && present.e === true, "…and applied once every prerequisite is there: the table, the writer and the seven-argument extraction writer are present");
  await sql3.close();
}

console.log("\n[20o] Migration 063 onto a populated brain at the file before it — the mark's two columns land NULL on every row, 029's status CHECK admits stale, the writer, the candidate filter and the proposal writer are 063's; a rebuild acts on the corpus as it stands (an orphan row deleted, a stale extraction and vector handed on, a stale proposal set stale); a re-apply is a no-op; refused by name without 016, 029, 060 or 061 (SMD-1732)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "063" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  // A corpus at 062: an older and a newer thought sharing Alice, a pending
  // proposal on the pair, a window set on the newer (raw, as PGlite's suite
  // plants it) whose windows a raw delete then removes — an orphan lineage
  // row — and a raw text move on the newer: its extraction, its vector and
  // the proposal stale by fingerprint.
  const older = (await sql`SELECT upsert_thought('upgrade 063: the older note', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  await sql`UPDATE thoughts SET created_at = now() - interval '3 days' WHERE id = ${older.id}::uuid`;
  const newer = (await sql`SELECT upsert_thought('upgrade 063: the newer note', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  for (const id of [older.id, newer.id]) {
    const e = (await sql`SELECT record_thought_entities(${id}::uuid, 'extract:m@p2', '[{"name": "Alice", "type": "person", "confidence": 0.9}]'::jsonb, '[]'::jsonb, NULL, NULL) AS r`)[0].r as { ok: boolean };
    assert(e.ok === true, "the corpus at 062 carries an extraction on each thought");
  }
  const pid = (await sql`SELECT record_supersession_proposal(${older.id}::uuid, ${newer.id}::uuid, 'newer_supersedes_older', 0.9, 'because', 0.8, 'consolidate:judge@p3') AS id`)[0].id as string;
  await sql`INSERT INTO thought_chunks (thought_id, chunk_index, content, embedding) VALUES (${newer.id}::uuid, 0, 'w', ${vec(1)}::vector)`;
  await sql`SELECT ob1_record_derivation('chunks', ${newer.id}::uuid, ARRAY[${newer.id}::uuid], ARRAY[${newer.fingerprint}::text], 'capture', '{"deterministic": true, "count": 1}'::jsonb)`;
  await sql`DELETE FROM thought_chunks WHERE thought_id = ${newer.id}::uuid`;
  await sql`UPDATE thoughts SET content = 'upgrade 063: the newer note, rewritten', content_fingerprint = content_fingerprint_of('upgrade 063: the newer note, rewritten') WHERE id = ${newer.id}::uuid`;
  const [pre] = await sql`SELECT to_regprocedure('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)') IS NULL AS none,
                                 (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'derivations' AND column_name IN ('stale_since', 'stale_reason')) AS cols,
                                 (SELECT count(*)::int FROM derivations) AS rows`;
  assert(pre.none === true && Number(pre.cols) === 0 && Number(pre.rows) === 6, `before 063 there is no rebuild and no mark, and six lineage rows stand — two vectors, two extractions, a proposal, the orphaned chunks row (${pre.rows})`);
  let refusedStale = "";
  try { await sql`UPDATE supersession_proposals SET status = 'stale' WHERE id = ${pid}::uuid`; } catch (e) { refusedStale = (e as Error).message; }
  assert(/check constraint/.test(refusedStale), "at 062 the status CHECK refuses stale");
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, content_fingerprint, metadata, embedding::text AS e, embedding_model, updated_at::text AS u FROM thoughts ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT id, artifact_kind, artifact_id, produced_by, produced_at::text AS at, recipe, input_fingerprints FROM derivations ORDER BY 1`);
  const before = await stamps(), lineageBefore = await lineage();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("063") });

  const [post] = await sql`SELECT (SELECT count(*)::int FROM derivations WHERE stale_since IS NOT NULL OR stale_reason IS NOT NULL) AS marked,
                                  (SELECT count(*)::int FROM derivations) AS rows,
                                  to_regprocedure('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)') IS NOT NULL AS rb,
                                  to_regprocedure('derivation_descendants(uuid, int, int)') IS NOT NULL AS walk,
                                  (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('consolidation_candidates(uuid, int, float)')) LIKE '%p.status <> ''stale''%' AS cands,
                                  (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text, jsonb)')) LIKE '%WHERE supersession_proposals.status = ''stale''%' AS writer,
                                  (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)')) LIKE '%ob1:rerun-clears-the-mark%' AS mark,
                                  (SELECT count(*)::int FROM pg_constraint WHERE conrelid = 'supersession_proposals'::regclass AND conname IN ('supersession_proposals_status_check', 'supersession_proposals_unreviewed_check')) AS checks`;
  assert(Number(post.marked) === 0 && Number(post.rows) === Number(pre.rows) && post.rb === true && post.walk === true && post.cands === true && post.writer === true && post.mark === true && Number(post.checks) === 2,
    "063 lands: the two columns NULL on every row, no row added or removed, the walk and the primitive present, the three bodies redefined, the two named CHECKs in place");
  assert(Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) === Number(auditBefore) && (await stamps()) === before && (await lineage()) === lineageBefore, "the file is DDL alone: no audit row, no thought moved, no lineage row moved");
  // The rebuild on the corpus as it stands: the orphan chunks row deleted,
  // the stale extraction handed on under its own key (ob1_config records no
  // extraction key on this brain), the stale vector to the reembed pool under the model 006
  // recorded, the pending proposal set stale and the pair requeued.
  const r = (await sql`SELECT rebuild_derived(${newer.id}::uuid, 'upgrade') AS r`)[0].r as { ok: boolean; deleted: number; enqueued: number; marked: number; rebuilt: number; pools: string[]; current: number };
  const claims = (await sql`SELECT work_type AS w FROM thought_work_claims WHERE thought_id = ${newer.id}::uuid AND status = 'pending' ORDER BY 1`).map((c: { w: string }) => c.w).join();
  assert(r.ok === true && r.deleted === 1 && r.enqueued === 3 && r.rebuilt === 0 && r.marked === 2 && r.current === 0 && claims === `consolidate:judge@p3,extract:m@p2,reembed:${OPTS.model}@${OPTS.dim}`
      && (await sql`SELECT status FROM supersession_proposals WHERE id = ${pid}::uuid`)[0].status === "stale",
    `a rebuild the day after: the orphan row deleted, the extraction, the vector and the pair handed to three pools, the proposal stale (${JSON.stringify(r)}; claims ${claims})`);
  // A re-apply is a no-op: the same shape, no row moved, the marks kept.
  const checks = async () => JSON.stringify(await sql`SELECT conname, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'supersession_proposals'::regclass AND contype = 'c' ORDER BY conname`);
  const shapeAfter = await shape(sql), again = await stamps(), lineageAfter = await lineage(), checksAfter = await checks();
  const marksAfter = JSON.stringify(await sql`SELECT id, stale_since::text AS s, stale_reason AS r FROM derivations ORDER BY 1`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("063") });
  assert(JSON.stringify(await shape(sql)) === JSON.stringify(shapeAfter) && (await stamps()) === again && (await lineage()) === lineageAfter && JSON.stringify(await sql`SELECT id, stale_since::text AS s, stale_reason AS r FROM derivations ORDER BY 1`) === marksAfter
      && (await checks()) === checksAfter && /'stale'/.test(checksAfter)
      && (await sql`SELECT status FROM supersession_proposals WHERE id = ${pid}::uuid`)[0].status === "stale",
    "re-applying 063 is a no-op: the shape as it left it, the proposal CHECKs as it wrote them (dropped and re-added by the same definitions), no row moved, the marks and the stale status kept");
  await sql.close();

  // The guard, driven ([20g]'s shape): a brain with a ledger planted through
  // 063 whose schema stops before 016, then 029, then 060, then 061.
  for (const [stop, needs] of [
    ["016", "migration 063 needs 016 \\(requeue_thought_work, the entity tables\\); this schema lacks it"],
    ["029", "migration 063 needs 029 \\(supersession_proposals, consolidation_candidates\\); this schema lacks it"],
    ["060", "migration 063 needs 060 \\(ob1_refresh_thought_vector, ob1_embedding_snapshot\\); this schema lacks it"],
    ["061", "migration 063 needs 061 \\(derivations, ob1_record_derivation, the 11-argument record_supersession_proposal\\); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    await plantLedger(URL_);
    const sql2 = new SQL({ url: URL_, max: 1 });
    const the063 = MIGRATIONS.find((f) => f.startsWith("063_"))!;
    await sql2`DELETE FROM schema_migrations WHERE name = ${the063}`;
    const plain = await migrate();
    const ok = plain.code === 1 && new RegExp(`063_rebuild_derived\\.sql\\s+FAILED: ${needs}`).test(plain.out) &&
      /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
    assert(ok, `a plain run fails at 063 naming ${stop} and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
    assert(Number((await sql2`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the063}`)[0].c) === 0, `…063 records nothing without ${stop}`);
    await sql2.close();
  }
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "061" });
  const sql3 = new SQL({ url: URL_, max: 1 });
  const [present] = await sql3`SELECT to_regprocedure('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)') IS NOT NULL AS rb, (SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'derivations' AND column_name IN ('stale_since', 'stale_reason')) AS cols`;
  assert(present.rb === true && Number(present.cols) === 2, "…and applied once every prerequisite is there: the primitive and the mark's columns are present");
  await sql3.close();
}

console.log("\n[20p] Migration 064 onto a populated brain at the file before it — the three tables and the store's functions added, 061's kind CHECK widened and its writer redefined on its own body, no audit row written, no row moved, no lineage row moved; a page written the day after is a thought with its render; a re-apply a no-op; refused up front without 025, 032, 060 or 061, naming the migration and --reapply (SMD-1812)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "064" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const laptop = (await sql`SELECT resolve_agent(${"a".repeat(64)}, 'laptop', 'write') AS r`)[0].r as { agent_id: string };
  const actor = { name: "laptop", agent_id: laptop.agent_id, via: "open-brain" };
  // A corpus at 063: two thoughts with vectors (each with a vector lineage row).
  const a = (await sql`SELECT upsert_thought('upgrade 064: evidence a', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  await sql`SELECT upsert_thought('upgrade 064: evidence b', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(1)}::vector)`;
  // metadata.trust left out: the re-apply below applies the files after 064
  // as pending, and 073's backfill stamps trust onto these rows on its first
  // apply — 073's own move, held by [20x], not 064's.
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, content_fingerprint, metadata - 'trust' AS metadata, embedding::text AS e, embedding_model, derived_from, updated_at::text AS u FROM thoughts ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_kind, artifact_id, produced_by, produced_at::text AS at, recipe FROM derivations ORDER BY 1, 2, 3`);
  const before = await stamps(), lineageBefore = await lineage();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  const [pre] = await sql`SELECT to_regclass('pages') IS NULL AS no_pages, pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'derivations_artifact_kind_check')) AS chk`;
  assert(pre.no_pages === true && !/'section'/.test(String(pre.chk)), "before 064 there is no page store and the lineage kinds are 061's five");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("064") });

  const [post] = await sql`SELECT to_regclass('pages') IS NOT NULL AS pages, to_regclass('page_sections') IS NOT NULL AS sections, to_regclass('page_section_revisions') IS NOT NULL AS revisions,
                                  pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'derivations_artifact_kind_check')) AS chk,
                                  (SELECT count(*)::int FROM pg_proc WHERE proname IN ('upsert_page', 'write_page_section', 'accept_page_section', 'release_page_section', 'lock_page_section', 'delete_page_section', 'render_page', 'page_sections_as_of')) AS fns,
                                  (SELECT count(*)::int FROM pg_proc WHERE proname = 'ob1_record_derivation') AS writers,
                                  (SELECT prosrc LIKE '%''section''%' FROM pg_proc WHERE proname = 'ob1_record_derivation') AS widened`;
  assert(post.pages === true && post.sections === true && post.revisions === true && /'section'/.test(String(post.chk)) && Number(post.fns) === 8 && Number(post.writers) === 1 && post.widened === true,
    "…and after: the three tables, the eight functions, the kind CHECK carrying section, one ob1_record_derivation admitting it");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore) && (await stamps()) === before && (await lineage()) === lineageBefore, "the file is additive: no audit row written, no thought moved, no lineage row moved");
  assert(Number((await sql`SELECT count(*)::int AS c FROM pages`)[0].c) === 0, "no seed row: core ships no fixture page");

  // The day after: a page is a thought whose content is its render, its
  // generated section's lineage recorded live.
  const pg = (await sql`SELECT upsert_page('upgrade-064', 'Upgrade 064', 'topic', '{}'::jsonb, 'alice') AS r`)[0].r as { page_id: string; created: boolean };
  const sec = (await sql`SELECT write_page_section(${pg.page_id}::uuid, 'body', 'Written after the upgrade.', 'generated', 'Body', '{"model": "stub"}'::jsonb, ${sql.array([a.id], "TEXT")}::uuid[], 10, 'gen') AS r`)[0].r as { section_id: string; action: string };
  const [th] = await sql`SELECT content, derived_from, embedding IS NULL AS novec, metadata->>'source' AS source FROM thoughts WHERE id = ${pg.page_id}::uuid`;
  const [ln] = await sql`SELECT input_fingerprints AS fps, recipe FROM derivations WHERE artifact_kind = 'section' AND artifact_id = ${sec.section_id}::uuid`;
  assert(pg.created === true && sec.action === "created" && th.content === "# Upgrade 064\n\n## Body\n\nWritten after the upgrade." && JSON.stringify(th.derived_from) === JSON.stringify([a.id]) && th.novec === true && th.source === "pages" && (ln.fps as string[]).join() === a.fingerprint && (ln.recipe as { deterministic: boolean }).deterministic === false,
    "a page written after the upgrade is a thought holding its render and its evidence, its generated section's lineage recorded at the evidence's fingerprint");
  // A re-apply moves nothing.
  const stampsAfter = await stamps(), lineageAfter = await lineage();
  const [{ c: revsBefore }] = await sql`SELECT count(*)::int AS c FROM page_section_revisions`;
  const re = await migrate("--reapply");
  const [{ c: revsAfter }] = await sql`SELECT count(*)::int AS c FROM page_section_revisions`;
  assert(re.code === 0 && (await stamps()) === stampsAfter && (await lineage()) === lineageAfter && Number(revsAfter) === Number(revsBefore) && Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'write_page_section'`)[0].c) === 1,
    `a re-apply is a no-op: no thought, lineage row or revision moved, one write_page_section (exit ${re.code})`);
  await sql.close();

  // The guard, driven ([20n]'s shape): a brain with a ledger planted through
  // 064 whose schema stops before 025, then 032, then 060, then 061, then 063.
  for (const [stop, needs] of [["025", "migration 064 needs 025 \\(thoughts\\.derived_from\\); this schema lacks it"], ["032", "migration 064 needs 032 \\(validate_derived_from, update_thought's provenance envelope\\); this schema lacks it"], ["060", "migration 064 needs 060 \\(ob1_project_thought_event, the write functions that append then project\\); this schema lacks it"], ["061", "migration 064 needs 061 \\(derivations, ob1_record_derivation, ob1_actor_agent_id\\); this schema lacks it"], ["063", "migration 064 needs 063 \\(derivations\\.stale_since, the rebuild's mark ob1_record_derivation clears\\); this schema lacks it"]] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    await plantLedger(URL_);
    const sql2 = new SQL({ url: URL_, max: 1 });
    const the064 = MIGRATIONS.find((f) => f.startsWith("064_"))!;
    await sql2`DELETE FROM schema_migrations WHERE name = ${the064}`;
    const plain = await migrate();
    const ok = plain.code === 1 && new RegExp(`064_pages\\.sql\\s+FAILED: ${needs}`).test(plain.out) &&
      /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
    assert(ok, `a plain run fails at 064 naming ${stop} and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
    assert(Number((await sql2`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the064}`)[0].c) === 0, `…064 records nothing without ${stop}`);
    await sql2.close();
  }
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "061" });
  const sql3 = new SQL({ url: URL_, max: 1 });
  const [present] = await sql3`SELECT to_regclass('pages') IS NOT NULL AS t, to_regprocedure('write_page_section(uuid, text, text, text, text, jsonb, uuid[], integer, text)') IS NOT NULL AS w`;
  assert(present.t === true && present.w === true, "…and applied once every prerequisite is there: the table and the guard are present");
  await sql3.close();
}

console.log("\n[20q] Migration 065 on a schema without 016, and on 016's tables without 056's — refused up front, naming the missing migration and --reapply, and applied once both are there (SMD-2300)");
{
  // 065's guard is 056's shape ([20j]): it redefines entity_type_gate (whose SQL
  // body reads normalize_entity_name, 016) and re-runs apply_entity_type_gate
  // (056), so a schema stopping before 016 would fail at the CREATE with a bare
  // "function normalize_entity_name(text) does not exist", and one with 016's
  // tables but not 056's at the pass with a bare "apply_entity_type_gate() does
  // not exist".
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "016" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the065 = MIGRATIONS.find((f) => f.startsWith("065_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the065}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /065_identifier_allowlist\.sql\s+FAILED: migration 065 needs 016 \(ob1_entities\) and 056 \(entity_type_gate, apply_entity_type_gate\); this schema lacks 016/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 065 naming 016 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the065}`)[0].c) === 0, "…065 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "016" && f < "056" });
  const half = await migrate();
  assert(half.code === 1 && /065_identifier_allowlist\.sql\s+FAILED: migration 065 needs 056 \(entity_type_gate, apply_entity_type_gate\); this schema lacks them/.test(half.out),
    `…and with 016's tables but not 056's it names 056 (exit ${half.code})${half.code === 1 ? "" : `:\n${half.out}`}`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "056" });
  const [body] = await sql`SELECT prosrc AS s FROM pg_proc WHERE oid = 'entity_type_gate(text, text)'::regprocedure`;
  assert(/SMD-2300/.test(String(body?.s ?? "")) && String(body?.s ?? "").includes("[A-Za-z]{2,}-[0-9]{3,}"), "…and applied once both are there: the live entity_type_gate carries 065's good-shape allowlist (the three-or-more-digit ticket shape)");
}

console.log("\n[20r] Migration 066 onto a populated brain at the file before it — the candidate filter redefined on 063's body, no audit row written, no row moved, no lineage row moved; a page re-embedded and extracted at 064 listed its own evidence as a candidate before the file and lists the unrelated note alone after it; a re-apply a no-op; refused by name without 025, 029 or 063 (SMD-2292)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "066" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const SIG = "consolidation_candidates(uuid, int, float)";
  // A corpus at 064: the evidence E and an unrelated note D on E's axis, ten
  // days old, both mentioning Alice; a page generated from E, re-embedded
  // through the 11-argument update_thought and extracted — the state
  // SMD-2292 measured.
  const e = (await sql`SELECT upsert_thought('upgrade 066: the evidence', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  const d = (await sql`SELECT upsert_thought('upgrade 066: an unrelated note', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  await sql`UPDATE thoughts SET created_at = now() - interval '10 days' WHERE id IN (${e.id}::uuid, ${d.id}::uuid)`;
  // A second evidence thought, e2: the page cites both, and a proposal on
  // (e2, page) is planted under 063's body before the file — the row 066
  // leaves standing (second review pass: "left as it stands" was unpinned).
  const e2 = (await sql`SELECT upsert_thought('upgrade 066: the second evidence', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  // A third, e3, whose proposal is set stale raw (063's status; the table's
  // one trigger is 061's lineage drop) — under 063's body a stale pair is
  // re-found, the consequence measured before the file; and the table is
  // read whole beside stamps(), so "no row moves" is pinned for every row,
  // not the pending one alone (run-it, third review pass: an auto-reject of
  // stale rows survived this suite).
  const e3 = (await sql`SELECT upsert_thought('upgrade 066: the third evidence', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  await sql`UPDATE thoughts SET created_at = now() - interval '10 days' WHERE id IN (${e2.id}::uuid, ${e3.id}::uuid)`;
  const pg = (await sql`SELECT upsert_page('upgrade-066', 'Upgrade 066', 'topic', '{}'::jsonb, 'alice') AS r`)[0].r as { page_id: string };
  const sec = (await sql`SELECT write_page_section(${pg.page_id}::uuid, 'body', 'Generated from the evidence.', 'generated', 'Body', '{"model": "stub"}'::jsonb, ${sql.array([e.id, e2.id, e3.id], "TEXT")}::uuid[], 10, 'gen') AS r`)[0].r as { action: string };
  const [{ content }] = await sql`SELECT content FROM thoughts WHERE id = ${pg.page_id}::uuid`;
  const re = (await sql`SELECT update_thought(${pg.page_id}::uuid, ${content}::text, NULL::jsonb, ${vec(0)}::vector, NULL::jsonb, NULL::timestamptz, ${actor}::jsonb, ${OPTS.model}::text, NULL::jsonb, NULL::jsonb, NULL::jsonb) AS r`)[0].r as { ok: boolean };
  const extracted: boolean[] = [];
  for (const id of [e.id, e2.id, e3.id, d.id, pg.page_id])
    extracted.push(((await sql`SELECT record_thought_entities(${id}::uuid, 'extract:m@p2', '[{"name": "Alice", "type": "person", "confidence": 0.9}]'::jsonb, '[]'::jsonb, NULL, NULL) AS r`)[0].r as { ok: boolean }).ok);
  assert(extracted.length === 5 && extracted.every((ok) => ok === true), `the corpus at 064 carries an extraction on each of the five thoughts (${extracted.join()})`);
  const pid = (await sql`SELECT record_supersession_proposal(${e2.id}::uuid, ${pg.page_id}::uuid, 'newer_supersedes_older', 0.9, 'a page over its evidence, judged at 064', 0.99, 'consolidate:judge@p3') AS id`)[0].id as string;
  const proposalRow = async () => JSON.stringify((await sql`SELECT status, verdict, judge_key, judged_at::text AS j, reviewed_at::text AS r, older_id, newer_id FROM supersession_proposals WHERE id = ${pid}::uuid`)[0]);
  const proposalBefore = await proposalRow();
  const pid3 = (await sql`SELECT record_supersession_proposal(${e3.id}::uuid, ${pg.page_id}::uuid, 'newer_supersedes_older', 0.9, 'a page over its third evidence, judged at 064', 0.99, 'consolidate:judge@p3') AS id`)[0].id as string;
  await sql`UPDATE supersession_proposals SET status = 'stale' WHERE id = ${pid3}::uuid`;
  const proposals = async () => JSON.stringify(await sql`SELECT id, older_id, newer_id, status, reviewed_at::text AS r, review_note FROM supersession_proposals ORDER BY id`);
  const proposalsBefore = await proposals();
  assert(typeof pid === "string" && /"status":"pending"/.test(proposalBefore) && typeof pid3 === "string" && (await sql`SELECT status FROM supersession_proposals WHERE id = ${pid3}::uuid`)[0].status === "stale",
    "…and a proposal that the page supersedes its second evidence stands pending, recorded under 063's body, and one on its third evidence stands stale");
  const cands = async (): Promise<string> => (await sql`SELECT older_id::text AS o FROM consolidation_candidates(${pg.page_id}::uuid, 5, 0) ORDER BY 1`).map((r: { o: string }) => r.o).join();
  const excludes = async () => (await sql`SELECT prosrc LIKE '%ob1:lineage-excludes-the-pair%' AS x, (SELECT count(*)::int FROM pg_proc WHERE proname = 'consolidation_candidates') AS n FROM pg_proc WHERE oid = to_regprocedure(${SIG})`)[0] as { x: boolean; n: number };
  const pre = await excludes();
  const name = (o: string) => (o === e.id ? "E" : o === d.id ? "D" : o === e2.id ? "E2" : o === e3.id ? "E3" : o);
  assert(sec.action === "created" && re.ok === true && pre.x === false && Number(pre.n) === 1 && (await cands()) === [d.id, e.id, e3.id].sort().join(),
    `before 066 the page's candidates are its own evidence, the unrelated note and the third evidence whose pair is stale (063 re-finds it) — the pairs SMD-2292 measured — and not the second evidence, whose pending proposal holds the pair (029's rule) (${(await cands()).split(",").map(name).join()})`);
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, content_fingerprint, metadata, embedding::text AS e, embedding_model, derived_from, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_kind, artifact_id, produced_by, produced_at::text AS at, recipe FROM derivations ORDER BY 1, 2, 3`);
  const before = await stamps(), lineageBefore = await lineage();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("066") });

  const post = await excludes();
  assert(post.x === true && Number(post.n) === 1 && (await cands()) === d.id, "…and after: one consolidation_candidates carrying the rule, and the page's candidates are the unrelated note alone");
  assert((await proposalRow()) === proposalBefore && (await proposals()) === proposalsBefore, "…and the proposals planted on the lineage pairs stand as they were — the pending one unreviewed with the same verdict and key, the stale one stale, the table whole: the file writes no verdict (SMD-2313 will flag them)");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore) && (await stamps()) === before && (await lineage()) === lineageBefore, "the file is DDL alone: no audit row written, no thought moved, no lineage row moved");
  // The other direction, on a real server: the page moved older than its
  // evidence (a created_at set by hand), E never lists it while D does. After
  // the DDL-alone read: the raw UPDATE moves updated_at through 001's
  // trigger, so the created_at is put back and the re-apply's stamps are
  // taken after it (run-it, first review pass: the condition's drop survived
  // this suite).
  const [{ c0 }] = await sql`SELECT created_at::text AS c0 FROM thoughts WHERE id = ${pg.page_id}::uuid`;
  await sql`UPDATE thoughts SET created_at = now() - interval '20 days' WHERE id = ${pg.page_id}::uuid`;
  const listsPage = async (id: string) => (await sql`SELECT 1 FROM consolidation_candidates(${id}::uuid, 5, 0) WHERE older_id = ${pg.page_id}::uuid`).length === 1;
  assert((await listsPage(e.id)) === false && (await listsPage(d.id)) === true, "…and the older page is never a candidate of the evidence it names, while it is one of the note it does not");
  await sql`UPDATE thoughts SET created_at = ${c0}::timestamptz WHERE id = ${pg.page_id}::uuid`;
  // A re-apply moves nothing. The ledger first: the suite's applier writes
  // none, and the migrator's first run would create schema_migrations — a
  // shape move that is the ledger's, not the file's (run-it, the build; a
  // brain has its ledger). The files after 066 first too: the planted ledger
  // records EVERY file in the tree as applied, so a --reapply over a schema stopped
  // at 066 would apply a later file for real and move the shape — the
  // ledger's claim, not the file's (SMD-2297's 067 was the first such file;
  // caught when it landed beside this leg). Each condition named on failure:
  // a bundled assertion said only "no".
  await applyMigrations(URL_, { ...OPTS, only: (f) => f > "066" });
  await plantLedger(URL_);
  const shapeAfter = await shape(sql), stampsAfter = await stamps(), proposalsAfter = await proposals();
  const re2 = await migrate("--reapply");
  const firstDiff = (a: string, b: string) => { const x = JSON.parse(a) as Record<string, unknown>[], y = JSON.parse(b) as Record<string, unknown>[]; for (let i = 0; i < Math.max(x.length, y.length); i++) for (const k of new Set([...Object.keys(x[i] ?? {}), ...Object.keys(y[i] ?? {})])) if (JSON.stringify(x[i]?.[k]) !== JSON.stringify(y[i]?.[k])) return `row ${i} ${k}: ${JSON.stringify(x[i]?.[k])} -> ${JSON.stringify(y[i]?.[k])}`; return ""; };
  const stampsRe = await stamps();
  const failed = [re2.code !== 0 && `exit ${re2.code}`, JSON.stringify(await shape(sql)) !== JSON.stringify(shapeAfter) && "shape moved", stampsRe !== stampsAfter && `a thought moved (${firstDiff(stampsAfter, stampsRe)})`, (await proposals()) !== proposalsAfter && "a proposal moved", (await excludes()).x !== true && "the rule gone", (await cands()) !== d.id && `candidates ${await cands()}`].filter(Boolean);
  assert(failed.length === 0, `a re-apply is a no-op: the shape as it left it, no thought moved, the rule standing (${failed.join("; ") || "exit 0"})`);
  await sql.close();

  // The guard, driven ([20p]'s shape): a brain with a ledger planted through
  // 066 whose schema stops before 025, then 029, then 063.
  for (const [stop, needs] of [
    ["025", "migration 066 needs 025 \\(thoughts\\.derived_from\\); this schema lacks it"],
    ["029", "migration 066 needs 029 \\(supersession_proposals, consolidation_candidates\\); this schema lacks it"],
    ["063", "migration 066 needs 063 \\(the stale proposal status this body reads\\); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    await plantLedger(URL_);
    const sql2 = new SQL({ url: URL_, max: 1 });
    const the066 = MIGRATIONS.find((f) => f.startsWith("066_"))!;
    await sql2`DELETE FROM schema_migrations WHERE name = ${the066}`;
    const plain = await migrate();
    const ok = plain.code === 1 && new RegExp(`066_lineage_excludes_candidates\\.sql\\s+FAILED: ${needs}`).test(plain.out) &&
      /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
    assert(ok, `a plain run fails at 066 naming ${stop} and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
    assert(Number((await sql2`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the066}`)[0].c) === 0, `…066 records nothing without ${stop}`);
    await sql2.close();
  }
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "063" });
  const sql3 = new SQL({ url: URL_, max: 1 });
  const [present] = await sql3`SELECT prosrc LIKE '%ob1:lineage-excludes-the-pair%' AS x FROM pg_proc WHERE oid = to_regprocedure(${SIG})`;
  assert(present.x === true, "…and applied once every prerequisite is there: the body carries the rule");
  await sql3.close();
}

console.log("\n[20s] Migration 067 onto a populated brain at 063 — settle_supersession_proposal lands, rebuild_derived is 067's, the status column's and the table's comments name it; a proposal the pass settled (its note carrying the marker) goes stale again on a text move while a person's rejection is kept; a re-apply is a no-op; refused by name without 036, 061 or 063 (SMD-2297)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "067" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const MARKER = "settled by the pass:";
  const JUDGE = "consolidate:judge@p3";
  const status = async (id: string) => (await sql`SELECT status, reviewed_at::text AS at, review_note AS note FROM supersession_proposals WHERE id = ${id}::uuid`)[0] as { status: string; at: string | null; note: string | null };
  // A corpus at 063: an older thought and two newer ones sharing Alice, a
  // proposal on each pair, both rejected through review_supersession_proposal
  // — one with the note 067's pass writes (what a pass at 063 could only have
  // done by hand), one with a person's.
  const older = (await sql`SELECT upsert_thought('upgrade 067: the older note', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  await sql`UPDATE thoughts SET created_at = now() - interval '3 days' WHERE id = ${older.id}::uuid`;
  const settledNewer = (await sql`SELECT upsert_thought('upgrade 067: the newer note the pass settled', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  const personNewer = (await sql`SELECT upsert_thought('upgrade 067: the newer note a person rejected', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(2)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  for (const id of [older.id, settledNewer.id, personNewer.id]) {
    const e = (await sql`SELECT record_thought_entities(${id}::uuid, 'extract:m@p2', '[{"name": "Alice", "type": "person", "confidence": 0.9}]'::jsonb, '[]'::jsonb, NULL, NULL) AS r`)[0].r as { ok: boolean };
    assert(e.ok === true, "the corpus at 063 carries an extraction on each thought");
  }
  const pSettled = (await sql`SELECT record_supersession_proposal(${older.id}::uuid, ${settledNewer.id}::uuid, 'newer_supersedes_older', 0.9, 'because', 0.8, ${JUDGE}) AS id`)[0].id as string;
  const pPerson = (await sql`SELECT record_supersession_proposal(${older.id}::uuid, ${personNewer.id}::uuid, 'newer_supersedes_older', 0.9, 'because', 0.8, ${JUDGE}) AS id`)[0].id as string;
  const passNote = `${MARKER} judged again after a text moved — unrelated at ${JUDGE}`;
  for (const [id, note] of [[pSettled, passNote], [pPerson, "no: the operator read both"]] as const) {
    const r = (await sql`SELECT review_supersession_proposal(${id}::uuid, 'reject', ${note}::text, NULL, ${actor}::jsonb, false) AS r`)[0].r as { ok: boolean };
    assert(r.ok === true, "each proposal is rejected at 063");
  }
  const [pre] = await sql`SELECT to_regprocedure('settle_supersession_proposal(uuid, text, jsonb, text, text, text, jsonb, uuid)') IS NULL AS none,
                                 (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)')) LIKE '%ob1:pass-settled-is-the-pass-to-reopen%' AS reopens,
                                 col_description('supersession_proposals'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'supersession_proposals'::regclass AND attname = 'status')) LIKE '%067%' AS named`;
  assert(pre.none === true && pre.reopens === false && pre.named === false, "before 067 there is no settle function, rebuild_derived keeps every rejected row, and the status comment is 063's");
  // 063's rule, shown: a text move under the pass-noted rejection keeps it.
  await sql`UPDATE thoughts SET content = 'upgrade 067: the newer note the pass settled, rewritten', content_fingerprint = content_fingerprint_of('upgrade 067: the newer note the pass settled, rewritten') WHERE id = ${settledNewer.id}::uuid`;
  const at063 = (await sql`SELECT rebuild_derived(${settledNewer.id}::uuid, 'upgrade at 063') AS r`)[0].r as { ok: boolean; kept: number; stale_proposals: number };
  assert(at063.ok === true && at063.kept === 1 && at063.stale_proposals === 0 && (await status(pSettled)).status === "rejected", `at 063 the pass-noted rejection is kept as any decision (${JSON.stringify(at063)})`);
  await sql`DELETE FROM thought_work_claims WHERE thought_id = ${settledNewer.id}::uuid`;
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, content_fingerprint, metadata, embedding::text AS e, embedding_model, updated_at::text AS u FROM thoughts ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT id, artifact_kind, artifact_id, produced_by, produced_at::text AS at, recipe, input_fingerprints, stale_since::text AS s, stale_reason AS r FROM derivations ORDER BY 1`);
  const rows = async () => JSON.stringify(await sql`SELECT id, status, reviewed_at::text AS at, review_note, judge_key FROM supersession_proposals ORDER BY id`);
  const before = await stamps(), lineageBefore = await lineage(), rowsBefore = await rows();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("067") });

  const [post] = await sql`SELECT to_regprocedure('settle_supersession_proposal(uuid, text, jsonb, text, text, text, jsonb, uuid)') IS NOT NULL AS settle,
                                  (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)')) LIKE '%ob1:pass-settled-is-the-pass-to-reopen%' AS reopens,
                                  (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)')) LIKE '%ob1:rebuild-acts-on-a-held-frontier%' AS frontier,
                                  col_description('supersession_proposals'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'supersession_proposals'::regclass AND attname = 'status')) LIKE '%067%' AS named,
                                  obj_description('supersession_proposals'::regclass, 'pg_class') LIKE '%067%' AS table_named,
                                  obj_description(to_regprocedure('rebuild_derived(uuid, text, boolean, text[], boolean, boolean)'), 'pg_proc') LIKE '%067%' AS fn_named,
                                  (SELECT count(*)::int FROM pg_proc WHERE proname = 'rebuild_derived') AS forms`;
  assert(post.settle === true && post.reopens === true && post.frontier === true && post.named === true && post.table_named === true && post.fn_named === true && Number(post.forms) === 1,
    "067 lands: the settle function present, rebuild_derived redefined in one form carrying both sentinels, the three comments naming 067");
  assert(Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) === Number(auditBefore) && (await stamps()) === before && (await lineage()) === lineageBefore && (await rows()) === rowsBefore, "the file is DDL alone: no audit row, no thought, lineage row or proposal moved");
  // 067's rule: the pass-noted rejection is reopened by the move it kept at
  // 063 — stale, unreviewed, the note cleared, the pair requeued — while a
  // person's rejection is kept.
  const reopened = (await sql`SELECT rebuild_derived(${settledNewer.id}::uuid, 'upgrade') AS r`)[0].r as { ok: boolean; kept: number; stale_proposals: number };
  const s1 = await status(pSettled);
  assert(reopened.ok === true && reopened.stale_proposals === 1 && reopened.kept === 0 && s1.status === "stale" && s1.at === null && s1.note === null
      && (await sql`SELECT count(*)::int AS c FROM thought_work_claims WHERE thought_id = ${settledNewer.id}::uuid AND work_type = ${JUDGE} AND status = 'pending'`)[0].c === 1,
    `the day after: the same move reopens the pass-settled row — stale, unreviewed, no note, the pair requeued under the judge's key (${JSON.stringify(reopened)}; ${JSON.stringify(s1)})`);
  await sql`UPDATE thoughts SET content = 'upgrade 067: the newer note a person rejected, rewritten', content_fingerprint = content_fingerprint_of('upgrade 067: the newer note a person rejected, rewritten') WHERE id = ${personNewer.id}::uuid`;
  const kept = (await sql`SELECT rebuild_derived(${personNewer.id}::uuid, 'upgrade') AS r`)[0].r as { ok: boolean; kept: number; stale_proposals: number };
  assert(kept.ok === true && kept.kept === 1 && kept.stale_proposals === 0 && (await status(pPerson)).status === "rejected", `…and a person's rejection is kept (${JSON.stringify(kept)})`);
  // The settle, as the pass calls it: rejected with the marker, the lineage row at the texts judged under the settling key.
  const settledFp = (await sql`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = ${settledNewer.id}::uuid`)[0].f as string;
  const settled = (await sql`SELECT settle_supersession_proposal(${pSettled}::uuid, ${passNote}::text, ${actor}::jsonb, 'consolidate:judge@p4', ${older.fingerprint}::text, ${settledFp}::text, '{"deterministic": false, "settled": "unrelated"}'::jsonb) AS r`)[0].r as { ok: boolean; settled?: boolean };
  const s2 = await status(pSettled);
  const lin = (await sql`SELECT produced_by AS by, input_fingerprints AS fps FROM derivations WHERE artifact_kind = 'proposal' AND artifact_id = ${pSettled}::uuid`) as { by: string; fps: string[] }[];
  assert(settled.ok === true && settled.settled === true && s2.status === "rejected" && s2.note === passNote && lin.length === 1 && lin[0].by === "consolidate:judge@p4" && lin[0].fps.join() === `${older.fingerprint},${settledFp}`,
    `the settle rejects the stale row with the marker and rewrites its lineage row at the texts judged under the settling key (${JSON.stringify(lin)})`);
  // A re-apply is a no-op.
  const shapeAfter = await shape(sql), again = await stamps(), lineageAfter = await lineage(), rowsAfter = await rows();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("067") });
  assert(JSON.stringify(await shape(sql)) === JSON.stringify(shapeAfter) && (await stamps()) === again && (await lineage()) === lineageAfter && (await rows()) === rowsAfter,
    "re-applying 067 is a no-op: the shape as it left it, no thought, lineage row or proposal moved");
  await sql.close();

  // The guard, driven ([20g]'s shape): a brain with a ledger planted through
  // 067 whose schema stops before 036, then 061, then 063.
  for (const [stop, needs] of [
    ["036", "migration 067 needs 036 \\(review_supersession_proposal\\) and 061 \\(ob1_record_derivation\\); this schema lacks them"],
    ["061", "migration 067 needs 036 \\(review_supersession_proposal\\) and 061 \\(ob1_record_derivation\\); this schema lacks them"],
    ["063", "migration 067 needs 063 \\(rebuild_derived, the mark's columns, the stale proposal status\\); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    await plantLedger(URL_);
    const sql2 = new SQL({ url: URL_, max: 1 });
    const the067 = MIGRATIONS.find((f) => f.startsWith("067_"))!;
    await sql2`DELETE FROM schema_migrations WHERE name = ${the067}`;
    const plain = await migrate();
    const ok = plain.code === 1 && new RegExp(`067_pass_settles_stale\\.sql\\s+FAILED: ${needs}`).test(plain.out) &&
      /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
    assert(ok, `a plain run fails at 067 naming ${stop} and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
    assert(Number((await sql2`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the067}`)[0].c) === 0, `…067 records nothing without ${stop}`);
    await sql2.close();
  }
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "063" });
  const sql3 = new SQL({ url: URL_, max: 1 });
  const [present] = await sql3`SELECT to_regprocedure('settle_supersession_proposal(uuid, text, jsonb, text, text, text, jsonb, uuid)') IS NOT NULL AS settle`;
  assert(present.settle === true, "…and applied once every prerequisite is there: the settle function is present");
  await sql3.close();
}

console.log("\n[20t] Migration 068 on a schema without 058 — refused up front, naming 058 and --reapply; applied over a brain with tickets and pointers, node_state() reads what 058's did and the seed leaves no drift (SMD-2256)");
{
  // 068's bodies are SQL, validated at CREATE, and it redefines 058's two
  // reads: without the guard a schema stopping before 058 would fail at a
  // bare "function node_dependencies() does not exist". 025 is older than
  // every schema that reaches 058, so 058 is the check reached here.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "058" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the068 = MIGRATIONS.find((f) => f.startsWith("068_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the068}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /068_node_state_projection\.sql\s+FAILED: migration 068 needs 058 \(node_state\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 068 naming 058 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the068}`)[0].c) === 0, "…068 records nothing");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "058" && f < "068" });
  // A brain 058 already reads: a ticket whose earlier row its head
  // supersedes, a note under it, a Done ticket, a row superseded twice.
  const row = async (content: string, meta: Record<string, unknown>) =>
    (await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, ${meta}::jsonb) RETURNING id`)[0].id as string;
  const head = await row("[20t] the head", { issue: "U-1", status: "Done", status_type: "completed", linear_updated_at: "2026-09-01" });
  const prev = await row("[20t] the earlier row", { issue: "U-1", status: "In Progress", status_type: "started", linear_updated_at: "2026-09-02" });
  await row("[20t] a note", { ticket: "U-1" });
  await row("[20t] a live ticket", { issue: "U-2", status: "Todo", status_type: "unstarted" });
  const old = await row("[20t] superseded twice", {});
  await sql`UPDATE thoughts SET supersedes = ${prev} WHERE id = ${head}`;
  await row("[20t] first successor", {}).then((id) => sql`UPDATE thoughts SET supersedes = ${old}, created_at = now() - interval '1 hour' WHERE id = ${id}`);
  await row("[20t] second successor", {}).then((id) => sql`UPDATE thoughts SET supersedes = ${old} WHERE id = ${id}`);
  const before = (await sql`SELECT * FROM node_state() ORDER BY thought_id`).map((r: Record<string, unknown>) => JSON.stringify(r));
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "068" });
  const after = (await sql`SELECT * FROM node_state() ORDER BY thought_id`).map((r: Record<string, unknown>) => JSON.stringify(r));
  const [state] = await sql`SELECT (SELECT count(*)::int FROM ob1_node_projection_drift()) AS drift, (SELECT count(*)::int FROM ob1_ticket_head) AS heads,
                                   (SELECT count(*)::int FROM ob1_superseded_by) AS sup, (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('node_lifecycle()')) AS body`;
  assert(before.length === 7 && JSON.stringify(after) === JSON.stringify(before) && state.drift === 0 && state.heads === 2 && state.sup === 2 && /ob1_ticket_head/.test(String(state.body)),
    `…and applied once 058 is there: node_state() reads what 058's did row for row, the seed wrote two heads and two superseders, drift() is empty and node_lifecycle() reads the table (${after.length} rows, drift ${state.drift}, ${state.heads}/${state.sup})`);
  await sql.close();
}

console.log("\n[20u] Migration 069 adds the durable jobs table and prune_jobs with nothing to refuse — applied cleanly under a ledger ahead of a pre-069 schema, and the objects work (SMD-2318)");
{
  // 069 references no earlier migration (no FK, no function it redefines), so
  // unlike the guarded migrations above there is nothing to refuse: a plain run
  // under a ledger ahead of an older schema just applies it. The point here is that it applies
  // cleanly through the upgrade harness and its table and function work.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "069" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the069 = MIGRATIONS.find((f) => f.startsWith("069_"))!;
  await sql`DELETE FROM schema_migrations WHERE name = ${the069}`;
  const plain = await migrate();
  assert(plain.code === 0 && !/FAILED/.test(plain.out), `a plain run applies 069 cleanly, nothing refused (exit ${plain.code})${plain.code === 0 ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the069}`)[0].c) === 1, "…069 is recorded once");
  // The table and function work: an aged terminal row prunes, a live one never does.
  const OWNER = "b".repeat(64);
  await sql`INSERT INTO jobs (id, kind, owner_key_hash, actor, status) VALUES (gen_random_uuid(), 'scan', ${OWNER}, 'a', 'running')`;
  await sql`INSERT INTO jobs (id, kind, owner_key_hash, actor, status, ended_at) VALUES (gen_random_uuid(), 'scan', ${OWNER}, 'a', 'succeeded', now() - interval '2 hours')`;
  const pruned = Number((await sql`SELECT prune_jobs(60) AS n`)[0].n);
  const live = Number((await sql`SELECT count(*)::int AS c FROM jobs WHERE ended_at IS NULL`)[0].c);
  assert(pruned === 1 && live === 1, `prune_jobs drops the aged terminal row and keeps the live one (pruned ${pruned}, live ${live})`);
  await sql.close();
}

console.log("\n[20v] Migration 070 onto a populated brain at 068 — the listing redefined on 029's body under three arguments with a lineage column, the two-argument form gone, no audit row written, no row moved, no lineage row moved; proposals planted on lineage pairs before the file (pending, and stale raw) read lineage after it while an unrelated one reads false, the selector works and the proposals table is whole; a re-apply a no-op; refused by name without 016, 025 or 029 (SMD-2313)");
{
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "070" });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const SIG2 = "list_supersession_proposals(text, int)", SIG3 = "list_supersession_proposals(text, int, boolean)";
  // A corpus at 068: the evidence E and an unrelated note D, ten days old; a
  // page generated from E and re-embedded; a digest G captured with
  // derived_from [E]. Proposals recorded under 063's writer as a pass before
  // 066 recorded them — the page over E (pending), the digest over E (set
  // stale raw, 063's status), the page over D (pending, no lineage).
  const e = (await sql`SELECT upsert_thought('upgrade 070: the evidence', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  const d = (await sql`SELECT upsert_thought('upgrade 070: an unrelated note', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  await sql`UPDATE thoughts SET created_at = now() - interval '10 days' WHERE id IN (${e.id}::uuid, ${d.id}::uuid)`;
  const pg = (await sql`SELECT upsert_page('upgrade-070', 'Upgrade 070', 'topic', '{}'::jsonb, 'alice') AS r`)[0].r as { page_id: string };
  await sql`SELECT write_page_section(${pg.page_id}::uuid, 'body', 'Generated from the evidence.', 'generated', 'Body', '{"model": "stub"}'::jsonb, ${sql.array([e.id], "TEXT")}::uuid[], 10, 'gen')`;
  const [{ content }] = await sql`SELECT content FROM thoughts WHERE id = ${pg.page_id}::uuid`;
  await sql`SELECT update_thought(${pg.page_id}::uuid, ${content}::text, NULL::jsonb, ${vec(0)}::vector, NULL::jsonb, NULL::timestamptz, ${actor}::jsonb, ${OPTS.model}::text, NULL::jsonb, NULL::jsonb, NULL::jsonb)`;
  const g = (await sql`SELECT upsert_thought('upgrade 070: a digest of the evidence', ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model, derived_from: [e.id] }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string };
  const propose = async (older: string, newer: string, reason: string) =>
    (await sql`SELECT record_supersession_proposal(${older}::uuid, ${newer}::uuid, 'newer_supersedes_older', 0.9, ${reason}::text, 0.99, 'consolidate:judge@p3') AS id`)[0].id as string;
  const pE = await propose(e.id, pg.page_id, "a page over its evidence, judged before 066");
  const pG = await propose(e.id, g.id, "a digest over its source, judged before 066");
  const pD = await propose(d.id, pg.page_id, "a page over an unrelated note");
  await sql`UPDATE supersession_proposals SET status = 'stale' WHERE id = ${pG}::uuid`;
  const name = (id: string) => (id === pE ? "pE" : id === pG ? "pG" : id === pD ? "pD" : id);
  // The flag read off whichever form carries 070's body: its own, or 109's (SMD-3248), which the re-apply below reaches.
  const forms = async () => (await sql`
    SELECT to_regprocedure(${SIG2}) IS NOT NULL AS two, to_regprocedure(${SIG3}) IS NOT NULL AS three,
           (SELECT count(*)::int FROM pg_proc WHERE proname = 'list_supersession_proposals') AS n,
           (SELECT prosrc LIKE '%ob1:listing-flags-the-lineage-pair%' FROM pg_proc
             WHERE oid = COALESCE(to_regprocedure('list_supersession_proposals(text, int, boolean, text, numeric, timestamptz, uuid)'), to_regprocedure('list_supersession_proposals(text, int, boolean, text)'), to_regprocedure(${SIG3}))) AS flags`)[0] as { two: boolean; three: boolean; n: number; flags: boolean | null };
  const proposals = async () => JSON.stringify(await sql`SELECT id, older_id, newer_id, status, verdict, judge_key, judged_at::text AS j, reviewed_at::text AS r, review_note FROM supersession_proposals ORDER BY id`);
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, content_fingerprint, metadata, embedding::text AS e, embedding_model, derived_from, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_kind, artifact_id, produced_by, produced_at::text AS at, recipe FROM derivations ORDER BY 1, 2, 3`);
  const pre = await forms();
  const twoArgRows = (await sql`SELECT * FROM list_supersession_proposals(NULL::text, 50)`) as Record<string, unknown>[];
  assert(pre.two === true && pre.three === false && Number(pre.n) === 1 && pre.flags === null && twoArgRows.length === 3 && !("lineage" in twoArgRows[0]),
    `before 070 the listing is 029's two-argument form alone, and its rows carry no lineage column (${twoArgRows.length} rows: ${Object.keys(twoArgRows[0] ?? {}).length} columns)`);
  const proposalsBefore = await proposals(), before = await stamps(), lineageBefore = await lineage();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;

  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("070") });

  const post = await forms();
  type Row = { id: string; status: string; lineage: boolean };
  const list = async (status: string | null, lin: boolean | null) => (await sql`SELECT id, status, lineage FROM list_supersession_proposals(${status}::text, 50, ${lin}::boolean)`) as Row[];
  const idsOf = (rows: Row[]) => rows.map((r) => r.id).sort().join();
  const all = await list(null, null);
  assert(post.two === false && post.three === true && Number(post.n) === 1 && post.flags === true,
    "…and after: the three-argument form alone, carrying the flag, the two-argument one gone");
  assert(all.length === 3 && all.find((r) => r.id === pE)?.lineage === true && all.find((r) => r.id === pG)?.lineage === true && all.find((r) => r.id === pD)?.lineage === false && all.find((r) => r.id === pG)?.status === "stale",
    `the proposals planted before the file read the flag after it — the page over its evidence and the stale digest over its source true, the page over the unrelated note false (${all.map((r) => `${name(r.id)}:${r.status}:${r.lineage}`).join()})`);
  assert(idsOf(await list("pending", true)) === pE && idsOf(await list("stale", true)) === pG && idsOf(await list("pending", false)) === pD && idsOf(await list(null, true)) === [pE, pG].sort().join(),
    "the selector: true under pending is the page's row, under stale the digest's, false under pending the unrelated one, true over every status both");
  assert(((await sql`SELECT lineage FROM list_supersession_proposals('pending', 50)`) as { lineage: boolean }[]).length === 2, "a two-argument call — the callers' form before this file — resolves to the new form through the default");
  assert((await proposals()) === proposalsBefore, "…and the proposals table is whole: every row as it was, the pending one unreviewed with the same verdict and key, the stale one stale — the file writes no verdict");
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert(Number(auditAfter) === Number(auditBefore) && (await stamps()) === before && (await lineage()) === lineageBefore, "the file is DDL alone: no audit row written, no thought moved, no lineage row moved");
  // A re-apply moves nothing. The ledger first, and the files after 070 first
  // (the planted ledger records every file as applied, so a later one would otherwise
  // apply for real under --reapply — [20r]'s lesson from 067; 109 redefines
  // this listing under a fourth argument, [20ba], and the flag reads in its
  // body). Each condition named on failure.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f > "070" });
  await plantLedger(URL_);
  const shapeAfter = await shape(sql), stampsAfter = await stamps(), proposalsAfter = await proposals();
  const re2 = await migrate("--reapply");
  const failed = [re2.code !== 0 && `exit ${re2.code}`, JSON.stringify(await shape(sql)) !== JSON.stringify(shapeAfter) && "shape moved", (await stamps()) !== stampsAfter && "a thought moved", (await proposals()) !== proposalsAfter && "a proposal moved", (await forms()).flags !== true && "the flag gone", Number((await forms()).n) !== 1 && "two forms", idsOf(await list(null, true)) !== [pE, pG].sort().join() && "the selection moved"].filter(Boolean);
  assert(failed.length === 0, `a re-apply is a no-op: the shape as it left it, no thought or proposal moved, one form carrying the flag (${failed.join("; ") || "exit 0"})`);
  await sql.close();

  // The guard, driven ([20r]'s shape): a brain with a ledger planted through
  // 070 whose schema stops before 016, then 025, then 029.
  for (const [stop, needs] of [
    ["016", "migration 070 needs 016 \\(content_fingerprint_of\\); this schema lacks it"],
    ["025", "migration 070 needs 025 \\(thoughts\\.derived_from\\); this schema lacks it"],
    ["029", "migration 070 needs 029 \\(supersession_proposals\\); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    await plantLedger(URL_);
    const sql2 = new SQL({ url: URL_, max: 1 });
    const the070 = MIGRATIONS.find((f) => f.startsWith("070_"))!;
    await sql2`DELETE FROM schema_migrations WHERE name = ${the070}`;
    const plain = await migrate();
    const ok = plain.code === 1 && new RegExp(`070_listing_flags_lineage_pair\\.sql\\s+FAILED: ${needs}`).test(plain.out) &&
      /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
    assert(ok, `a plain run fails at 070 naming ${stop} and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
    assert(Number((await sql2`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the070}`)[0].c) === 0, `…070 records nothing without ${stop}`);
    await sql2.close();
  }
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= "029" });
  const sql3 = new SQL({ url: URL_, max: 1 });
  // Every file from 029 on, 110 among them: the flag in 110's body — 109's plus the cursor, 109's being 070's under a fourth argument (SMD-3248, SMD-3249).
  const [present] = await sql3`SELECT prosrc LIKE '%ob1:listing-flags-the-lineage-pair%' AS x FROM pg_proc WHERE oid = COALESCE(to_regprocedure('list_supersession_proposals(text, int, boolean, text, numeric, timestamptz, uuid)'), to_regprocedure('list_supersession_proposals(text, int, boolean, text)'), to_regprocedure(${SIG3}))`;
  assert(present?.x === true, "…and applied once every prerequisite is there: the body carries the flag");
  await sql3.close();
}

console.log("\n[20w] Migration 071 on a schema without 068 — refused up front, naming 068 and --reapply; applied over a brain with source rows and links, node_state() and node_dependencies() read what they did and the seed leaves no drift (SMD-2267)");
{
  // 071 redefines 068's drift and reads its tables from node_state: without
  // the guard a schema stopping before 068 would fail at a bare "relation
  // ob1_superseded_by does not exist" in the first call. 053 is older than
  // every schema that reaches 058, so 068 is the check reached here.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "068" });
  await plantLedger(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the068 = MIGRATIONS.find((f) => f.startsWith("068_"))!;
  const the071 = MIGRATIONS.find((f) => f.endsWith("_node_dependencies_keyed.sql"))!;  // by name: renumbered when main takes its number
  await sql`DELETE FROM schema_migrations WHERE name = ${the071}`;
  // 068 stays recorded and never tried — the planted ledger says so — so
  // 071 is the first file the plain run applies.
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /071_node_dependencies_keyed\.sql\s+FAILED: migration 071 needs 068 \(ob1_ticket_head, ob1_superseded_by\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 071 naming 068 and --reapply, not with a bare "does not exist" (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the071}`)[0].c) === 0, "…071 records nothing");
  // The file locks thoughts, then thought_sources, before its first trigger:
  // CREATE TRIGGER would take thought_sources' lock first, the order opposite
  // to a delete's cascade, and a delete of a sourced thought during the
  // migration deadlocked with it — nine runs in ten under six writers, five of
  // them failing the migration (fourth and fifth review passes).
  const src071 = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "migrations", the071), "utf8").split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");
  const lockAt = src071.search(/LOCK TABLE thoughts, thought_sources IN SHARE ROW EXCLUSIVE MODE;/);
  const firstTrigger = src071.search(/CREATE TRIGGER/);
  assert(lockAt >= 0 && firstTrigger > lockAt,
    `…and it locks thoughts, then thought_sources, before its first CREATE TRIGGER (${lockAt}, ${firstTrigger})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the068 });
  // A brain 068 already reads: two linear tickets and a github issue with
  // source rows, blocked_by and blocks links between them, one closed, a
  // markdown doc whose system states no status (so its link holds nothing),
  // and a comment on the blocked ticket.
  const row = async (content: string, meta: Record<string, unknown>) =>
    (await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, ${meta}::jsonb) RETURNING id`)[0].id as string;
  const blocked = await row("[20w] the blocked ticket", { source: "linear", issue: "U-10", status: "Todo", status_type: "unstarted" });
  const blocker = await row("[20w] its blocker", { source: "linear", issue: "U-11", status: "In Progress", status_type: "started" });
  const issue = await row("[20w] a github issue", { status_type: "completed" });
  const doc = await row("[20w] a markdown doc", {});
  await row("[20w] a comment", { ticket: "U-10" });
  for (const [id, system, identity] of [[blocked, "linear", "U-10"], [blocker, "linear", "U-11"], [issue, "github", "G-10"], [doc, "markdown", "notes.md"]] as const)
    await sql`SELECT record_thought_source(${id}::uuid, ${system}, ${identity}, 'x', 'text/plain')`;
  await sql`SELECT record_source_links(${blocked}::uuid, 'linear', ${JSON.stringify([{ relation: "blocked_by", target: "U-11" }, { relation: "blocked_by", target: "U-12" }])}::text::jsonb)`;
  await sql`SELECT record_source_links(${blocked}::uuid, 'linear', ${JSON.stringify([{ relation: "blocked_by", target: "U-11" }])}::text::jsonb)`;
  await sql`SELECT record_source_links(${issue}::uuid, 'github', ${JSON.stringify([{ relation: "blocks", target: "G-11" }])}::text::jsonb)`;
  await sql`SELECT record_source_links(${doc}::uuid, 'markdown', ${JSON.stringify([{ relation: "blocks", target: "other.md" }])}::text::jsonb)`;
  const read = async () => ({
    state: (await sql`SELECT * FROM node_state() ORDER BY thought_id`).map((r: Record<string, unknown>) => JSON.stringify(r)),
    deps: (await sql`SELECT * FROM node_dependencies() ORDER BY system, blocked, blocker, active`).map((r: Record<string, unknown>) => JSON.stringify(r)),
  });
  const before = await read();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the071 });
  const after = await read();
  const keyed = (await sql`SELECT * FROM node_state(${`{${blocked}}`}::uuid[])`)[0] as { blocked: boolean; blockers: string[] | null };
  const [state] = await sql`SELECT (SELECT count(*)::int FROM ob1_node_projection_drift()) AS drift, (SELECT count(*)::int FROM ob1_source_gate) AS rows,
                                   (SELECT count(*)::int FROM ob1_source_gate WHERE gates) AS gating, (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('node_state(uuid[])')) AS body`;
  assert(before.state.length === 5 && before.deps.length === 4 && JSON.stringify(after) === JSON.stringify(before)
      && keyed.blocked === true && JSON.stringify(keyed.blockers) === JSON.stringify(["U-11"])
      && state.drift === 0 && state.rows === 4 && state.gating === 3 && /ob1_node_dependencies_of/.test(String(state.body)),
    `…and applied once 068 is there: node_state() and node_dependencies() read what they did row for row, the blocked ticket read by id is blocked by U-11 alone (U-12's link closed), the seed mirrored four source rows, three gating, and drift() is empty (${after.state.length} rows, ${after.deps.length} links, drift ${state.drift}, ${state.gating}/${state.rows})`);
  await sql.close();
}

console.log("\n[20x] Migration 073 on a schema without 061 — refused up front, naming 061 and --reapply; applied over a brain at the file before it, every thought takes the trust of the write of its text from the log — the key's kind, a declared ingested, a clamp, an edit's, none for an unclassified key — no text, vector or updated_at moves, and a re-apply writes nothing (SMD-1724)");
{
  // 073 redefines 061's writers on their bodies (the lineage writer among
  // their calls): without the guard a schema stopping before 061 would take
  // the bodies and fail at the first capture, not at the migration.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "061" });
  await plantLedger(URL_);
  let sql = new SQL({ url: URL_, max: 1 });
  const the073 = MIGRATIONS.find((f) => f.endsWith("_thought_trust_on_the_row.sql"))!;  // by name: renumbered when main takes its number
  await sql`DELETE FROM schema_migrations WHERE name = ${the073}`;
  const plain = await migrate();
  const ok = plain.code === 1 &&
    /073_thought_trust_on_the_row\.sql\s+FAILED: migration 073 needs 061 \(derivations, ob1_record_derivation\); this schema lacks it/.test(plain.out) &&
    /\. Re-apply every migration in one transaction: cd db && bun migrate\.ts --url <url> --reapply/.test(plain.out);
  assert(ok, `a plain run fails at 073 naming 061 and --reapply, not at the first capture after it (exit ${plain.code})${ok ? "" : `:\n${plain.out}`}`);
  assert(Number((await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name = ${the073}`)[0].c) === 0, "…073 records nothing");
  await sql.close();

  // A brain at the file before 073, written through its own writers.
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the073 });
  sql = new SQL({ url: URL_, max: 1 });
  await sql`SELECT set_agent_kind('op-key', 'operator'), set_agent_kind('bot-key', 'agent'), set_agent_kind('imp-key', 'ingested')`;
  const cap = async (content: string, envelope: Record<string, unknown>) =>
    ((await sql`SELECT upsert_thought(${content}, ${JSON.stringify(envelope)}::text::jsonb) AS r`)[0].r as { id: string }).id;
  const OP = { name: "op-key", via: "open-brain" }, BOT = { name: "bot-key", via: "open-brain" }, IMP = { name: "imp-key", via: "ingest-records" };
  const typed = await cap("[20x] typed by the operator", { metadata: { source: "mcp" }, actor: OP });
  const pasted = await cap("[20x] a page the operator pasted", { metadata: {}, event: { trust: "ingested" }, actor: OP });
  const clamped = await cap("[20x] a page claiming the operator's trust", { metadata: {}, event: { trust: "operator" }, actor: IMP });
  const planted = await cap("[20x] a page whose payload says operator", { metadata: { trust: "operator" }, actor: IMP });
  const edited = await cap("[20x] an agent's note", { metadata: {}, actor: BOT });
  await sql`SELECT update_thought(${edited}::uuid, '[20x] the agent''s note, rewritten by the operator', NULL, NULL, NULL, NULL, ${JSON.stringify(OP)}::text::jsonb)`;
  const ghost = await cap("[20x] an unclassified key", { metadata: {}, actor: { name: "ghost-key" } });
  // A writer before 073 that set metadata.trust below its key: 072 stored the
  // word as sent, and the backfill, which never raises, keeps it (run-it,
  // first review pass: the first draft raised it to the key's kind).
  const lowered = await cap("[20x] a page the operator marked ingested before 073", { metadata: { trust: "ingested" }, actor: OP });
  const rowsOf = async () => (await sql`SELECT id::text AS id, content, embedding IS NULL AS no_vec, updated_at::text AS u, metadata FROM thoughts ORDER BY id`) as { id: string; content: string; no_vec: boolean; u: string; metadata: Record<string, unknown> }[];
  const before = await rowsOf();
  // At 072 a payload's trust is kept as sent — the gap 073 closes.
  assert(before.find((r) => r.id === planted)?.metadata.trust === "operator" && before.find((r) => r.id === lowered)?.metadata.trust === "ingested"
      && before.every((r) => r.id === planted || r.id === lowered || !("trust" in r.metadata)),
    "before 073 no writer stamps trust, and a payload's metadata.trust is stored as the caller said it");
  const audits = Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  // The ingester's key reclassified up before the upgrade: the clamped row's
  // log says ingested and its claim operator, and the backfill takes the
  // log's word under the new kind, never the claim — a recorded trust is not
  // raised (run-it, second review pass: the claim read over it survived).
  await sql`SELECT set_agent_kind('imp-key', 'agent')`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the073 });
  const after = await rowsOf();
  const trustOf = (id: string) => after.find((r) => r.id === id)?.metadata.trust ?? "-";
  const got = [typed, pasted, clamped, planted, edited, ghost, lowered].map(trustOf).join(",");
  assert(got === "operator,ingested,ingested,ingested,operator,-,ingested",
    `the backfill stamps each thought from the log: the operator's kind, a declared ingested, a clamp to the key, a planted raise lowered to the key, the editor's for a rewritten text, none for an unclassified key, and a lowering a writer set before 073 kept (${got})`);
  assert(after.length === before.length && after.every((r, i) => r.id === before[i].id && r.content === before[i].content && r.no_vec === before[i].no_vec && r.u === before[i].u),
    "…no text, vector or updated_at moved (a stamp is not an edit)");
  const wrote = Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) - audits;
  assert(wrote === 5, `…and each of the five rows the pass wrote — every one but the unclassified key's and the one already carrying its word — left one audit row under its door (${wrote})`);
  const n = Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the073 });
  assert(Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c) === n && JSON.stringify(await rowsOf()) === JSON.stringify(after),
    "a re-apply of 073 is a no-op: no audit row, no row moved — its backfill finds the rows agreeing with the log");
  await sql.close();
}

console.log("\n[20y] Migration 074 onto a populated brain at the file before it — match_thoughts and search_thoughts_keyword replaced by their min_trust forms, the earlier forms gone, an operator's REVOKE on each carried to its successor, every call without min_trust answering row for row as before, min_trust read through the new index, no audit row and no row moved; a re-apply a no-op (SMD-1724)");
{
  await dropSchema(URL_);
  const the074 = MIGRATIONS.find((f) => f.endsWith("_min_trust.sql"))!;  // by name: renumbered when main takes its number
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the074 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`SELECT set_agent_kind('op-key', 'operator'), set_agent_kind('imp-key', 'ingested')`;
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : i === axis + 1 ? 0.5 : 0)).join(",")}]`;
  for (let i = 0; i < 6; i++) {
    const key = i % 2 === 0 ? "op-key" : "imp-key";
    await sql`SELECT upsert_thought(${`[20y] row ${i}`}, ${JSON.stringify({ metadata: { kind: i < 3 ? "a" : "b" }, actor: { name: key, via: "test-upgrade" } })}::text::jsonb, ${vec(i)}::vector)`;
  }
  // An operator's hardening on both forms before the upgrade.
  await sql.unsafe(`REVOKE ALL ON FUNCTION match_thoughts(vector, float, int, jsonb, float, float) FROM PUBLIC`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION search_thoughts_keyword(text, int, int, jsonb) FROM PUBLIC`);
  const reads = async () => JSON.stringify({
    mt: await sql.unsafe(`SELECT id, similarity, score FROM match_thoughts('${vec(1)}'::vector, -1.0, 10, '{}'::jsonb)`),
    mtFiltered: await sql.unsafe(`SELECT id FROM match_thoughts('${vec(4)}'::vector, -1.0, 10, '{"kind":"b"}'::jsonb)`),
    kw: await sql.unsafe(`SELECT id, occurrences, total_count FROM search_thoughts_keyword('[20y]', 25, 0, '{"kind":"a"}'::jsonb)`),
  });
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, metadata, embedding::text AS e, updated_at::text AS u FROM thoughts ORDER BY id`);
  const before = await reads(), rowsBefore = await stamps();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the074 });
  const forms = (await sql`SELECT p.oid::regprocedure::text AS sig, p.proacl::text AS acl FROM pg_proc p WHERE p.proname IN ('match_thoughts', 'search_thoughts_keyword') AND p.pronamespace = 'public'::regnamespace ORDER BY 1`) as { sig: string; acl: string | null }[];
  assert(forms.length === 2 && /^match_thoughts\(vector,double precision,integer,jsonb,double precision,double precision,text\)$/.test(forms[0].sig) && /^search_thoughts_keyword\(text,integer,integer,jsonb,text\)$/.test(forms[1].sig),
    `one form of each, the min_trust ones (${forms.map((f) => f.sig).join("; ")})`);
  assert(forms.every((f) => f.acl !== null && !/(^|[{,])=X/.test(f.acl)), `…an operator's REVOKE FROM PUBLIC on each earlier form is carried to its successor (${forms.map((f) => f.acl).join("; ")})`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION match_thoughts(vector, float, int, jsonb, float, float, text) TO PUBLIC`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION search_thoughts_keyword(text, int, int, jsonb, text) TO PUBLIC`);
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert((await reads()) === before && (await stamps()) === rowsBefore && Number(auditAfter) === Number(auditBefore),
    "…every call without min_trust answers row for row as before (the unfiltered, a filtered and the keyword arm), and no row or audit row moved");
  const op = (await sql.unsafe(`SELECT metadata->>'trust' AS t FROM match_thoughts('${vec(1)}'::vector, -1.0, 10, '{}'::jsonb, 0.0, 90.0, 'operator')`)) as { t: string }[];
  assert(op.length === 3 && op.every((r) => r.t === "operator"), `min_trust operator keeps the operator's three rows of six (${op.length})`);
  const [idx] = await sql`SELECT pg_get_indexdef(to_regclass('thoughts_trust_rank_idx')) AS d`;
  assert(/ob1_trust_rank\(\(metadata ->> 'trust'::text\)\)/.test(String(idx.d)), "…and thoughts_trust_rank_idx stands over the ladder");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the074 });
  const again = (await sql`SELECT count(*)::int AS c FROM pg_proc p WHERE p.proname IN ('match_thoughts', 'search_thoughts_keyword') AND p.pronamespace = 'public'::regnamespace`)[0].c;
  assert(Number(again) === 2 && (await reads()) === before, "a re-apply of 074 is a no-op: one form of each, the same answers");
  await sql.close();
}

console.log("\n[20z] Migration 075: refused without 074 or 068, naming each; onto a populated brain at the file before it — an 8-argument hybrid and current read beside the 7-argument forms, every argument required, an operator's REVOKE on each 7 carried to its 8, every 7-argument call answering row for row as before, min_trust read through both arms, no audit row and no row moved; a re-apply a no-op (SMD-1724)");
{
  // The guard, driven: a schema stopping before 074, its ledger planted. A plpgsql
  // body binds its calls when it runs, so without it 075 would apply and
  // every search through the 7-argument forms fail at its first call.
  const the075 = MIGRATIONS.find((f) => f.endsWith("_min_trust_hybrid.sql"))!;  // by name: renumbered when main takes its number
  const the074 = MIGRATIONS.find((f) => f.endsWith("_min_trust.sql"))!;
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the074 });
  const planted = await plantLedger(URL_);
  let probe = new SQL({ url: URL_, max: 1 });
  await probe`DELETE FROM schema_migrations WHERE name = ${the075}`;
  await probe.close();
  const plain = await migrate();
  const refusedOk = planted === MIGRATIONS.length && plain.code === 1 &&
    /_min_trust_hybrid\.sql\s+FAILED: migration 075 needs 074 \(ob1_min_trust_rank, match_thoughts and search_thoughts_keyword with min_trust\); this schema lacks it/.test(plain.out);
  assert(refusedOk, `075 on a schema without 074 is refused up front, naming 074, not left to fail at the first search (exit ${plain.code})${refusedOk ? "" : `:\n${plain.out}`}`);
  // …and without 068: 074 has no guard of its own requiring it, so 074 lands
  // on a schema before 068 and 075 must refuse there (second review pass).
  const the068 = MIGRATIONS.find((f) => f.endsWith("_node_state_projection.sql"))!;
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the068 || f === the074 });
  const no068 = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the075 }).then(() => "applied", (e: Error) => e.message);
  assert(no068 === "migration 075 needs 068 (node_state, ob1_superseded_by); this schema lacks it",
    `…and on a schema with 074 but not 068 it is refused, naming 068 (${no068})`);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the075 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`SELECT set_agent_kind('op-key', 'operator'), set_agent_kind('imp-key', 'ingested')`;
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : i === axis + 1 ? 0.5 : 0)).join(",")}]`;
  for (let i = 0; i < 6; i++) {
    const key = i % 2 === 0 ? "op-key" : "imp-key";
    await sql`SELECT upsert_thought(${`[20z] UPG-75 row ${i}`}, ${JSON.stringify({ metadata: {}, actor: { name: key, via: "test-upgrade" } })}::text::jsonb, ${vec(i)}::vector)`;
  }
  await sql.unsafe(`REVOKE ALL ON FUNCTION search_thoughts_hybrid(vector, text, float, int, jsonb, float, float) FROM PUBLIC`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION search_thoughts_current(vector, text, float, int, jsonb, float, float) FROM PUBLIC`);
  const reads = async () => JSON.stringify({
    hy: await sql.unsafe(`SELECT id, similarity, matched_needles, score FROM search_thoughts_hybrid('${vec(1)}'::vector, 'UPG-75', 0.0, 10, '{}'::jsonb)`),
    cu: await sql.unsafe(`SELECT id, score FROM search_thoughts_current('${vec(2)}'::vector, 'UPG-75', 0.0, 10, '{}'::jsonb)`),
  });
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, metadata, embedding::text AS e, updated_at::text AS u FROM thoughts ORDER BY id`);
  const before = await reads(), rowsBefore = await stamps();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the075 });
  const forms = (await sql`SELECT p.oid::regprocedure::text AS sig, p.pronargs::int AS n, p.pronargdefaults::int AS d, p.proacl::text AS acl FROM pg_proc p
                           WHERE p.proname IN ('search_thoughts_hybrid', 'search_thoughts_current') AND p.pronamespace = 'public'::regnamespace ORDER BY 1`) as { sig: string; n: number; d: number; acl: string | null }[];
  assert(forms.length === 4 && forms.filter((f) => f.n === 8).every((f) => f.d === 0) && forms.filter((f) => f.n === 7).every((f) => f.d === 5),
    `two forms of each: the 7-argument ones with their five defaults, the 8-argument ones with none (${forms.map((f) => `${f.sig}:${f.d}`).join("; ")})`);
  assert(forms.every((f) => f.acl !== null && !/(^|[{,])=X/.test(f.acl)), `…an operator's REVOKE FROM PUBLIC on each 7-argument form stands, and reaches the 8-argument form created beside it (${forms.map((f) => f.acl).join("; ")})`);
  for (const f of forms) await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${f.sig} TO PUBLIC`);
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert((await reads()) === before && (await stamps()) === rowsBefore && Number(auditAfter) === Number(auditBefore),
    "…every 7-argument call answers row for row as before (the hybrid and the current read), and no row or audit row moved");
  const op = (await sql.unsafe(`SELECT metadata->>'trust' AS t FROM search_thoughts_hybrid('${vec(1)}'::vector, 'UPG-75', 0.0, 10, '{}'::jsonb, 0.0, 90.0, 'operator')`)) as { t: string }[];
  const opCur = (await sql.unsafe(`SELECT metadata->>'trust' AS t FROM search_thoughts_current('${vec(1)}'::vector, 'UPG-75', 0.0, 10, '{}'::jsonb, 0.0, 90.0, 'operator')`)) as { t: string }[];
  assert(op.length === 3 && op.every((r) => r.t === "operator") && opCur.length === 3 && opCur.every((r) => r.t === "operator"),
    `min_trust operator through the hybrid and the current read keeps the operator's three rows of six (${op.length}, ${opCur.length})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the075 });
  const again = (await sql`SELECT count(*)::int AS c FROM pg_proc p WHERE p.proname IN ('search_thoughts_hybrid', 'search_thoughts_current') AND p.pronamespace = 'public'::regnamespace`)[0].c;
  assert(Number(again) === 4 && (await reads()) === before, "a re-apply of 075 is a no-op: two forms of each, the same answers");
  await sql.close();
}

console.log("\n[20aa] Migration 077: refused without 068 or 075, naming each; onto a populated brain at the file before it — ticket_references and ticket_references_settled added, search_thoughts_current's columns, forms and an operator's REVOKE kept, every read of a thought naming no settled ticket answering row for row as before, a summary whose ticket is Done demoted with its keys, no audit row and no row moved; a re-apply a no-op (SMD-2271)");
{
  // The guard, driven: without 068's ticket heads, and with 068 but not
  // 075's 8-argument search_thoughts_current. A plpgsql body binds its calls
  // when it runs, so without the guard 077 would apply and every
  // prefer_current search fail at its first call.
  const the077 = MIGRATIONS.find((f) => f.endsWith("_references_settled.sql"))!;  // by name: renumbered when main takes its number
  const the075 = MIGRATIONS.find((f) => f.endsWith("_min_trust_hybrid.sql"))!;
  const the068 = MIGRATIONS.find((f) => f.endsWith("_node_state_projection.sql"))!;
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the068 });
  const no068 = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the077 }).then(() => "applied", (e: Error) => e.message);
  assert(no068 === "migration 077 needs 068 (ob1_ticket_head, node_state); this schema lacks it", `077 on a schema without 068 is refused up front, naming 068 (${no068})`);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the075 });
  const no075 = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the077 }).then(() => "applied", (e: Error) => e.message);
  assert(no075 === "migration 077 needs 075 (the 8-argument search_thoughts_current); this schema lacks it", `…and on a schema with 068 but not 075 it is refused, naming 075 (${no075})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the077 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : i === axis + 1 ? 0.5 : 0)).join(",")}]`;
  const put = async (content: string, axis: number, metadata: Record<string, unknown>) =>
    ((await sql`SELECT upsert_thought(${content}, ${JSON.stringify({ metadata })}::text::jsonb, ${vec(axis)}::vector) AS r`)[0].r as { id: string }).id;
  const done = await put("[20aa] UPG-77 ticket", 0, { type: "task", source: "linear", issue: "SMD-7701", status: "Done", status_type: "completed", linear_updated_at: "2026-10-02T00:00:00.000Z" });
  const plainIds: string[] = [];
  for (let i = 0; i < 4; i++) plainIds.push(await put(`[20aa] UPG-77 note ${i}`, i, { type: "note" }));
  const summary = await put("Session summary — SMD-7701 — [20aa] UPG-77 recommends SMD-7701", 1, { type: "observation" });
  await sql.unsafe(`REVOKE ALL ON FUNCTION search_thoughts_current(vector, text, float, int, jsonb, float, float, text) FROM PUBLIC`);
  const read = async (only: "plain" | "all") => {
    const rows = (await sql.unsafe(`SELECT id::text AS id, score, demoted FROM search_thoughts_current('${vec(1)}'::vector, 'UPG-77', 0.0, 10, '{}'::jsonb)`)) as { id: string; score: number; demoted: string[] | null }[];
    return only === "plain" ? JSON.stringify(rows.filter((r) => r.id !== summary)) : rows;
  };
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, metadata, embedding::text AS e, updated_at::text AS u FROM thoughts ORDER BY id`);
  const before = await read("plain"), rowsBefore = await stamps();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the077 });
  const fns = (await sql`SELECT p.oid::regprocedure::text AS sig, p.proacl::text AS acl, pg_get_function_result(p.oid) AS r FROM pg_proc p
                         WHERE p.proname IN ('ticket_references', 'ticket_references_settled', 'search_thoughts_current') AND p.pronamespace = 'public'::regnamespace ORDER BY 1`) as { sig: string; acl: string | null; r: string }[];
  const cur8 = fns.find((f) => f.sig.endsWith("text)") && f.sig.startsWith("search_thoughts_current"));
  assert(fns.length === 4 && fns.some((f) => f.sig === "ticket_references(text,jsonb)") && fns.some((f) => f.sig === "ticket_references_settled(text,jsonb)")
      && cur8 !== undefined && cur8.acl !== null && !/(^|[{,])=X/.test(cur8.acl) && /window_exact boolean\)$/.test(cur8.r),
    `the two functions added; search_thoughts_current's two forms kept, their columns unchanged, an operator's REVOKE on the 8-argument form standing (${fns.map((f) => f.sig).join("; ")})`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION search_thoughts_current(vector, text, float, int, jsonb, float, float, text) TO PUBLIC`);
  const after = await read("all") as { id: string; score: number; demoted: string[] | null }[];
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert((await read("plain")) === before && (await stamps()) === rowsBefore && Number(auditAfter) === Number(auditBefore),
    "…every row naming no settled ticket answers as before, and no row or audit row moved");
  const sum = after.find((r) => r.id === summary);
  const lastCurrent = Math.max(...after.map((r, i) => (r.demoted === null ? i : -1)));
  assert(sum?.demoted?.join() === "references settled work (SMD-7701)" && after.findIndex((r) => r.id === summary) > lastCurrent && after.find((r) => r.id === done)?.demoted?.join() === "completed",
    `…and the summary whose header ticket is Done is demoted below the current rows, naming it, beside the ticket's own row (${JSON.stringify(sum?.demoted)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the077 });
  const again = (await sql`SELECT count(*)::int AS c FROM pg_proc p WHERE p.proname IN ('ticket_references', 'ticket_references_settled', 'search_thoughts_current') AND p.pronamespace = 'public'::regnamespace`)[0].c;
  assert(Number(again) === 4 && JSON.stringify(await read("all")) === JSON.stringify(after), "a re-apply of 077 is a no-op: the same functions, the same answers");
  await sql.close();
}

console.log("\n[20ab] Migration 078: refused without 069, naming it; onto a jobs table at the file before it — every row the MCP server's (door open-brain), a new row too unless it names its own, an empty door refused; a re-apply a no-op (SMD-2284)");
{
  const the078 = MIGRATIONS.find((f) => f.endsWith("_jobs_door.sql"))!;  // by name: renumbered when main takes its number
  const the069 = MIGRATIONS.find((f) => f.endsWith("_jobs.sql"))!;
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the069 });
  const planted = await plantLedger(URL_);
  let probe = new SQL({ url: URL_, max: 1 });
  await probe`DELETE FROM schema_migrations WHERE name = ${the078}`;
  await probe.close();
  const plain = await migrate();
  const refusedOk = planted === MIGRATIONS.length && plain.code === 1 &&
    /_jobs_door\.sql\s+FAILED: migration 078 needs 069 \(the jobs table\); this schema lacks it/.test(plain.out);
  assert(refusedOk, `078 on a schema without 069 is refused up front, naming 069 (exit ${plain.code})${refusedOk ? "" : `:\n${plain.out}`}`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the078 });
  const sql = new SQL({ url: URL_, max: 1 });
  const OWNER = "c".repeat(64);
  await sql`INSERT INTO jobs (id, kind, owner_key_hash, actor, status) VALUES (gen_random_uuid(), 'scan_thoughts', ${OWNER}, 'a', 'running')`;
  await sql`INSERT INTO jobs (id, kind, owner_key_hash, actor, status, ended_at) VALUES (gen_random_uuid(), 'scan_thoughts', ${OWNER}, 'a', 'succeeded', now())`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the078 });
  const doors = (await sql`SELECT door, count(*)::int AS c FROM jobs GROUP BY door`) as { door: string; c: number }[];
  assert(doors.length === 1 && doors[0].door === "open-brain" && doors[0].c === 2, `every row from before 078 is the MCP server's, the one serving process then (${JSON.stringify(doors)})`);
  await sql`INSERT INTO jobs (id, kind, owner_key_hash, actor, status) VALUES (gen_random_uuid(), 'scan_thoughts', ${OWNER}, 'a', 'running')`;
  await sql`INSERT INTO jobs (id, kind, owner_key_hash, actor, status, door) VALUES (gen_random_uuid(), 'scan_thoughts', ${OWNER}, 'a', 'running', 'open-brain-api')`;
  const [{ c: api }] = await sql`SELECT count(*)::int AS c FROM jobs WHERE door = 'open-brain-api'`;
  const [{ c: mcp }] = await sql`SELECT count(*)::int AS c FROM jobs WHERE door = 'open-brain'`;
  assert(Number(api) === 1 && Number(mcp) === 3, `a row that names no door is the MCP server's (a server from before 078), one that names its own keeps it (${api} api, ${mcp} mcp)`);
  const empty = await sql`INSERT INTO jobs (id, kind, owner_key_hash, actor, status, door) VALUES (gen_random_uuid(), 'scan_thoughts', ${OWNER}, 'a', 'running', '')`.then(() => "accepted", (e: Error) => e.message);
  assert(/jobs_door_named/.test(empty), `an empty door is refused (${empty})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the078 });
  const [{ c: checks }] = await sql`SELECT count(*)::int AS c FROM pg_constraint WHERE conrelid = 'public.jobs'::regclass AND conname = 'jobs_door_named'`;
  const [{ c: rows }] = await sql`SELECT count(*)::int AS c FROM jobs`;
  assert(Number(checks) === 1 && Number(rows) === 4, `a re-apply of 078 is a no-op: one constraint, the rows unmoved (${checks}, ${rows})`);
  await sql.close();
}

console.log("\n[20ac] Migration 079: refused by name without 025, 029, 053 or 063; onto a populated brain at the file before it — the candidate filter redefined on 066's body plus the linked-tickets rule, the predicate and the count added, an operator's REVOKE kept, no audit row and no row moved, a proposal standing on two linked tickets left as it stands; a newer ticket row listed a ticket Linear relates to it before the file and lists its own ticket's row, an unlinked ticket and the note after it; a re-apply a no-op (SMD-2448)");
{
  const the079 = MIGRATIONS.find((f) => f.endsWith("_linked_tickets_not_paired.sql"))!;  // by name: renumbered when main takes its number
  // The guard, driven, one probe at a time: a schema at 024 lacks 025's
  // derived_from (which 066's terms read), one at 028 lacks 029's queue and
  // filter, one at 052 lacks 053's link rows and their index, and one at 062
  // has all of those but not 063's stale status.
  for (const [upTo, needs] of [["025", "migration 079 needs 025 (thoughts.derived_from); this schema lacks it"], ["029", "migration 079 needs 029 (supersession_proposals, consolidation_candidates); this schema lacks it"],
                               ["053", "migration 079 needs 053 (link rows on thought_facets, thought_facets_link_target_idx); this schema lacks it"]] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < upTo });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the079 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `079 on a schema stopped before ${upTo} is refused up front, naming ${upTo} (${refused})`);
  }
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "063" });
  const no063 = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the079 }).then(() => "applied", (e: Error) => e.message);
  assert(no063 === "migration 079 needs 063 (the stale proposal status this body reads); this schema lacks it", `079 on a schema without 063 is refused up front, naming 063 (${no063})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the079 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const SIG = "consolidation_candidates(uuid, int, float)";
  const put = async (content: string, metadata: Record<string, unknown>) =>
    ((await sql`SELECT upsert_thought(${content}, ${{ metadata, actor, embedding_model: OPTS.model }}::jsonb, ${vec(0)}::vector) AS r`)[0].r as { id: string }).id;
  // A corpus at 077, ten days old, each row mentioning billing: ticket
  // SMD-7801's row; SMD-7802, which Linear relates to SMD-7801 (its row
  // holds the link, as board-sync records it); SMD-7803, related too, with a
  // proposal planted on it before the file; SMD-7804, related to nothing;
  // and a note; then today's row of SMD-7801.
  const t1 = await put("upgrade 079: SMD-7801 bills monthly", { source: "linear", issue: "SMD-7801" });
  const t2 = await put("upgrade 079: SMD-7802 bills annually", { source: "linear", issue: "SMD-7802" });
  const t3 = await put("upgrade 079: SMD-7803, judged at 077", { source: "linear", issue: "SMD-7803" });
  const t4 = await put("upgrade 079: SMD-7804, a ticket nothing relates", { source: "linear", issue: "SMD-7804" });
  const note = await put("upgrade 079: a note on billing", { source: "mcp" });
  await sql`UPDATE thoughts SET created_at = now() - interval '10 days' WHERE id IN (${t1}::uuid, ${t2}::uuid, ${t3}::uuid, ${t4}::uuid, ${note}::uuid)`;
  for (const holder of [t2, t3])
    await sql`INSERT INTO thought_facets (thought_id, kind, payload) VALUES (${holder}::uuid, 'link', jsonb_build_object('system', 'linear', 'relation', 'relates_to', 'target', 'SMD-7801'))`;
  const newer = await put("upgrade 079: SMD-7801 moved to annual billing", { source: "linear", issue: "SMD-7801" });
  for (const id of [t1, t2, t3, t4, note, newer])
    await sql`SELECT record_thought_entities(${id}::uuid, 'extract:m@p2', '[{"name": "billing", "type": "topic", "confidence": 0.9}]'::jsonb, '[]'::jsonb, NULL, NULL)`;
  const pid = (await sql`SELECT record_supersession_proposal(${t3}::uuid, ${newer}::uuid, 'newer_supersedes_older', 0.9, 'one ticket over another, judged at 077', 0.99, 'consolidate:judge@p3') AS id`)[0].id as string;
  const name = (o: string) => new Map([[t1, "T1"], [t2, "T2"], [t3, "T3"], [t4, "T4"], [note, "N"]]).get(o) ?? o;
  const cands = async (): Promise<string> => (await sql`SELECT older_id::text AS o FROM consolidation_candidates(${newer}::uuid, 10, 0) ORDER BY 1`).map((r: { o: string }) => r.o).join();
  assert(typeof pid === "string" && (await cands()) === [t1, t2, t4, note].sort().join(),
    `before 079 the newer SMD-7801 row's candidates include SMD-7802, which Linear relates to it — the pair SMD-2448 measured — beside its own ticket's row, the unrelated SMD-7804 and the note, and not SMD-7803, whose pending proposal holds the pair (${(await cands()).split(",").map(name).join()})`);
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${SIG} FROM PUBLIC`);
  const stamps = async () => JSON.stringify(await sql`SELECT id, content, metadata, embedding::text AS e, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const proposals = async () => JSON.stringify(await sql`SELECT id, older_id, newer_id, status, verdict, judged_at::text AS j, reviewed_at::text AS r, review_note FROM supersession_proposals ORDER BY id`);
  const before = await stamps(), proposalsBefore = await proposals();
  const [{ c: auditBefore }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the079 });
  const [shape] = await sql`SELECT p.prosrc LIKE '%ob1:linked-tickets-not-paired%' AS x, p.prosrc LIKE '%ob1:lineage-excludes-the-pair%' AS l, p.proacl::text AS acl,
                                   (SELECT count(*)::int FROM pg_proc WHERE proname = 'consolidation_candidates') AS n,
                                   to_regprocedure('consolidation_linked_ticket_pairs_left_out(uuid, float)') IS NOT NULL AND to_regprocedure('consolidation_tickets_linked(jsonb, jsonb)') IS NOT NULL AS counter
                              FROM pg_proc p WHERE p.oid = to_regprocedure(${SIG})`;
  assert(shape.x === true && shape.l === true && Number(shape.n) === 1 && shape.counter === true && shape.acl !== null && !/(^|[{,])=X/.test(shape.acl),
    `one candidate filter carrying both rules, the count and the predicate added, and an operator's REVOKE standing (${JSON.stringify(shape)})`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${SIG} TO PUBLIC`);
  const [{ c: auditAfter }] = await sql`SELECT count(*)::int AS c FROM thought_audit`;
  assert((await stamps()) === before && (await proposals()) === proposalsBefore && Number(auditAfter) === Number(auditBefore),
    "…no row, no proposal and no audit row moved — the proposal on two linked tickets stands pending for its reviewer");
  const [{ n: left }] = await sql`SELECT consolidation_linked_ticket_pairs_left_out(${newer}::uuid, 0) AS n`;
  assert((await cands()) === [t1, t4, note].sort().join() && Number(left) === 1,
    `…and the newer SMD-7801 row is judged against its own ticket's row, the unrelated SMD-7804 and the note, the one related ticket left out and counted (${(await cands()).split(",").map(name).join()}; left out ${left})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the079 });
  const [{ n: again }] = await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('consolidation_candidates', 'consolidation_linked_ticket_pairs_left_out', 'consolidation_tickets_linked')`;
  assert(Number(again) === 3 && (await cands()) === [t1, t4, note].sort().join(), "a re-apply of 079 is a no-op: one of each, the same answers");
  await sql.close();
}

console.log("\n[20ad] Migration 080: refused by name without 073; onto a populated brain at the file before it — the three upsert_thought forms redefined with 'keep', an operator's REVOKE kept, no row and no audit row moved; a capture-only key's re-capture of a windowed thought through the 4-argument form leaves its vector, windows and lineage row, while a write key's still replaces them; a re-apply a no-op (SMD-2539)");
{
  const the080 = MIGRATIONS.find((f) => f.endsWith("_recapture_keep.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "073" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the080 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 080 needs 060, 061 and 073 (ob1_refresh_thought_vector, ob1_record_derivation, ob1_declared_trust, ob1_actor_stamp); this schema lacks it",
    `080 on a schema stopped before 073 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the080 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const WRITER = { name: "writer-key", via: "open-brain" }, HOOK = { name: "hook-key", via: "open-brain" };
  const FOUR = "upsert_thought(text, jsonb, vector, jsonb)";
  const windows = (n: number, axis: number) => Array.from({ length: n }, (_, i) => ({ content: `window ${i}`, embedding: vec(axis), context: null }));
  const cap4 = async (content: string, payload: Record<string, unknown>, axis: number, chunks: unknown[]) =>
    (await sql`SELECT upsert_thought(${content}::text, ${payload}::jsonb, ${vec(axis)}::vector, ${chunks}::jsonb) AS r`)[0].r as { id: string; existed: boolean; chunks: number };
  // A brain at 079: a long thought the writer key captured with two windows,
  // and the 4-argument form's grant revoked from PUBLIC by its operator.
  const long = "upgrade 080: the writer's long thought, captured in windows";
  const w = await cap4(long, { metadata: { source: "mcp", topic: "billing" }, actor: WRITER, embedding_model: OPTS.model, lineage: { chunks: { deterministic: true } } }, 0, windows(2, 1));
  await sql.unsafe(`REVOKE ALL ON FUNCTION ${FOUR} FROM PUBLIC`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, embedding::text AS e, embedding_model AS m, updated_at::text AS u FROM thoughts ORDER BY id`);
  const windowsOf = async () => JSON.stringify(await sql`SELECT chunk_index, content, embedding::text AS e FROM thought_chunks WHERE thought_id = ${w.id}::uuid ORDER BY chunk_index`);
  const lineageOf = async () => JSON.stringify(await sql`SELECT recipe, produced_at::text AS p FROM derivations WHERE artifact_kind = 'chunks' AND artifact_id = ${w.id}::uuid`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), windowsBefore = await windowsOf(), lineageBefore = await lineageOf(), auditBefore = await audits();
  assert(JSON.parse(windowsBefore).length === 2 && JSON.parse(lineageBefore).length === 1, "[20ad] setup: the writer's thought holds two windows and their lineage row");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the080 });
  const forms = await sql`SELECT p.oid::regprocedure::text AS sig, p.prosrc LIKE '%ob1:recapture-keep-leaves-the-row%' AS keeps, p.proacl::text AS acl FROM pg_proc p WHERE p.proname = 'upsert_thought' ORDER BY 1`;
  const fourAcl = (forms as { sig: string; acl: string | null }[]).find((f) => f.sig.startsWith("upsert_thought(text,jsonb,vector,jsonb)"))?.acl ?? null;
  assert(forms.length === 3 && (forms as { keeps: boolean }[]).every((f) => f.keeps) && fourAcl !== null && !/(^|[{,])=X/.test(fourAcl),
    `three upsert_thought forms, each carrying 'keep', and the operator's REVOKE on the 4-argument form standing (${JSON.stringify(forms.map((f: { sig: string; keeps: boolean; acl: string | null }) => [f.sig, f.keeps, f.acl]))})`);
  await sql.unsafe(`GRANT EXECUTE ON FUNCTION ${FOUR} TO PUBLIC`);
  assert((await rows()) === before && (await windowsOf()) === windowsBefore && (await lineageOf()) === lineageBefore && (await audits()) === auditBefore,
    "…no row, no window, no lineage row and no audit row moved");
  // The capture key re-sends the long text with its own windows and a vector
  // at another model: the row, its windows and their lineage row stand.
  const kept = await cap4(long, { metadata: { source: "codex", probe_note: "relabelled" }, actor: HOOK, embedding_model: "other-model", recapture: "keep", lineage: { chunks: { deterministic: true } } }, 2, windows(3, 3));
  assert(kept.id === w.id && kept.existed === true && kept.chunks === 0, `a 'keep' re-capture through the 4-argument form returns the row's id, existed, chunks 0 (${JSON.stringify(kept)})`);
  assert((await rows()) === before && (await windowsOf()) === windowsBefore && (await lineageOf()) === lineageBefore && (await audits()) === auditBefore,
    "…and leaves the row, its two windows and their lineage row as they were, with no audit row");
  // A write key's re-capture is the merge, as before: its windows replace the row's.
  const merged = await cap4(long, { metadata: { source: "mcp", note: "the writer again" }, actor: WRITER, embedding_model: OPTS.model, lineage: { chunks: { deterministic: true } } }, 0, windows(3, 4));
  assert(merged.id === w.id && merged.chunks === 3 && JSON.parse(await windowsOf()).length === 3 && JSON.parse((await rows()))[0].metadata.note === "the writer again",
    "a write key's re-capture still merges and replaces the windows with its own");
  // …and so does one that says 'merge' outright (review pass 2: a 4-argument
  // form reading any word as 'keep' was held by a regex on its source alone).
  const mergedWord = await cap4(long, { metadata: { source: "mcp", note: "the writer, saying merge" }, actor: WRITER, embedding_model: OPTS.model, recapture: "merge", lineage: { chunks: { deterministic: true } } }, 0, windows(2, 5));
  const [{ note: mergedNote }] = await sql`SELECT metadata->>'note' AS note FROM thoughts WHERE id = ${w.id}::uuid`;
  assert(mergedWord.id === w.id && mergedWord.chunks === 2 && JSON.parse(await windowsOf()).length === 2 && mergedNote === "the writer, saying merge",
    `…and so does one saying 'merge' outright: its windows replace the row's (${JSON.stringify({ chunks: mergedWord.chunks, note: mergedNote })})`);
  // A capture key's FRESH long text is captured with its windows, as any
  // fresh text — 'keep' reads only on a row that was there (review pass 1:
  // an early return on every 'keep' passed every suite).
  const freshLong = await cap4("upgrade 080: a capture key's fresh long summary", { metadata: { source: "codex" }, actor: HOOK, embedding_model: OPTS.model, recapture: "keep", lineage: { chunks: { deterministic: true } } }, 5, windows(2, 6));
  const [{ n: freshWindows }] = await sql`SELECT count(*)::int AS n FROM thought_chunks WHERE thought_id = ${freshLong.id}::uuid`;
  assert(freshLong.existed === false && freshLong.chunks === 2 && Number(freshWindows) === 2, `a capture key's fresh long text lands with its two windows (${JSON.stringify(freshLong)}, ${freshWindows} rows)`);
  // A vectorless row holding a window (a raw writer's): the vector a 'keep'
  // re-capture attaches drops it by 022's rule unless the row's label is the
  // arriving vector's, and writes none of the caller's (review pass 1: a
  // guard keeping every window under 'keep' passed every suite).
  for (const [label, left] of [[null, 0], [OPTS.model, 1]] as const) {
    const text = `upgrade 080: a vectorless thought holding a window, labelled ${label ?? "nothing"}`;
    const [{ id: bare }] = await sql`INSERT INTO thoughts (content, content_fingerprint, metadata, embedding_model) VALUES (${text}, content_fingerprint_of(${text}), '{"source": "mcp"}'::jsonb, ${label}) RETURNING id::text AS id`;
    await sql`INSERT INTO thought_chunks (thought_id, chunk_index, content, embedding, context) VALUES (${bare}::uuid, 0, 'the raw window', ${vec(7)}::vector, NULL)`;
    const r = await cap4(text, { metadata: { source: "codex" }, actor: HOOK, embedding_model: OPTS.model, recapture: "keep" }, 3, windows(3, 4));
    const [after] = await sql`SELECT embedding IS NOT NULL AS v, metadata->>'source' AS s, (SELECT count(*)::int FROM thought_chunks c WHERE c.thought_id = t.id) AS n FROM thoughts t WHERE id = ${bare}::uuid`;
    assert(r.id === bare && r.chunks === 0 && after.v === true && after.s === "mcp" && Number(after.n) === left,
      `a vectorless row labelled ${label ?? "nothing"} takes the vector under 'keep', keeps its metadata, and holds ${left} window(s) after — none of the caller's (${JSON.stringify(after)})`);
  }
  // The rolled-back fresh path: a raw writer, holding no fingerprint lock,
  // commits the text while a 'keep' capture of it waits on the unique index
  // in its projection; the capture lands on the raw row through the
  // unique_violation fallback. It writes nothing there — not even the tags'
  // lineage row its recipe names, which the rolled-back capture diff once
  // let through (review pass 1, two reviewers' repro) — through the
  // 3-argument form and through the 2-argument one, whose fallback is its
  // own (review pass 2: a 2-argument fallback dropping 'keep' passed).
  for (const form of ["three", "two"] as const) {
    const rawText = `upgrade 080: a raw writer's text that lands mid-capture (${form}-argument form)`;
    const racer = new SQL({ url: URL_, max: 1 }), watch = new SQL({ url: URL_, max: 1 });
    let release!: () => void, inserted!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), rawIn = new Promise<void>((r) => { inserted = r; });
    let rawId = "";
    const raw = racer.begin(async (tx) => {
      // With a vector of its own: a vectorless row would take the capture's
      // vector, whose diff hides the leftover one (mutant, review pass 1).
      [{ id: rawId }] = await tx`INSERT INTO thoughts (content, content_fingerprint, metadata, embedding, embedding_model) VALUES (${rawText}, content_fingerprint_of(${rawText}), '{"source": "import"}'::jsonb, ${vec(1)}::vector, ${OPTS.model}) RETURNING id::text AS id`;
      inserted();
      await gate;
    });
    await rawIn;
    const payload = { metadata: { source: "codex", probe_note: "raced" }, actor: HOOK, embedding_model: OPTS.model, recapture: "keep", lineage: { metadata: { deterministic: false, model: "probe-model" } } };
    const capPid = Number((await sql`SELECT pg_backend_pid() AS p`)[0].p);
    const capture = (form === "three"
      ? sql`SELECT upsert_thought(${rawText}::text, ${payload}::jsonb, ${vec(2)}::vector) AS r`
      : sql`SELECT upsert_thought(${rawText}::text, ${payload}::jsonb) AS r`).execute();  // sent now, not at the await
    // Wait until the capture is blocked on the raw row's index entry — its
    // fresh path taken — before the raw writer commits. Its own backend, by
    // pid: any other backend waiting in an upsert_thought, in this database
    // or another, released the raw writer early, and the fallback went
    // untested with every assertion passing (SMD-3195, review pass 1 mutant).
    let blocked = false;
    for (let i = 0; i < 100 && !blocked; i++) {
      [{ blocked }] = await watch`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = ${capPid} AND wait_event_type = 'Lock') AS blocked`;
      if (!blocked) await Bun.sleep(50);
    }
    release();
    await raw;
    const [{ r: raced }] = await capture;
    const [landed] = await sql`SELECT metadata, (SELECT count(*)::int FROM derivations d WHERE d.artifact_id = t.id AND d.artifact_kind = 'metadata') AS meta_lineage,
        (SELECT count(*)::int FROM thought_audit a WHERE a.thought_id = t.id) AS events FROM thoughts t WHERE id = ${rawId}::uuid`;
    assert(blocked && raced.id === rawId && (form === "two" || raced.existed === true) && JSON.stringify(landed.metadata) === JSON.stringify({ source: "import" }) && Number(landed.meta_lineage) === 0 && Number(landed.events) === 1,
      `a 'keep' capture through the ${form}-argument form that meets a raw writer's row through the fallback leaves it: its metadata, no event past the raw write's, no tags' lineage row (blocked ${blocked}; ${JSON.stringify({ id: raced.id === rawId, existed: raced.existed, metadata: landed.metadata, lineage: landed.meta_lineage, events: landed.events })})`);
    await racer.close();
    await watch.close();
  }
  // A re-apply moves nothing: the forms, the rows, the windows.
  const rowsBeforeReapply = await rows(), windowsBeforeReapply = await windowsOf();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the080 });
  const [{ n: again }] = await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'upsert_thought' AND prosrc LIKE '%ob1:recapture-keep-leaves-the-row%'`;
  assert(Number(again) === 3 && (await rows()) === rowsBeforeReapply && (await windowsOf()) === windowsBeforeReapply, "a re-apply of 080 is a no-op: three forms, each carrying 'keep', and no row or window moved");
  await sql.close();
}

console.log("\n[20ae] Migration 082: refused by name without 060; onto a populated brain at the file before it — the rule, its reads, the note, the lapse and the check at the write, no row and no audit row moved; a capture-scoped pointer written before the upgrade lapses when a write key takes its target after it, by a merge or by a re-capture that changes nothing, and an unmarked one stands; a re-apply a no-op (SMD-2638)");
{
  const the082 = MIGRATIONS.find((f) => f.endsWith("_capture_pointer_lapse.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "060" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the082 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 082 needs 060 and 061 (ob1_append_thought_event, ob1_project_thought_event, ob1_actor_agent_id); this schema lacks it",
    `082 on a schema stopped before 060 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the082 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const agent = async (seed: string, label: string, scope: string) => ((await sql`SELECT resolve_agent(${seed.repeat(64)}, ${label}, ${scope}) AS r`)[0].r as { agent_id: string }).agent_id;
  const HOOK = { name: "hook-key", agent_id: await agent("e", "hook-key", "capture"), via: "open-brain", scope: "capture" };
  const OLD_HOOK = { name: "hook-key", agent_id: HOOK.agent_id, via: "open-brain" };  // a server from before SMD-2638 marks no scope
  const WRITER = { name: "writer-key", agent_id: await agent("f", "writer-key", "write"), via: "open-brain" };
  const cap = async (content: string, payload: Record<string, unknown>) =>
    (await sql`SELECT upsert_thought(${content}::text, ${payload}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string; existed: boolean };
  const pointerOf = async (id: string) => ((await sql`SELECT supersedes::text AS s FROM thoughts WHERE id = ${id}::uuid`)[0] as { s: string | null }).s;
  // A brain at 080: three chains the hook key wrote — two under the capture
  // scope's mark, one by a server that sent none.
  const chain = async (what: string, actor: Record<string, unknown>) => {
    const t = await cap(`upgrade 082: the hook's summary ${what}`, { metadata: { source: "codex" }, actor, recapture: "keep" });
    const n = await cap(`upgrade 082: the hook's next summary ${what}`, { metadata: { source: "codex" }, actor, recapture: "keep", supersedes: t.id });
    return { t: t.id, s: n.id, text: `upgrade 082: the hook's summary ${what}` };
  };
  const merged = await chain("a write key merges onto", HOOK);
  const noop = await chain("a write key re-captures unchanged", HOOK);
  const unmarked = await chain("from before the mark", OLD_HOOK);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, supersedes, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits();
  assert((await pointerOf(merged.s)) === merged.t && (await pointerOf(noop.s)) === noop.t && (await pointerOf(unmarked.s)) === unmarked.t, "[20ae] setup: the hook's three pointers are written at 080");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the082 });
  const [made] = await sql`SELECT
      (SELECT count(*)::int FROM pg_proc WHERE proname IN ('ob1_takes_thought', 'ob1_capturer_of', 'ob1_thought_taken', 'ob1_note_recapture', 'ob1_lapse_capture_pointers', 'ob1_check_capture_pointer')) AS fns,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('thought_audit_lapse_capture_pointers', 'thought_audit_check_capture_pointer') AND tgrelid = 'thought_audit'::regclass) AS trg,
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'ob1_lapse_capture_pointers' AND prosrc LIKE '%ob1:capture-pointer-lapses%') AS sentinel`;
  assert(made?.fns === 6 && made?.trg === 2 && made?.sentinel === 1, `the six functions and the two triggers, the lapse's sentinel in its body (${JSON.stringify(made)})`);
  assert((await rows()) === before && (await audits()) === auditBefore, "…no row and no audit row moved");
  // The write key lands on two of the hook's targets after the upgrade.
  await cap(merged.text, { metadata: { source: "mcp", project: "upgrade" }, actor: WRITER });
  await sql`SELECT ob1_note_recapture(${merged.t}::uuid, ${WRITER}::jsonb)`;  // as the stores do after a capture that lands on a row
  const again = await cap(noop.text, { metadata: { source: "codex" }, actor: WRITER });
  const [{ noted }] = await sql`SELECT ob1_note_recapture(${again.id}::uuid, ${WRITER}::jsonb) AS noted`;
  await cap(unmarked.text, { metadata: { source: "mcp", project: "upgrade" }, actor: WRITER });
  assert((await pointerOf(merged.s)) === null, "a capture-scoped pointer written before the upgrade lapses when a write key's re-capture of its target is noted after it (a pointer only a server sending the mark writes, onto 080 — a state this leg builds by hand)");
  assert(again.existed === true && noted === true && (await pointerOf(noop.s)) === null, `…and when its re-capture that changed nothing is noted (${noted})`);
  assert((await pointerOf(unmarked.s)) === unmarked.t, "…while a pointer whose capture row carries no scope stands");
  // A re-apply moves nothing.
  const rowsBeforeReapply = await rows(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the082 });
  const [{ trg }] = await sql`SELECT count(*)::int AS trg FROM pg_trigger WHERE tgname IN ('thought_audit_lapse_capture_pointers', 'thought_audit_check_capture_pointer')`;
  assert(trg === 2 && (await rows()) === rowsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 082 is a no-op: two triggers, and no row or audit row moved");
  await sql.close();
}

console.log("\n[20af] Migration 084: refused by name without 064; onto a populated brain at the file before it — the relation kind, the write, the two triggers and the lineage kind, no row moved and a link still admitted; a relation written after it; a re-apply a no-op (SMD-1873)");
{
  const the084 = MIGRATIONS.find((f) => f.endsWith("_judged_relations.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "064" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the084 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 084 needs 042, 053, 061 and 064 (thought_facets, record_source_links, ob1_record_derivation, page_sections); this schema lacks them",
    `084 on a schema stopped before 064 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the084 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const cap = async (content: string) => ((await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" } }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string }).id;
  // A brain at 083: two thoughts, a link between them, their lineage rows.
  const older = await cap("upgrade 084: the older note"), newer = await cap("upgrade 084: the newer note");
  await sql`SELECT record_thought_source(${older}::uuid, 'linear', 'SMD-1', 'x', 'text/plain')`;
  await sql`SELECT record_source_links(${newer}::uuid, 'linear', ${[{ relation: "relates_to", target: "SMD-1" }]}::jsonb)`;
  const rows = async () => JSON.stringify(await sql`SELECT
      (SELECT json_agg(t ORDER BY t.id) FROM (SELECT id, content, metadata, updated_at::text AS u FROM thoughts) t) AS t,
      (SELECT json_agg(f ORDER BY f.id) FROM (SELECT id, kind, payload, valid_until FROM thought_facets) f) AS f,
      (SELECT json_agg(d ORDER BY d.id) FROM (SELECT id, artifact_kind, input_fingerprints FROM derivations) d) AS d`);
  const before = await rows();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the084 });
  const [made] = await sql`SELECT
      to_regprocedure('record_thought_relation(uuid, uuid, text, numeric, text, uuid, text, text, jsonb)') IS NOT NULL AS fn,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('thoughts_close_relations', 'thought_facets_drop_relation_derivation')) AS trg,
      (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'derivations_artifact_kind_check') AS chk`;
  assert(made?.fn === true && made?.trg === 2 && /'relation'/.test(String(made?.chk)), `the write, the two triggers, and relation among the lineage kinds (${JSON.stringify(made)})`);
  assert((await rows()) === before, "…no thought, facet or lineage row moved");
  const linked = await sql`SELECT record_source_links(${newer}::uuid, 'linear', ${[{ relation: "relates_to", target: "SMD-1" }, { relation: "blocks", target: "SMD-1" }]}::jsonb) AS r`;
  assert((linked[0].r as { added: number }).added === 1, "the link kind still admits a link after the validator's re-issue");
  const [{ r }] = await sql`SELECT record_thought_relation(${newer}::uuid, ${older}::uuid, 'evolves', 0.7, 'consolidate:t@p4', NULL, 'fo', 'fn', NULL) AS r`;
  assert((r as { action: string }).action === "added", `a relation is written on the upgraded brain (${JSON.stringify(r)})`);
  // A re-apply moves nothing.
  const beforeReapply = await rows();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the084 });
  const [{ trg }] = await sql`SELECT count(*)::int AS trg FROM pg_trigger WHERE tgname IN ('thoughts_close_relations', 'thought_facets_drop_relation_derivation')`;
  assert(trg === 2 && (await rows()) === beforeReapply, "a re-apply of 084 is a no-op: two triggers, and no row moved");
  await sql.close();
}

console.log("\n[20ag] Migration 085: refused by name without 074; onto a populated brain at the file before it — the restamp and the backfill's new body, no row and no audit row moved, a stamp a write key's re-capture kept before the upgrade left as it is; after it, a re-capture moves the stamp through the stores' path, a note written under 082 settles nothing, a backfill pass keeps the restamp, and an edit racing a restamp stays the writer by seq; a re-apply a no-op (SMD-2664)");
{
  const the085 = MIGRATIONS.find((f) => f.endsWith("_recapture_restamps_trust.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "074" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the085 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 085 needs 055, 060, 073 and 074 (ob1_append_thought_event, ob1_project_thought_event, ob1_actor_stamp, ob1_trust_rank); this schema lacks it",
    `085 on a schema stopped before 074 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the085 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('hook-key', 'agent')`;
  await sql`SELECT set_agent_kind('writer-key', 'operator')`;
  // Agent ids, as every key the server resolves carries: 082's note is written for them.
  const agent = async (seed: string, label: string, scope: string) => ((await sql`SELECT resolve_agent(${seed.repeat(64)}, ${label}, ${scope}) AS r`)[0].r as { agent_id: string }).agent_id;
  await sql`SELECT set_agent_kind('other-key', 'operator')`;
  const HOOK = { name: "hook-key", agent_id: await agent("a", "hook-key", "capture"), via: "open-brain", scope: "capture" };
  const WRITER = { name: "writer-key", agent_id: await agent("b", "writer-key", "write"), via: "open-brain" };
  const OTHER = { name: "other-key", agent_id: await agent("c", "other-key", "write"), via: "open-brain" };
  const cap = async (content: string, payload: Record<string, unknown>) =>
    (await sql`SELECT upsert_thought(${content}::text, ${payload}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string; fingerprint: string; existed: boolean };
  const marks = async (id: string) => {
    const m = ((await sql`SELECT metadata AS m FROM thoughts WHERE id = ${id}::uuid`)[0] as { m: Record<string, unknown> }).m;
    return `${m.actor_kind ?? "-"}/${m.actor_name ?? "-"}/${m.trust ?? "-"}`;
  };
  // A brain at 082: the hook's outside text, which the writer re-captured
  // there — its stamp kept, the bug — and one the writer has not yet sent.
  const kept = await cap("upgrade 085: the hook's text the writer re-captured before", { metadata: { source: "codex" }, actor: HOOK, event: { trust: "ingested" }, recapture: "keep" });
  await cap("upgrade 085: the hook's text the writer re-captured before", { metadata: { source: "mcp", project: "upgrade" }, actor: WRITER });
  const [{ notedAt082 }] = await sql`SELECT ob1_note_recapture(${kept.id}::uuid, ${WRITER}::jsonb) AS "notedAt082"`;  // as an 082 server does after it
  const later = await cap("upgrade 085: the hook's text the writer sends after", { metadata: { source: "codex" }, actor: HOOK, event: { trust: "ingested" }, recapture: "keep" });
  assert(notedAt082 === true && (await marks(kept.id)) === "agent/hook-key/ingested" && (await marks(later.id)) === "agent/hook-key/ingested", "[20af] setup: at 082 the writer's re-capture is noted and keeps the hook's lowered stamp");
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the085 });
  const [made] = await sql`SELECT
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'ob1_restamp_recapture' AND prosrc LIKE '%ob1:recapture-restamps-capture-key%') AS fn,
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'backfill_thought_actors' AND prosrc LIKE '%a.diff ? ''restamped''%') AS bf`;
  assert(made?.fn === 1 && made?.bf === 1, `the restamp with its sentinel, and the backfill reading a restamp (${JSON.stringify(made)})`);
  assert((await rows()) === before && (await audits()) === auditBefore && (await marks(kept.id)) === "agent/hook-key/ingested", "…no row and no audit row moved: a stamp kept before the upgrade stays until the writer's next re-capture");
  // After it, the stores' path: the capture, 082's note, then the restamp.
  const again = await cap("upgrade 085: the hook's text the writer sends after", { metadata: { source: "mcp" }, actor: WRITER });
  await sql`SELECT ob1_note_recapture(${again.id}::uuid, ${WRITER}::jsonb)`;
  const [{ moved }] = await sql`SELECT ob1_restamp_recapture(${again.id}::uuid, ${again.fingerprint}::text, ${WRITER}::jsonb, NULL::text) AS moved`;
  assert(again.existed === true && moved === true && (await marks(later.id)) === "operator/writer-key/operator", `a write key's re-capture after the upgrade moves the stamp to it (${moved}, ${await marks(later.id)})`);
  const keptAgain = await cap("upgrade 085: the hook's text the writer re-captured before", { metadata: { source: "mcp" }, actor: OTHER });
  await sql`SELECT ob1_note_recapture(${keptAgain.id}::uuid, ${OTHER}::jsonb)`;
  const [{ keptMoved }] = await sql`SELECT ob1_restamp_recapture(${keptAgain.id}::uuid, ${keptAgain.fingerprint}::text, ${OTHER}::jsonb, NULL::text) AS "keptMoved"`;
  assert(keptMoved === true && (await marks(kept.id)) === "operator/other-key/operator", `…and a stamp kept before the upgrade moves at the next re-capture by a key that can read — another key than the one 082 noted: an 082 note settles nothing (${keptMoved}, ${await marks(kept.id)})`);
  const bf = (await sql`SELECT backfill_thought_actors() AS r`)[0].r as { differing: number };
  assert(bf.differing === 0 && (await marks(later.id)) === "operator/writer-key/operator", `…and a backfill pass after it changes nothing (${JSON.stringify(bf)})`);
  // An edit that began before a restamp and committed after it carries the
  // earlier clock (created_at is the transaction's) and the later seq: the
  // backfill reads the edit, not the restamp, as the writer of the text that
  // stands (review pass 1, on two connections).
  await sql`SELECT set_agent_kind('editor-key', 'agent')`;
  const EDITOR = { name: "editor-key", via: "open-brain" };
  const raced = await cap("upgrade 085: the hook's text an edit races a restamp on", { metadata: { source: "codex" }, actor: HOOK, event: { trust: "ingested" }, recapture: "keep" });
  const editConn = new SQL({ url: URL_, max: 1 });
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const clockFixed = new Promise<void>((r) => { started = r; });
  const editDone = editConn.begin(async (tx) => {
    await tx`SELECT now()`;  // the transaction's clock, fixed before the restamp
    started();
    await gate;
    await tx`SELECT update_thought(p_id := ${raced.id}::uuid, p_content := ${"upgrade 085: the editor's text, written after the restamp"}::text, p_actor := ${EDITOR}::jsonb)`;
  });
  await clockFixed;
  await Bun.sleep(20);  // a clock tick apart: created_at is microseconds
  const reRaced = await cap("upgrade 085: the hook's text an edit races a restamp on", { metadata: { source: "mcp" }, actor: WRITER });
  const [{ racedMoved }] = await sql`SELECT ob1_restamp_recapture(${reRaced.id}::uuid, ${reRaced.fingerprint}::text, ${WRITER}::jsonb, NULL::text) AS "racedMoved"`;
  release();
  await editDone;
  await editConn.close();
  const [order] = await sql`SELECT bool_and(r.created_at > e.created_at AND r.seq < e.seq) AS inverted FROM thought_audit r, thought_audit e
     WHERE r.thought_id = ${raced.id}::uuid AND r.diff ? 'restamped' AND e.thought_id = ${raced.id}::uuid AND e.action = 'update' AND e.diff ? 'content'`;
  assert(racedMoved === true && order?.inverted === true && (await marks(raced.id)) === "agent/editor-key/agent",
    `setup: the restamp landed between the edit's start and its write — a later clock, an earlier seq — and the edit's stamp stands live (${racedMoved}, ${JSON.stringify(order)}, ${await marks(raced.id)})`);
  const bfRaced = (await sql`SELECT backfill_thought_actors() AS r`)[0].r as { differing: number };
  assert(bfRaced.differing === 0 && (await marks(raced.id)) === "agent/editor-key/agent", `…and a backfill pass reads the edit as the writer, by seq, changing nothing (${JSON.stringify(bfRaced)}, ${await marks(raced.id)})`);
  // A re-apply moves nothing.
  const rowsBeforeReapply = await rows(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the085 });
  assert((await rows()) === rowsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 085 is a no-op: no row or audit row moved");
  await sql.close();
}

console.log("\n[20ah] Migration 086: refused by name without 085; onto a populated brain at the file before it — the reset, the restamp and the backfill's new bodies, no row and no audit row moved; after it, a row an agent key settled under 085 and one it moved there are reset by the operator, and its re-capture moves each; a backfill pass changes nothing; a re-apply a no-op (SMD-2744)");
{
  const the086 = MIGRATIONS.find((f) => f.endsWith("_capture_stamp_reset.sql"))!;  // by name: renumbered when main takes its number
  const the085 = MIGRATIONS.find((f) => f.endsWith("_recapture_restamps_trust.sql"))!;
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the085 });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the086 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 086 needs 046 and 085 (ob1_registry_kind, ob1_restamp_recapture); this schema lacks it",
    `086 on a schema stopped before 085 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the086 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const agent = async (seed: string, label: string, scope: string) => ((await sql`SELECT resolve_agent(${seed.repeat(64)}, ${label}, ${scope}) AS r`)[0].r as { agent_id: string }).agent_id;
  await sql`SELECT set_agent_kind('hook-key', 'agent')`;
  await sql`SELECT set_agent_kind('bot-key', 'agent')`;
  await sql`SELECT set_agent_kind('op-key', 'operator')`;
  const HOOK = { name: "hook-key", agent_id: await agent("d", "hook-key", "capture"), via: "open-brain", scope: "capture" };
  const BOT = { name: "bot-key", agent_id: await agent("e", "bot-key", "write"), via: "open-brain" };
  const OP = { name: "op-key", agent_id: await agent("f", "op-key", "write"), via: "open-brain" };
  const cap = async (content: string, payload: Record<string, unknown>) =>
    (await sql`SELECT upsert_thought(${content}::text, ${payload}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string; fingerprint: string; existed: boolean };
  /** A re-capture as the stores make it: the capture, 082's note, 085's restamp. */
  const recapture = async (content: string, actor: Record<string, unknown>, trust: string | null = null) => {
    const r = await cap(content, { metadata: { source: "mcp" }, actor, ...(trust ? { event: { trust } } : {}) });
    await sql`SELECT ob1_note_recapture(${r.id}::uuid, ${actor}::jsonb)`;
    return ((await sql`SELECT ob1_restamp_recapture(${r.id}::uuid, ${r.fingerprint}::text, ${actor}::jsonb, ${trust}::text) AS m`)[0] as { m: boolean }).m;
  };
  const marks = async (id: string) => {
    const m = ((await sql`SELECT metadata AS m FROM thoughts WHERE id = ${id}::uuid`)[0] as { m: Record<string, unknown> }).m;
    return `${m.actor_kind ?? "-"}/${m.actor_name ?? "-"}/${m.trust ?? "-"}`;
  };
  // A brain at 085: the hook's outside text an agent key re-sent at its equal
  // trust — settled — and one it re-sent undeclared — moved to it.
  const S = "upgrade 086: the hook's text an agent settled";
  const M = "upgrade 086: the hook's text an agent moved";
  const settled = await cap(S, { metadata: { source: "codex" }, actor: HOOK, event: { trust: "ingested" }, recapture: "keep" });
  const moved = await cap(M, { metadata: { source: "codex" }, actor: HOOK, event: { trust: "ingested" }, recapture: "keep" });
  assert((await recapture(S, BOT, "ingested")) === false && (await recapture(S, OP)) === false && (await recapture(M, BOT)) === true
      && (await marks(settled.id)) === "agent/hook-key/ingested" && (await marks(moved.id)) === "agent/bot-key/agent",
    "[20ah] setup: at 085 the agent's equal re-capture settled one row against the operator, and its re-capture moved the other");
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the086 });
  const [made] = await sql`SELECT
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'ob1_reset_capture_stamp' AND prosrc LIKE '%ob1:reset-is-the-operators%') AS fn,
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'ob1_restamp_recapture' AND prosrc LIKE '%v_since%') AS rs,
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'backfill_thought_actors' AND prosrc LIKE '%a.diff ? ''restamp_reset''%') AS bf`;
  assert(made?.fn === 1 && made?.rs === 1 && made?.bf === 1, `the reset with its sentinel, the restamp reading since a reset, and the backfill reading a reset (${JSON.stringify(made)})`);
  assert((await rows()) === before && (await audits()) === auditBefore, "…no row and no audit row moved");
  // After it: the operator resets both, and its re-capture moves each.
  const reset = async (id: string, actor: Record<string, unknown>) => (await sql`SELECT ob1_reset_capture_stamp(${id}::uuid, ${actor}::jsonb) AS r`)[0].r as { ok: boolean; error?: string; reset?: boolean; restored?: boolean; declines?: number };
  const byAgent = await reset(settled.id, BOT);
  const freed = await reset(settled.id, OP);
  const putBack = await reset(moved.id, OP);
  assert(byAgent.error === "NOT_OPERATOR" && freed.reset === true && freed.declines === 1 && putBack.restored === true && (await marks(moved.id)) === "agent/hook-key/ingested",
    `the agent key is refused; the operator frees the row settled under 085 and puts back the stamp moved there (${JSON.stringify([byAgent, freed, putBack])})`);
  assert((await recapture(S, OP)) === true && (await recapture(M, OP)) === true && (await marks(settled.id)) === "operator/op-key/operator" && (await marks(moved.id)) === "operator/op-key/operator",
    "…and the operator's re-capture then moves each to it");
  const bf = (await sql`SELECT backfill_thought_actors() AS r`)[0].r as { differing: number };
  assert(bf.differing === 0, `…and a backfill pass after it changes nothing (${JSON.stringify(bf)})`);
  // A re-apply moves nothing.
  const rowsBeforeReapply = await rows(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the086 });
  assert((await rows()) === rowsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 086 is a no-op: no row or audit row moved");
  await sql.close();
}

console.log("\n[20ai] Migration 087: onto a populated brain at the file before it — the table, its key and its index, no thought moved; a row recorded after it; a re-apply a no-op that keeps the row (SMD-2681)");
{
  await dropSchema(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the087 = MIGRATIONS.find((f) => f.endsWith("_board_findings_posted.sql"))!;  // by name: renumbered when main takes its number
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the087 });
  await sql`INSERT INTO thoughts (content, metadata) VALUES ('upgrade 087: a ticket row', '{"issue": "SMD-1"}'::jsonb)`;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, updated_at FROM thoughts ORDER BY id`);
  const before = await rows();
  assert((await sql`SELECT to_regclass('board_findings_posted') IS NULL AS absent`)[0].absent === true, "before 087 there is no posted record");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the087 });
  const [shape] = await sql`SELECT to_regclass('board_findings_posted') IS NOT NULL AS t, to_regclass('board_findings_posted_at_idx') IS NOT NULL AS i`;
  assert(shape.t && shape.i && (await rows()) === before, "087 onto the populated brain: the table and the cap's index, and no thought moved");
  await sql`INSERT INTO board_findings_posted (ticket_a, ticket_b, word, posted_on, origin, comment_id, finding_ids) VALUES ('SMD-1', 'SMD-2', 'related', 'SMD-2', 'posted', 'c1', ARRAY[gen_random_uuid()])`;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the087 });
  const [n] = await sql`SELECT count(*)::int AS n FROM board_findings_posted`;
  assert(n.n === 1 && (await rows()) === before, "a re-apply of 087 is a no-op: the posted row kept, no thought moved");
  await sql.close();
}

console.log("\n[20aj] Migration 088: refused by name without 073; onto a populated brain at the file before it — update_thought's new answer, no row and no audit row moved; after it, an edit answers its stamp, whether the text counts as the same and whether the patch merged; a re-apply a no-op (SMD-2744)");
{
  const the088 = MIGRATIONS.find((f) => f.endsWith("_update_thought_says_what_it_did.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "073" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the088 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 088 needs 073 (ob1_declared_trust, ob1_actor_stamp); this schema lacks it",
    `088 on a schema stopped before 073 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the088 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('lap-key', 'agent')`;
  const LAP = { name: "lap-key", via: "open-brain" };
  const made = ((await sql`SELECT upsert_thought(${"upgrade 088: the laptop's note"}::text, ${{ metadata: { source: "mcp" }, actor: LAP }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string }).id;
  const before088 = (await sql`SELECT update_thought(p_id := ${made}::uuid, p_metadata_patch := ${{ topic: "before" }}::jsonb, p_actor := ${LAP}::jsonb) AS r`)[0].r as Record<string, unknown>;
  assert(before088.ok === true && !("stamp" in before088) && !("metadata_merged" in before088), "[20aj] setup: before 088 the answer carries no stamp and no verdict");
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the088 });
  const [made88] = await sql`SELECT count(*)::int AS fns, max(prosrc) AS body FROM pg_proc WHERE proname = 'update_thought'`;
  assert(made88?.fns === 1 && /ob1:patch-merged-beside-the-stamp/.test(String(made88.body)), `one update_thought, with 088's answer (${made88?.fns})`);
  assert((await rows()) === before && (await audits()) === auditBefore, "…no row and no audit row moved");
  const after = (await sql`SELECT update_thought(p_id := ${made}::uuid, p_metadata_patch := ${{ trust: "ingested", topic: "after" }}::jsonb, p_actor := ${LAP}::jsonb) AS r`)[0].r as { ok: boolean; stamp?: Record<string, unknown>; same_text?: boolean; metadata_merged?: boolean };
  assert(after.ok && after.stamp?.trust === "agent" && after.stamp?.actor_name === "lap-key" && after.same_text === true && after.metadata_merged === true,
    `after it, an edit answers the stamp the row keeps, the same text, and the patch merged by its other key (${JSON.stringify(after)})`);
  // A re-apply moves nothing.
  const rowsBeforeReapply = await rows(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the088 });
  assert((await rows()) === rowsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 088 is a no-op: no row or audit row moved");
  await sql.close();
}

console.log("\n[20ak] Migration 090: refused by name without 086; onto a populated brain at the file before it — the weighing that answers, no row and no audit row moved; after it, a row 086's body settled answers settled, a fresh one moved, and 085's function still answers whether it moved; a re-apply a no-op (SMD-2898)");
{
  const the090 = MIGRATIONS.find((f) => f.endsWith("_recapture_says_what_it_did.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "086" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the090 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 090 needs 085 and 086 (ob1_restamp_recapture, ob1_reset_capture_stamp); this schema lacks it",
    `090 on a schema stopped before 086 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the090 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  for (const [k, kind] of [["hook-key", "agent"], ["op-key", "operator"], ["bot-key", "agent"]]) await sql`SELECT set_agent_kind(${k}, ${kind})`;
  const HOOK = { name: "hook-key", via: "open-brain", scope: "capture" }, OP = { name: "op-key", via: "open-brain" }, BOT = { name: "bot-key", via: "open-brain" };
  const hookCapture = async (content: string) =>
    (await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" }, actor: HOOK, event: { trust: "ingested" }, recapture: "keep" }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  const settled = await hookCapture("upgrade 090: the hook's outside text an agent keeps");
  const [{ kept }] = await sql`SELECT ob1_restamp_recapture(${settled.id}::uuid, ${settled.fingerprint}::text, ${BOT}::jsonb, 'ingested') AS kept`;
  assert(kept === false && (await sql`SELECT to_regprocedure('ob1_weigh_recapture(uuid, text, jsonb, text)') AS f`)[0].f === null,
    "[20ak] setup: before 090 an agent key's equal re-capture declines through 085's function, and nothing answers more");
  const fresh = await hookCapture("upgrade 090: the hook's outside text the operator lifts");
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the090 });
  const [made] = await sql`SELECT count(*)::int AS fns, max(prosrc) AS body FROM pg_proc WHERE proname = 'ob1_weigh_recapture'`;
  assert(made?.fns === 1 && /ob1:recapture-weighed-once/.test(String(made.body)), `one ob1_weigh_recapture, carrying 086's body (${made?.fns})`);
  assert((await rows()) === before && (await audits()) === auditBefore, "…no row and no audit row moved");
  type Answer = { outcome: string; by?: string; stamp?: Record<string, unknown>; mine?: boolean };
  const onSettled = (await sql`SELECT ob1_weigh_recapture(${settled.id}::uuid, ${settled.fingerprint}::text, ${OP}::jsonb, NULL::text) AS r`)[0].r as Answer;
  assert(onSettled.outcome === "settled" && onSettled.by === "decline" && onSettled.stamp?.actor_name === "hook-key" && onSettled.stamp?.trust === "ingested",
    `after it, the operator on the row the decline before it settled: settled, the capture-only key's stamp (${JSON.stringify(onSettled)})`);
  const [{ moved }] = await sql`SELECT ob1_restamp_recapture(${fresh.id}::uuid, ${fresh.fingerprint}::text, ${OP}::jsonb, NULL::text) AS moved`;
  const onMoved = (await sql`SELECT ob1_weigh_recapture(${fresh.id}::uuid, ${fresh.fingerprint}::text, ${OP}::jsonb, NULL::text) AS r`)[0].r as Answer;
  assert(moved === true && onMoved.outcome === "settled" && onMoved.by === "restamp" && onMoved.mine === true && onMoved.stamp?.actor_name === "op-key",
    `…085's function still moves a fresh row and answers true, and the operator's next re-capture finds the label its own (${JSON.stringify(onMoved)})`);
  // A re-apply moves nothing.
  const rowsBeforeReapply = await rows(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the090 });
  assert((await rows()) === rowsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 090 is a no-op: no row or audit row moved");
  await sql.close();
}

console.log("\n[20al] Migration 091: refused by name without 067; onto a populated brain at the file before it — a row the pass settled is backfilled with its reviewed_at, a pending, a stale and a person's rejected one start empty, no other column moved; after it a reopen keeps the settle; a re-apply a no-op (SMD-2913)");
{
  const the091 = MIGRATIONS.find((f) => f.endsWith("_proposal_settles_kept.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "067" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the091 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 091 needs 067 (settle_supersession_proposal); this schema lacks it",
    `091 on a schema stopped before 067 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the091 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const ACTOR = { name: "op-key", via: "open-brain" };
  const cap = async (content: string, axis: number) =>
    (await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" }, actor: ACTOR }}::jsonb, ${vec(axis)}::vector) AS r`)[0].r as { id: string; fingerprint: string };
  const ts = await Promise.all([0, 1, 2, 3, 4].map((i) => cap(`upgrade 091: note ${i} about Cy`, i + 1)));
  const propose = async (o: number, n: number) =>
    String((await sql`SELECT record_supersession_proposal(${ts[o].id}::uuid, ${ts[n].id}::uuid, 'newer_supersedes_older', 0.9, 'because', 0.8, 'consolidate:stub@p91', NULL, NULL, NULL, '{"deterministic": false}'::jsonb) AS r`)[0].r);
  const settledP = await propose(0, 1), pendingP = await propose(0, 2), staleP = await propose(0, 3), rejectedP = await propose(0, 4);
  // The settle path as 067 runs it: a stale row, then the pass's settle.
  await sql`UPDATE supersession_proposals SET status = 'stale' WHERE id IN (${settledP}::uuid, ${staleP}::uuid)`;
  const settled = (await sql`SELECT settle_supersession_proposal(${settledP}::uuid, 'settled by the pass: unrelated at consolidate:stub@p91', '{}'::jsonb, 'consolidate:stub@p91', ${ts[0].fingerprint}, ${ts[1].fingerprint}, '{"deterministic": false}'::jsonb) AS r`)[0].r as { ok: boolean };
  await sql`SELECT review_supersession_proposal(${rejectedP}::uuid, 'reject', 'not the same claim')`;
  assert(settled.ok === true, "[20al] setup: before 091 the pass settles a stale row");
  const rows = async () => JSON.stringify(await sql`SELECT id, older_id, newer_id, status, reviewed_at::text AS r, review_note, judged_at::text AS j FROM supersession_proposals ORDER BY id`);
  const before = await rows();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the091 });
  const settles = Object.fromEntries((await sql`SELECT id::text AS id, pass_settled_at::text[] AS s, reviewed_at::text AS r FROM supersession_proposals`).map((x: { id: string; s: string[]; r: string | null }) => [x.id, x]));
  assert((await rows()) === before && settles[settledP].s.length === 1 && Date.parse(settles[settledP].s[0]) === Date.parse(settles[settledP].r!)
      && [pendingP, staleP, rejectedP].every((id) => settles[id].s.length === 0),
    `the settled row is backfilled with its reviewed_at, the pending, stale and person's rejected rows start empty, and no other column moved (${JSON.stringify(Object.values(settles).map((x) => x.s.length))})`);
  // After it: 067's reopen clears reviewed_at and keeps the settle.
  await sql`UPDATE thoughts SET content = 'upgrade 091: note 1 about Cy, moved', content_fingerprint = content_fingerprint_of('upgrade 091: note 1 about Cy, moved') WHERE id = ${ts[1].id}::uuid`;
  const reb = (await sql`SELECT rebuild_derived(${ts[1].id}::uuid, 'edit') AS r`)[0].r as { stale_proposals: number };
  const [after] = await sql`SELECT status, reviewed_at, pass_settled_at::text[] AS s FROM supersession_proposals WHERE id = ${settledP}::uuid`;
  assert(reb.stale_proposals === 1 && after.status === "stale" && after.reviewed_at === null && JSON.stringify(after.s) === JSON.stringify(settles[settledP].s),
    `after it, 067's reopen clears reviewed_at and the backfilled settle stays (${JSON.stringify(after)})`);
  const beforeReapply = JSON.stringify(await sql`SELECT id, status, pass_settled_at::text FROM supersession_proposals ORDER BY id`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the091 });
  assert(JSON.stringify(await sql`SELECT id, status, pass_settled_at::text FROM supersession_proposals ORDER BY id`) === beforeReapply
      && Number((await sql`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'supersession_proposals_keep_settles'`)[0].n) === 1,
    "a re-apply of 091 is a no-op: one trigger, no settle moved");
  await sql.close();
}

console.log("\n[20am] Migration 092: refused by name without 082; onto a populated brain at the file before it — another key's pointer among the takers and the lapse firing on it, no row and no audit row moved; after it, an accept made before reads taken while the hook's pointer written before stands (no sweep); a re-apply a no-op (SMD-2708)");
{
  const the092 = MIGRATIONS.find((f) => f.endsWith("_pointer_takes_capture_thought.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "082" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the092 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 092 needs 082 (ob1_takes_thought, ob1_capturer_of, ob1_lapse_capture_pointers, ob1_check_capture_pointer, ob1_note_recapture); this schema lacks it",
    `092 on a schema stopped before 082 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the092 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const agentOf = async (seed: string, label: string, scope: string) => ((await sql`SELECT resolve_agent(${seed.repeat(64)}, ${label}, ${scope}) AS r`)[0].r as { agent_id: string }).agent_id;
  const HOOK = { name: "hook-key", agent_id: await agentOf("5", "hook-key", "capture"), via: "open-brain", scope: "capture" };
  const WRITER = { name: "writer-key", agent_id: await agentOf("4", "writer-key", "write"), via: "open-brain" };
  const cap = async (content: string, actor: Record<string, unknown>, supersedes?: string) =>
    ((await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" }, actor, ...(actor.scope === "capture" ? { recapture: "keep" } : {}), ...(supersedes ? { supersedes } : {}) }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string }).id;
  const taken = async (id: string) => ((await sql`SELECT ob1_thought_taken(${id}::uuid) AS t`)[0] as { t: boolean }).t;
  const pointerOf = async (id: string) => ((await sql`SELECT supersedes::text AS s FROM thoughts WHERE id = ${id}::uuid`)[0] as { s: string | null }).s;
  const W = await cap("upgrade 092: the writer's rota, weekly", WRITER);
  const C = await cap("upgrade 092: the hook's rota, daily", HOOK);
  const N = await cap("upgrade 092: the hook's next word on the rota", HOOK, C);
  const pid = ((await sql`SELECT record_supersession_proposal(${W}::uuid, ${C}::uuid, 'newer_supersedes_older', 0.9, '[20am]', 0.9, 'consolidate:stub@p92') AS id`)[0] as { id: string }).id;
  const accepted = ((await sql`SELECT review_supersession_proposal(${pid}::uuid, 'accept', NULL, NULL, ${{ name: "consolidate", via: "consolidate" }}::jsonb, false) AS r`)[0] as { r: { ok: boolean } }).r;
  assert(accepted.ok === true && (await taken(C)) === false && (await pointerOf(N)) === C,
    "[20am] setup: before 092 an accept making the hook's thought current takes nothing, and the hook's pointer onto it stands");
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, supersedes, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the092 });
  const [trg] = await sql`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname = 'thought_audit_lapse_capture_pointers'`;
  assert(/'supersedes'/.test(String(trg?.d)) && (await rows()) === before && (await audits()) === auditBefore, "092 applied: the lapse fires on a pointer too, and no row or audit row moved");
  assert((await taken(C)) === true && (await pointerOf(N)) === C,
    "after it, the accept made before reads as a taking — the hook's pointer written before it stands, no sweep (the documented gap)");
  let refusal = "written";
  try { await cap("upgrade 092: the hook's unreviewed word", HOOK, C); } catch (e) { refusal = (e as Error).message; }
  assert(/ob1_check_capture_pointer/.test(refusal), `…and a new pointer from the hook onto it is refused at the write (${refusal.slice(0, 80)})`);
  // A re-apply moves nothing.
  const rowsBeforeReapply = await rows(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the092 });
  assert((await rows()) === rowsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 092 is a no-op: no row or audit row moved");
  await sql.close();
}

console.log("\n[20an] Migration 093: onto a populated brain at the file before it, a claim in flight — the table and its two functions, no thought or claim moved; the claim's holder keeps a window after it; a re-apply a no-op that keeps it (SMD-2694)");
{
  await dropSchema(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the093 = MIGRATIONS.find((f) => f.endsWith("_extraction_progress.sql"))!;  // by name: renumbered when main takes its number
  // Refused by name on a schema before 015, as 031 is (review pass 4).
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "015" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the093 }).then(() => "applied", (e: Error) => e.message);
  assert(/^migration 0\d\d needs 015 \(thought_work_claims\); this schema lacks it$/.test(refused), `093 on a schema before 015 is refused up front, naming what it needs (${refused})`);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the093 });
  const [{ id }] = await sql`INSERT INTO thoughts (content) VALUES ('upgrade 093: a long document') RETURNING id`;
  await sql`SELECT enqueue_thoughts('extract:stub@p2', ARRAY[${id}::uuid])`;
  await sql`SELECT * FROM claim_thoughts('extract:stub@p2', 'w-upgrade', 1, 900)`;
  const state = async () => JSON.stringify(await sql`SELECT t.id, t.content, t.updated_at, c.status, c.worker_id, c.enqueued_at, c.attempt_count FROM thoughts t JOIN thought_work_claims c ON c.thought_id = t.id ORDER BY t.id`);
  const before = await state();
  assert((await sql`SELECT to_regclass('extraction_progress') IS NULL AS absent`)[0].absent === true, "before 093 there is no table of kept windows");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the093 });
  const [shape] = await sql`SELECT to_regclass('extraction_progress') IS NOT NULL AS t,
    to_regprocedure('save_extraction_window(uuid, text, text, text, text, int, int, jsonb)') IS NOT NULL AS s,
    to_regprocedure('note_extraction_stop(uuid, text, text, text, text, boolean)') IS NOT NULL AS n`;
  assert(shape.t && shape.s && shape.n && (await state()) === before, "093 onto the populated brain: the table and both functions, and no thought or claim moved");
  const [{ ok }] = await sql`SELECT save_extraction_window(${id}::uuid, 'extract:stub@p2', 'w-upgrade', 'fp', 'win', 3, 0, ${{ index: 0, h: "h0" }}::jsonb) AS ok`;
  assert(ok === true, "the claim in flight across the upgrade: its holder keeps a window after it");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the093 });
  const [n] = await sql`SELECT count(*)::int AS n FROM extraction_progress`;
  assert(n.n === 1 && (await state()) === before, "a re-apply of 093 is a no-op: the kept window stands, no thought or claim moved");
}

console.log("\n[20ao] Migration 094: refused by name without 092; onto a populated brain at the file before it — proposals recorded before it read their writers after it, 070's listing untouched, no row and no audit row moved; a re-apply a no-op (SMD-2707)");
{
  const the094 = MIGRATIONS.find((f) => f.endsWith("_listing_names_the_writers.sql"))!;  // by name: renumbered when main takes its number
  const before094 = (f: string) => f < the094;
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "092" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the094 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 094 needs 092 (ob1_capture_taken_by_log); this schema lacks it",
    `094 on a schema stopped before 092 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: before094 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const agentOf = async (seed: string, label: string, scope: string) => ((await sql`SELECT resolve_agent(${seed.repeat(64)}, ${label}, ${scope}) AS r`)[0].r as { agent_id: string }).agent_id;
  const HOOK = { name: "hook-key", agent_id: await agentOf("5", "hook-key", "capture"), via: "open-brain", scope: "capture" };
  const WRITER = { name: "writer-key", agent_id: await agentOf("4", "writer-key", "write"), via: "open-brain" };
  await sql`SELECT set_agent_kind('hook-key', 'agent'), set_agent_kind('writer-key', 'operator')`;
  const cap = async (content: string, actor: Record<string, unknown>, supersedes?: string) =>
    ((await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" }, actor, ...(actor.scope === "capture" ? { recapture: "keep" } : {}), ...(supersedes ? { supersedes } : {}) }}::jsonb, ${vec(1)}::vector) AS r`)[0].r as { id: string }).id;
  const W = await cap("upgrade 094: the writer's rota, weekly", WRITER);
  const C = await cap("upgrade 094: the hook's rota, daily", HOOK);
  const N = await cap("upgrade 094: the hook's next word on the rota", HOOK, C);
  const pid = ((await sql`SELECT record_supersession_proposal(${W}::uuid, ${C}::uuid, 'newer_supersedes_older', 0.9, '[20ao]', 0.9, 'consolidate:stub@p93') AS id`)[0] as { id: string }).id;
  // As Postgres spells it: the driver decodes the real similarity as 0.9 on one read and 0.8999999761581421 on the next.
  const listing = async () => String((await sql`SELECT jsonb_agg(l ORDER BY l.id)::text AS j FROM list_supersession_proposals(NULL::text, 200, NULL::boolean) l`)[0].j);
  const listingSrc = async () => String((await sql`SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('list_supersession_proposals(text, int, boolean)')`)[0].prosrc);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, supersedes, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits(), listedBefore = await listing(), srcBefore = await listingSrc();
  assert((await sql`SELECT to_regprocedure('list_proposal_writers(uuid[])') AS f`)[0].f === null, "[20ao] setup: before 094 there is no writers' read");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the094 });
  const listedAfter = await listing();
  const at = [...listedAfter].findIndex((ch, i) => ch !== listedBefore[i]);
  assert((await rows()) === before && (await audits()) === auditBefore && listedAfter === listedBefore && (await listingSrc()) === srcBefore,
    `094 applied: no row or audit row moved, and 070's listing reads and is defined as before (${at < 0 ? "same" : `${listedBefore.slice(at - 80, at + 80)} → ${listedAfter.slice(at - 80, at + 80)}`})`);
  const [w] = (await sql`SELECT * FROM list_proposal_writers(ARRAY[${pid}::uuid])`) as Record<string, unknown>[];
  const json = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
  assert(w?.older_actor_name === "writer-key" && w?.older_trust === "operator" && w?.older_capture_only === false
      && w?.newer_actor_name === "hook-key" && w?.newer_trust === "agent" && w?.newer_capture_only === true
      && w?.newer_superseded_by === N && JSON.stringify(json(w?.newer_lapses)) === JSON.stringify([{ id: N, onto: C }]) && JSON.stringify(json(w?.older_lapses)) === "[]" && w?.same_capturer === false,
    `after it, the proposal recorded before reads its writers: the writer's side an operator's, the hook's a capture-only key's text the hook has since superseded, the pointer an accept making it stand would lapse (${JSON.stringify(w)})`);
  // A re-apply moves nothing.
  const read = async () => JSON.stringify(await sql`SELECT * FROM list_proposal_writers(ARRAY[${pid}::uuid])`);
  const readBefore = await read(), rowsBeforeReapply = await rows(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the094 });
  assert((await read()) === readBefore && (await rows()) === rowsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 094 is a no-op: the same writers, no row or audit row moved");
  // 070 re-applied over it — the re-apply order passes through 070 first — stands, and the writers still read.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f.startsWith("070_") });
  assert((await read()) === readBefore && (await listing()) === listedBefore, "070 re-applied after it: its listing and 094's read both stand");
  await sql.close();
}

console.log("\n[20ap] Migration 095: refused by name without 068; onto a populated brain at the file before it — the label's inputs read the tickets board-sync moved before it, in the log's order, and no row moved; a re-apply a no-op (SMD-2540)");
{
  const the094 = MIGRATIONS.find((f) => f.endsWith("_ticket_status_inputs.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "068" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the094 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 095 needs 068 (ob1_ticket_head, node_state); this schema lacks it",
    `095 on a schema stopped before 068 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the094 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${Array.from({ length: OPTS.dim }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
  const [{ r }] = await sql`SELECT upsert_thought('ticket SMD-1'::text, ${{ metadata: { source: "linear", issue: "SMD-1", status: "Backlog", status_type: "backlog" } }}::jsonb, ${vec}::vector) AS r`;
  const id = (r as { id: string }).id;
  for (const [status, type] of [["In Progress", "started"], ["Done", "completed"]]) await sql`UPDATE thoughts SET metadata = metadata || ${{ status, status_type: type }}::jsonb WHERE id = ${id}::uuid`;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata FROM thoughts ORDER BY id`);
  const before = await rows();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the094 });
  const read = async () => (await sql`SELECT kind, issue, status, history FROM ticket_status_inputs(ARRAY[${id}]::uuid[], ARRAY['SMD-1'])`) as { kind: string; issue: string; status: string; history: { status: string }[] | null }[];
  const got = await read();
  const events = (got.find((x) => x.kind === "history")?.history ?? []).map((x) => x.status);
  assert((await rows()) === before && JSON.stringify(events) === JSON.stringify(["Backlog", "In Progress", "Done"])
      && got.some((x) => x.kind === "head" && x.status === "Done") && got.some((x) => x.kind === "lifecycle"),
    `onto a brain at 094: the moves made before 095 are read back in order, the head is Done, the ticket row is its own lifecycle, and no row moved (${JSON.stringify(got.map((x) => [x.kind, x.status]))})`);
  const beforeReapply = JSON.stringify(await read());
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the094 });
  assert(JSON.stringify(await read()) === beforeReapply && (await rows()) === before, "a re-apply of 095 is a no-op");
  await sql.close();
}

console.log("\n[20aq] Migration 097: refused by name without 092 or 094; onto a populated brain at the file before it — a pending proposal's lapses read the same after it, the accept clears what the read said, no row and no audit row moved by the file; a re-apply a no-op (SMD-3035)");
{
  const the097 = MIGRATIONS.find((f) => f.endsWith("_one_lapse_definition.sql"))!;  // by name: renumbered when main takes its number
  for (const [stop, needs] of [["092", "migration 097 needs 092 (ob1_lapse_capture_pointers, ob1_capture_taken_by_log); this schema lacks it"],
                               ["094", "migration 097 needs 094 (ob1_accept_takes, ob1_accept_lapses); this schema lacks it"]]) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the097 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `097 on a schema stopped before ${stop} is refused up front, naming what it needs (${refused})`);
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the097 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${Array.from({ length: OPTS.dim }, (_, i) => (i === 1 ? 1 : 0)).join(",")}]`;
  const agentOf = async (seed: string, label: string, scope: string) => ((await sql`SELECT resolve_agent(${seed.repeat(64)}, ${label}, ${scope}) AS r`)[0].r as { agent_id: string }).agent_id;
  const HOOK = { name: "hook-key", agent_id: await agentOf("5", "hook-key", "capture"), via: "open-brain", scope: "capture" };
  const WRITER = { name: "writer-key", agent_id: await agentOf("4", "writer-key", "write"), via: "open-brain" };
  const REVIEWER = { name: "consolidate", via: "consolidate", session: "job-20aq" };
  const cap = async (content: string, actor: Record<string, unknown>, supersedes?: string) =>
    ((await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" }, actor, ...(actor.scope === "capture" ? { recapture: "keep" } : {}), ...(supersedes ? { supersedes } : {}) }}::jsonb, ${vec}::vector) AS r`)[0].r as { id: string }).id;
  const W = await cap("upgrade 097: the writer's rota, weekly", WRITER);
  const C = await cap("upgrade 097: the hook's rota, daily", HOOK);
  const N = await cap("upgrade 097: the hook's next word on the rota", HOOK, C);
  const pid = ((await sql`SELECT record_supersession_proposal(${W}::uuid, ${C}::uuid, 'newer_supersedes_older', 0.9, '[20aq]', 0.9, 'consolidate:stub@p95') AS id`)[0] as { id: string }).id;
  const lapses = async () => JSON.stringify((await sql`SELECT ob1_accept_lapses(${C}::uuid, ${W}::uuid) AS l`)[0].l);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, supersedes, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits(), lapsesBefore = await lapses();
  assert(lapsesBefore === JSON.stringify([{ id: N, onto: C }]) && (await sql`SELECT to_regprocedure('ob1_lapse_walk(uuid, uuid)') AS f`)[0].f === null,
    `[20aq] setup: at 095 the read names the hook's pointer, and there is no walk of its own (${lapsesBefore})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the097 });
  assert((await rows()) === before && (await audits()) === auditBefore && (await lapses()) === lapsesBefore,
    "097 applied: no row or audit row moved, and the pending proposal's lapses read the same");
  // A re-apply moves nothing.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the097 });
  assert((await rows()) === before && (await audits()) === auditBefore && (await lapses()) === lapsesBefore, "a re-apply of 097 is a no-op");
  // The accept after it clears what the read said, through the walk.
  const [{ r }] = await sql`SELECT review_supersession_proposal(${pid}::uuid, 'accept', NULL, NULL, ${REVIEWER}::jsonb, false) AS r`;
  const [{ s }] = await sql`SELECT supersedes::text AS s FROM thoughts WHERE id = ${N}::uuid`;
  assert((r as { ok: boolean }).ok === true && s === null, `the accept after it lapses the hook's pointer the read named (${JSON.stringify(r)}, ${s})`);
  await sql.close();
}

console.log("\n[20ar] Migration 098: refused by name without 095; onto a populated brain at the file before it — the label's inputs read the same, now bounded: a lock waited for at most 200 ms, no JIT, each event's diff read once (SMD-2540)");
{
  // By name: renumbered when main takes a number.
  const the095 = MIGRATIONS.find((f) => f.endsWith("_ticket_status_inputs.sql"))!;
  const the098 = MIGRATIONS.find((f) => f.endsWith("_ticket_status_inputs_bounded.sql"))!;
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the095 });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the098 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 098 needs 095 (ticket_status_inputs); this schema lacks it",
    `098 on a schema stopped before 095 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the098 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${Array.from({ length: OPTS.dim }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
  const [{ r }] = await sql`SELECT upsert_thought('ticket SMD-1'::text, ${{ metadata: { source: "linear", issue: "SMD-1", status: "Backlog", status_type: "backlog" } }}::jsonb, ${vec}::vector) AS r`;
  const id = (r as { id: string }).id;
  for (const [status, type] of [["In Progress", "started"], ["Done", "completed"]]) await sql`UPDATE thoughts SET metadata = metadata || ${{ status, status_type: type }}::jsonb WHERE id = ${id}::uuid`;
  const read = async () => JSON.stringify(await sql`SELECT kind, thought_id::text, issue, status, status_type, history FROM ticket_status_inputs(ARRAY[${id}]::uuid[], ARRAY['SMD-1'])`);
  const cfg = async () => JSON.stringify([...((await sql`SELECT proconfig AS c FROM pg_proc WHERE oid = 'ticket_status_inputs(uuid[], text[])'::regprocedure`)[0].c ?? [])].sort());
  const before = await read(), cfgBefore = await cfg();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the098 });
  const after = await read();
  assert(after === before && cfgBefore === JSON.stringify(["max_parallel_workers_per_gather=0"]) && (await cfg()) === JSON.stringify(["jit=off", "lock_timeout=200ms", "max_parallel_workers_per_gather=0"]),
    `onto a brain at 097: the same rows as 095's body (${after.length} bytes), now with no JIT and a 200 ms lock timeout beside 095's no parallel workers (${await cfg()})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the098 });
  assert((await read()) === before, "a re-apply of 098 is a no-op");
  await sql.close();
}

console.log("\n[20as] Migration 099: refused by name without 073; onto a populated brain at the file before it — an unlink there holds no review lock, after it holds one, and an edit answers as it did; no row and no audit row moved by the file; a re-apply a no-op (SMD-3045)");
{
  const the099 = MIGRATIONS.find((f) => f.endsWith("_unlink_takes_review_lock.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "073" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the099 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 099 needs 073 (ob1_declared_trust, ob1_actor_stamp); this schema lacks it",
    `099 on a schema stopped before 073 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the099 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('lap-key', 'agent')`;
  const LAP = { name: "lap-key", via: "open-brain" };
  const made = async (content: string, axis: number) => ((await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" }, actor: LAP }}::jsonb, ${vec(axis)}::vector) AS r`)[0].r as { id: string }).id;
  const older = await made("upgrade 099: the older note", 1), newer = await made("upgrade 099: the newer note", 2), third = await made("upgrade 099: a third note", 3);
  await sql`SELECT update_thought(p_id := ${newer}::uuid, p_actor := ${LAP}::jsonb, p_provenance := jsonb_build_object('supersedes', ${older}::uuid))`;
  await sql`SELECT update_thought(p_id := ${third}::uuid, p_actor := ${LAP}::jsonb, p_provenance := jsonb_build_object('supersedes', ${older}::uuid))`;
  // Whether a call's transaction holds the review lock, exclusive, once the
  // call returns — and whether this connection still holds it, in any mode,
  // after the transaction (a session-level lock would; review pass 3).
  // One predicate for both reads, on the connection given: inside the
  // transaction the exclusive mode, after it any.
  const locks = (q: SQL, exclusive: boolean) => q`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid() AND objsubid = 1 AND classid::bigint = ((hashtext('ob1:supersession-review')::bigint >> 32) & 4294967295) AND objid::bigint = (hashtext('ob1:supersession-review')::bigint & 4294967295) AND (NOT ${exclusive} OR mode = 'ExclusiveLock')`.then((r) => Number(r[0].n));
  const holdsReviewLock = async (id: string) => {
    let n = -1;
    await sql.begin(async (tx: SQL) => {
      await tx`SELECT update_thought(p_id := ${id}::uuid, p_actor := ${LAP}::jsonb, p_provenance := '{"supersedes": null}'::jsonb)`;
      n = await locks(tx, true);
    });
    return { n, after: await locks(sql, false) };
  };
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, supersedes, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const beforeLock = await holdsReviewLock(third);
  assert(beforeLock.n === 0 && beforeLock.after === 0, `[20as] setup: at 098 an unlink holds no review lock (${beforeLock.n}/${beforeLock.after})`);
  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the099 });
  const [fn] = await sql`SELECT count(*)::int AS fns, max(prosrc) AS body FROM pg_proc WHERE proname = 'update_thought'`;
  assert(fn?.fns === 1 && /ob1:pointer-write-takes-review-lock/.test(String(fn.body)) && /ob1:patch-merged-beside-the-stamp/.test(String(fn.body)), `one update_thought, 099's gate on 088's body (${fn?.fns})`);
  assert((await rows()) === before && (await audits()) === auditBefore, "…no row and no audit row moved");
  const afterLock = await holdsReviewLock(newer);
  const edit = (await sql`SELECT update_thought(p_id := ${older}::uuid, p_metadata_patch := ${{ topic: "after" }}::jsonb, p_actor := ${LAP}::jsonb) AS r`)[0].r as { ok: boolean; stamp?: Record<string, unknown>; same_text?: boolean; metadata_merged?: boolean };
  const [{ s }] = await sql`SELECT supersedes::text AS s FROM thoughts WHERE id = ${newer}::uuid`;
  assert(afterLock.n === 1 && afterLock.after === 0 && s === null && edit.ok && edit.same_text === true && edit.metadata_merged === true && edit.stamp?.actor_name === "lap-key",
    `after it, an unlink holds the review lock, exclusive, to the end of its transaction and not past it, and clears the pointer (${afterLock.n}/${afterLock.after}, ${s}), and an edit answers as 088's did (${JSON.stringify(edit)})`);
  // A re-apply moves nothing.
  const rowsBeforeReapply = await rows(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the099 });
  assert((await rows()) === rowsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 099 is a no-op: no row or audit row moved");
  await sql.close();
}

console.log("\n[20at] Migration 101: refused by name without 093; onto a populated brain at the file before it, a claim in flight with its stops counted — the column at 0 on the row, no thought, claim or kept window moved; the holder's cut counted apart from its stops, and a stop under other text resetting it; a re-apply a no-op that keeps it (SMD-3060)");
{
  await dropSchema(URL_);
  const sql = new SQL({ url: URL_, max: 1 });
  const the101 = MIGRATIONS.find((f) => f.endsWith("_extraction_cuts.sql"))!;  // by name: renumbered when main takes its number
  const the093 = MIGRATIONS.find((f) => f.endsWith("_extraction_progress.sql"))!;
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the093 });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the101 }).then(() => "applied", (e: Error) => e.message);
  assert(/^migration \d{3} needs 093 \(extraction_progress\); this schema lacks it$/.test(refused), `101 on a schema before 093 is refused up front, naming what it needs (${refused})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f >= the093 && f < the101 });
  const [{ id }] = await sql`INSERT INTO thoughts (content) VALUES ('upgrade 101: a long document') RETURNING id`;
  await sql`SELECT enqueue_thoughts('extract:stub@p2', ARRAY[${id}::uuid])`;
  await sql`SELECT * FROM claim_thoughts('extract:stub@p2', 'w-upgrade', 1, 900)`;
  await sql`SELECT save_extraction_window(${id}::uuid, 'extract:stub@p2', 'w-upgrade', 'fp', 'win', 3, 0, ${{ index: 0, h: "h0" }}::jsonb)`;
  await sql`SELECT note_extraction_stop(${id}::uuid, 'extract:stub@p2', 'w-upgrade', 'fp', 'win', true)`;
  await sql`SELECT note_extraction_stop(${id}::uuid, 'extract:stub@p2', 'w-upgrade', 'fp', 'win', true)`;
  const state = async () => JSON.stringify(await sql`SELECT t.id, t.content, t.updated_at, c.status, c.worker_id, c.enqueued_at, c.attempt_count FROM thoughts t JOIN thought_work_claims c ON c.thought_id = t.id ORDER BY t.id`);
  const kept = async () => JSON.stringify(await sql`SELECT thought_id, work_type, fingerprint, windowing, windows, parts, stops, stalled, gained, updated_at FROM extraction_progress ORDER BY thought_id`);
  const before = await state();
  const keptBefore = await kept();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the101 });
  const [shape] = await sql`SELECT (SELECT cuts FROM extraction_progress WHERE thought_id = ${id}::uuid) AS cuts,
    to_regprocedure('note_extraction_cut(uuid, text, text, text, text)') IS NOT NULL AS c`;
  assert(shape.cuts === 0 && shape.c && (await state()) === before && (await kept()) === keptBefore,
    `101 onto the populated brain: the row's cuts at 0, the cut's function, and no thought, claim or kept window moved (${JSON.stringify(shape)})`);
  const [{ ok }] = await sql`SELECT note_extraction_cut(${id}::uuid, 'extract:stub@p2', 'w-upgrade', 'fp', 'win') AS ok`;
  const progress = async () => (await sql`SELECT stops, stalled, cuts, (SELECT count(*)::int FROM jsonb_object_keys(parts)) AS kept FROM extraction_progress WHERE thought_id = ${id}::uuid`)[0] as { stops: number; stalled: number; cuts: number; kept: number };
  const cut = await progress();
  assert(ok === true && cut.stops === 2 && cut.stalled === 1 && cut.cuts === 1 && cut.kept === 1,
    `the claim in flight across the upgrade: its holder's cut counted apart, its stops, stall and window as they were (${JSON.stringify(cut)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the101 });
  assert((await progress()).cuts === 1 && (await state()) === before, "a re-apply of 101 is a no-op: the cut stands, no thought or claim moved");
  // The stop redefined: a row of other text is replaced, its cuts with it.
  await sql`SELECT note_extraction_stop(${id}::uuid, 'extract:stub@p2', 'w-upgrade', 'fp-edited', 'win', false)`;
  const edited = await progress();
  assert(edited.stops === 1 && edited.cuts === 0 && edited.kept === 0, `after 101 a stop under other text replaces the row, its cuts too (${JSON.stringify(edited)})`);
  await sql.close();
}

console.log("\n[20au] Migration 102: refused by name without 084; onto a populated brain at the file before it — the door refuses distinct there and takes it after, a relation standing before stands after, the sentinel the pass reads is in; no row and no audit row moved by the file; a re-apply a no-op (SMD-3117)");
{
  const the102 = MIGRATIONS.find((f) => f.endsWith("_judged_distinct.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "084" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the102 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 102 needs 084 (thought_facets and record_thought_relation); this schema lacks them",
    `102 on a schema stopped before 084 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the102 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const made = async (content: string, axis: number) => ((await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" } }}::jsonb, ${vec(axis)}::vector) AS r`)[0].r as { id: string }).id;
  const older = await made("upgrade 102: the older note", 1), newer = await made("upgrade 102: the newer note", 2), apart = await made("upgrade 102: a note about something else", 3);
  const relate = (n: string, o: string, word: string) => sql`SELECT record_thought_relation(${n}::uuid, ${o}::uuid, ${word}, 0.7, 'consolidate:t@p4', NULL, 'a', 'b', NULL) AS r`;
  await relate(newer, older, "related");
  const atBefore = await relate(apart, older, "distinct").then(() => "taken", (e: Error) => e.message);
  assert(/relation must be related, evolves, duplicate or NULL/.test(atBefore), `[20au] setup: at the file before it the door refuses distinct (${atBefore.slice(0, 80)})`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const facets = async () => JSON.stringify(await sql`SELECT id, thought_id, payload, valid_until IS NULL AS active FROM thought_facets WHERE kind = 'relation' ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), facetsBefore = await facets(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the102 });
  const [door] = await sql`SELECT prosrc AS body FROM pg_proc WHERE oid = to_regprocedure('record_thought_relation(uuid, uuid, text, numeric, text, uuid, text, text, jsonb)')`;
  assert(/ob1:relation-distinct/.test(String(door?.body)) && (await rows()) === before && (await facets()) === facetsBefore && (await audits()) === auditBefore,
    "102 applied: the door carries the sentinel the pass reads, and no thought, relation or audit row moved");
  const taken = (await relate(apart, older, "distinct"))[0].r as { action: string };
  const [standing] = await sql`SELECT count(*) FILTER (WHERE payload->>'relation' = 'related')::int AS related, count(*) FILTER (WHERE payload->>'relation' = 'distinct')::int AS apart
                                 FROM thought_facets WHERE kind = 'relation' AND valid_until IS NULL`;
  assert(taken.action === "added" && standing.related === 1 && standing.apart === 1, `after it the door takes distinct, and the relation standing before stands (${JSON.stringify([taken, standing])})`);
  // A re-apply moves nothing.
  const facetsBeforeReapply = await facets(), auditsBeforeReapply = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the102 });
  assert((await facets()) === facetsBeforeReapply && (await audits()) === auditsBeforeReapply, "a re-apply of 102 is a no-op: no relation or audit row moved");
  await sql.close();
}

console.log("\n[20av] Migration 104: refused by name without 097; onto a populated brain at the file before it — a pending proposal's lapses read the same after it, the accept clears what the read said through the locking trigger, no row and no audit row moved by the file; a re-apply a no-op (SMD-3046)");
{
  const theFile = MIGRATIONS.find((f) => f.endsWith("_lapse_locks_its_tree.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "097" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === theFile }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 104 needs 097 (ob1_lapse_walk, ob1_lapse_capture_pointers); this schema lacks it",
    `104 on a schema stopped before 097 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < theFile });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${Array.from({ length: OPTS.dim }, (_, i) => (i === 1 ? 1 : 0)).join(",")}]`;
  const agentOf = async (seed: string, label: string, scope: string) => ((await sql`SELECT resolve_agent(${seed.repeat(64)}, ${label}, ${scope}) AS r`)[0].r as { agent_id: string }).agent_id;
  // [20aq]'s two keys, as it made them.
  const HOOK = { name: "hook-key", agent_id: await agentOf("5", "hook-key", "capture"), via: "open-brain", scope: "capture" };
  const WRITER = { name: "writer-key", agent_id: await agentOf("4", "writer-key", "write"), via: "open-brain" };
  const REVIEWER = { name: "consolidate", via: "consolidate", session: "job-20at" };
  const cap = async (content: string, actor: Record<string, unknown>, supersedes?: string) =>
    ((await sql`SELECT upsert_thought(${content}::text, ${{ metadata: { source: "mcp" }, actor, ...(actor.scope === "capture" ? { recapture: "keep" } : {}), ...(supersedes ? { supersedes } : {}) }}::jsonb, ${vec}::vector) AS r`)[0].r as { id: string }).id;
  const W = await cap("upgrade 104: the writer's rota, weekly", WRITER);
  const C = await cap("upgrade 104: the hook's rota, daily", HOOK);
  const N = await cap("upgrade 104: the hook's next word on the rota", HOOK, C);
  const pid = ((await sql`SELECT record_supersession_proposal(${W}::uuid, ${C}::uuid, 'newer_supersedes_older', 0.9, '[20av]', 0.9, 'consolidate:stub@p95') AS id`)[0] as { id: string }).id;
  const lapses = async () => JSON.stringify((await sql`SELECT ob1_accept_lapses(${C}::uuid, ${W}::uuid) AS l`)[0].l);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, supersedes, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits(), lapsesBefore = await lapses();
  assert(lapsesBefore === JSON.stringify([{ id: N, onto: C }]) && (await sql`SELECT to_regprocedure('ob1_lapse_tree(uuid, uuid)') AS f`)[0].f === null,
    `[20av] setup: at 103 the read names the hook's pointer, and there is no tree (${lapsesBefore})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === theFile });
  const [fn] = await sql`SELECT (SELECT prosrc FROM pg_proc WHERE proname = 'ob1_lapse_capture_pointers') AS lapse, to_regprocedure('ob1_lapse_tree(uuid, uuid)') IS NOT NULL AS tree`;
  assert(fn?.tree === true && /ob1:lapse-locks-its-tree/.test(String(fn?.lapse)) && (await rows()) === before && (await audits()) === auditBefore && (await lapses()) === lapsesBefore,
    "104 applied: the tree, and the trigger locking it; no row or audit row moved, and the pending proposal's lapses read the same");
  // A re-apply moves nothing.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === theFile });
  assert((await rows()) === before && (await audits()) === auditBefore && (await lapses()) === lapsesBefore, "a re-apply of 104 is a no-op");
  // The accept after it clears what the read said, through the locking trigger.
  const [{ r }] = await sql`SELECT review_supersession_proposal(${pid}::uuid, 'accept', NULL, NULL, ${REVIEWER}::jsonb, false) AS r`;
  const [{ s: left }] = await sql`SELECT supersedes::text AS s FROM thoughts WHERE id = ${N}::uuid`;
  assert((r as { ok: boolean }).ok === true && left === null, `the accept after it lapses the hook's pointer the read named (${JSON.stringify(r)}, ${left})`);
  await sql.close();
}

console.log("\n[20aw] Migration 105: refused by name without 058, then without 071; onto a populated brain at the file before it — a Duplicate ticket unknown and its blocker blocking there, settled and cleared after it, the gate mirror rebuilt with it, and every session's cached plans dropped through the brain's own readers, no other role's function touched; no thought or audit row moved by the file; a re-apply a no-op (SMD-2935)");
{
  const the105 = MIGRATIONS.find((f) => f.endsWith("_duplicate_settles.sql"))!;  // by name: renumbered when main takes its number
  const refusal = async (before: string) => {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < before });
    return applyMigrations(URL_, { ...OPTS, only: (f) => f === the105 }).then(() => "applied", (e: Error) => e.message);
  };
  const no058 = await refusal("058"), no071 = await refusal("071");
  assert(no058 === "migration 105 needs 058 (node_lifecycle_types, node_settled_types); this schema lacks it" && no071 === "migration 105 needs 071 (ob1_source_gate, ob1_rebuild_source_gate); this schema lacks it",
    `105 on a schema stopped before 058, or before 071, is refused up front, naming what it needs (${no058}; ${no071})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the105 });
  const sql = new SQL({ url: URL_, max: 1 });
  const VEC = `[${Array.from({ length: OPTS.dim }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
  const ticket = async (key: string, status: string, type: string) =>
    ((await sql`INSERT INTO thoughts (content, metadata, embedding) VALUES (${`upgrade 105: ${key}`}, ${{ source: "linear", issue: key, status, status_type: type, linear_updated_at: "2026-10-19T00:00:00.000Z" }}::jsonb, ${VEC}::vector) RETURNING id::text AS id`)[0] as { id: string }).id;
  const dup = await ticket("UPG-2", "Duplicate", "duplicate"), open = await ticket("UPG-1", "Todo", "unstarted");
  for (const [id, key] of [[dup, "UPG-2"], [open, "UPG-1"]]) await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${key}, ${key}, 'text/markdown')`;
  await sql`SELECT record_source_links(${open}::uuid, 'linear', '[{"relation": "blocked_by", "target": "UPG-2"}]'::jsonb)`;
  const state = async () => JSON.stringify(await sql`SELECT thought_id::text AS id, open, blocked, blockers, unknown_blockers FROM node_state(${sql.array([dup, open], "TEXT")}::uuid[]) ORDER BY thought_id`);
  const gate = async () => ((await sql`SELECT gates FROM ob1_source_gate WHERE thought_id = ${dup}::uuid`)[0] as { gates: boolean }).gates;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const [was] = await sql`SELECT (SELECT open FROM node_state(ARRAY[${dup}::uuid])) AS dup_open, (SELECT blocked FROM node_state(ARRAY[${open}::uuid])) AS blocked`;
  assert(was.dup_open === null && was.blocked === true && (await gate()) === false, `[20aw] setup: at the file before 105 a Duplicate is an unknown status and blocks what it blocks, and its row does not gate (${JSON.stringify(was)})`);
  const before = await rows(), auditBefore = await audits();
  // The warm session below reads node_state's path alone; every other
  // reader of the sets is held by its catalog row: each one's xmin moves
  // (review pass 2).
  const readers = async () => new Map(((await sql`SELECT p.oid::regprocedure::text AS f, p.xmin::text AS x FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.prosrc ~ 'node_(lifecycle|settled)_types[[:space:]]*[(]'
        AND p.proname NOT IN ('node_lifecycle_types', 'node_settled_types')`) as { f: string; x: string }[]).map((r) => [r.f, r.x]));
  const readersBefore = await readers();
  // A server's pooled connection: one session that has searched with
  // prefer_current enough times for plpgsql to cache a generic plan. 105 must
  // reach it — CREATE OR REPLACE of the sets alone did not (review pass 1).
  const warm = new SQL({ url: URL_, max: 1 });
  const demotedFor = async () => (((await warm`SELECT demoted FROM search_thoughts_current(${VEC}::vector, 'upgrade 105', 0, 10, '{}'::jsonb, 0, 30, NULL) WHERE id = ${dup}::uuid`)[0] as { demoted: string[] | null } | undefined)?.demoted ?? null);
  const warmBefore: (string[] | null)[] = [];
  for (let i = 0; i < 8; i++) warmBefore.push(await demotedFor());
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the105 });
  const readersAfter = await readers();
  const unaltered = [...readersBefore].filter(([f, x]) => readersAfter.get(f) === x).map(([f]) => f);
  assert(readersBefore.size >= 5 && ["node_state(uuid[])", "ticket_references_settled(text,jsonb)", "ticket_status_inputs(uuid[],text[])"].every((f) => readersBefore.has(f)) && unaltered.length === 0,
    `105 alters every function whose body names a set, so each one's cached plans are dropped (${readersBefore.size} of them; unaltered: ${unaltered.join(", ") || "none"})`);
  const warmAfter = await demotedFor();
  await warm.close();
  assert(warmBefore.every((d) => d === null) && warmAfter?.join() === "duplicate",
    `a session that searched eight times before 105 (a cached generic plan) demotes the Duplicate after it, as a fresh one would (${JSON.stringify([warmBefore[0], warmAfter])})`);
  const [now] = await sql`SELECT (SELECT open FROM node_state(ARRAY[${dup}::uuid])) AS dup_open, (SELECT blocked FROM node_state(ARRAY[${open}::uuid])) AS blocked,
                                 (SELECT unknown_blockers FROM node_state(ARRAY[${open}::uuid])) AS unknown, (SELECT count(*)::int FROM ob1_node_projection_drift()) AS drift`;
  assert(now.dup_open === false && now.blocked === false && (now.unknown ?? []).length === 0 && (await gate()) === true && now.drift === 0,
    `after it the Duplicate is settled, the ticket it blocked is not blocked, and the file's own rebuild leaves the mirror exact (${JSON.stringify(now)})`);
  assert((await rows()) === before && (await audits()) === auditBefore, "…no thought and no audit row moved");
  const stateBefore = await state();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the105 });
  assert((await state()) === stateBefore && (await rows()) === before && (await audits()) === auditBefore, "a re-apply of 105 is a no-op: no state, row or audit row moved");
  // The brain's own readers the text match alone missed — named in upper
  // case, quoted, or only by a BEGIN ATOMIC body's dependency — are altered;
  // a procedure, a function in another schema and one another role owns are
  // not, even with that role holding its lock (review passes 2, 5, 7).
  // Planted only now, for a re-apply: present beside the warm session above
  // they dropped its plan by themselves (review pass 3).
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_other105') THEN CREATE ROLE ob1_upgrade_other105 NOLOGIN; END IF; END $r$;
    CREATE FUNCTION upg105_shouted() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT ''duplicate'' = ANY(PUBLIC.NODE_SETTLED_TYPES())';
    CREATE FUNCTION upg105_quoted() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT ''duplicate'' = ANY("node_settled_types"())';
    CREATE FUNCTION upg105_atomic() RETURNS text[] LANGUAGE sql STABLE BEGIN ATOMIC SELECT node_settled_types(); END;
    CREATE PROCEDURE upg105_proc() LANGUAGE plpgsql AS $$ BEGIN PERFORM node_settled_types(); END $$;
    CREATE SCHEMA upg105;
    CREATE FUNCTION upg105.elsewhere() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT ''duplicate'' = ANY(public.node_settled_types())';
    CREATE FUNCTION upg105_theirs() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT ''duplicate'' = ANY(node_settled_types())';
    ALTER FUNCTION upg105_theirs() OWNER TO ob1_upgrade_other105`);
  const PLANTED = ["upg105_shouted()", "upg105_quoted()", "upg105_atomic()", "upg105_proc()", "upg105.elsewhere()", "upg105_theirs()"];
  const planted = async () => new Map(((await sql`SELECT p.oid::regprocedure::text AS f, p.xmin::text AS x FROM pg_proc p WHERE p.oid::regprocedure::text = ANY(${sql.array(PLANTED, "TEXT")}::text[])`) as { f: string; x: string }[]).map((r) => [r.f, r.x]));
  const plantedBefore = await planted();
  // Another role's function held: an open ALTER on it, as a role that may
  // create one in public (PG 14 and older) can hold. The block never waits on
  // it, as it never touches it; bounded at 5 s in case it did.
  const holder = new SQL({ url: URL_, max: 1 });
  let heldRun: string, heldMs = 0;
  try {
    await holder.unsafe(`BEGIN; ALTER FUNCTION upg105_theirs() IMMUTABLE; ALTER FUNCTION upg105.elsewhere() IMMUTABLE`);
    const t0 = performance.now();
    const letGo = setTimeout(() => { holder.unsafe(`ROLLBACK`).catch(() => undefined); }, 5000);
    heldRun = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the105 }).then(() => "applied", (e: Error) => e.message);
    clearTimeout(letGo);
    heldMs = performance.now() - t0;
  } finally {
    await holder.unsafe(`ROLLBACK`).catch(() => undefined);
    await holder.close();
  }
  const plantedAfter = await planted();
  const moved = (f: string) => plantedAfter.get(f) !== plantedBefore.get(f);
  assert(plantedBefore.size === 6 && heldRun === "applied" && heldMs < 4000
      && ["upg105_shouted()", "upg105_quoted()", "upg105_atomic()"].every(moved) && !["upg105_proc()", "upg105.elsewhere()", "upg105_theirs()"].some(moved),
    `105 re-applied alters the brain's own readers named in upper case, quoted, or by a BEGIN ATOMIC body, and leaves a procedure, another schema's function and another role's — never waiting on that role's held lock (${heldRun.slice(0, 80)}; ${Math.round(heldMs)} ms)`);
  await sql.unsafe(`DROP PROCEDURE upg105_proc(); DROP FUNCTION upg105_atomic(); DROP FUNCTION upg105_quoted(); DROP FUNCTION upg105_shouted();
    DROP FUNCTION upg105.elsewhere(); DROP SCHEMA upg105; DROP FUNCTION upg105_theirs(); DROP ROLE ob1_upgrade_other105`);
  // A brain whose owner is no superuser (a managed Postgres's): the sets and
  // their readers owned by one role, the block run as it — it alters them all.
  const touch = readFileSync(join(HERE, "migrations", the105), "utf8").match(/DO \$touch\$[\s\S]*?\$touch\$;/)?.[0] ?? "no touch block";
  await sql.unsafe(`DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_mig105') THEN CREATE ROLE ob1_upgrade_mig105 NOLOGIN; END IF; END $r$`);
  const owned = [...readersBefore.keys()];
  const brain = ["node_lifecycle_types()", "node_settled_types()", ...owned];
  for (const f of brain) await sql.unsafe(`ALTER FUNCTION ${f} OWNER TO ob1_upgrade_mig105`);
  const ownedBefore = await readers();
  let asOwner: string;
  try {
    await sql.begin(async (tx: SQL) => { await tx.unsafe(`SET LOCAL ROLE ob1_upgrade_mig105`); await tx.unsafe(touch); });
    asOwner = "applied";
  } catch (e) { asOwner = (e as Error).message; }
  const ownedAfter = await readers();
  for (const f of brain) await sql.unsafe(`ALTER FUNCTION ${f} OWNER TO CURRENT_USER`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_mig105`);
  assert(asOwner === "applied" && owned.length >= 5 && owned.every((f) => ownedAfter.get(f) !== ownedBefore.get(f)),
    `run by a brain owner that is no superuser, the block alters every reader of its own (${asOwner.slice(0, 80)}; ${owned.length})`);
  await sql.close();
}

console.log("\n[20ax] Migration 106: refused by name without 045; onto a brain at the file before it holding a row of every arm — `literal` refused there and taken after, every row as it was, any other word still refused; a re-apply a no-op (SMD-2891)");
{
  const the106 = MIGRATIONS.find((f) => f.endsWith("_query_log_literal_arm.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "045" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the106 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 106 needs query_log (034) and its arm column (045); this schema lacks them",
    `106 on a schema stopped before 045 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the106 });
  const sql = new SQL({ url: URL_, max: 1 });
  const log = (arm: string | null) => sql`INSERT INTO query_log (kind, tool, query, arm) VALUES ('search', 'search_thoughts', 'upgrade 106', ${arm})`.then(() => "taken", (e: Error) => e.message);
  for (const arm of ["hybrid", "keyword", "current", null]) assert((await log(arm)) === "taken", `[20ax] setup: at the file before it the log takes arm ${arm}`);
  assert(/query_log_arm_check/.test(await log("literal")), "at the file before it the log refuses arm literal");
  const rows = async () => JSON.stringify(await sql`SELECT id, logged_at::text AS t, kind, tool, query, arm FROM query_log ORDER BY id`);
  const check = async () => String((await sql`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'query_log_arm_check'`)[0]?.d);
  const before = await rows();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the106 });
  assert((await rows()) === before, "106 applied: every row as it was");
  assert((await log("literal")) === "taken" && /query_log_arm_check/.test(await log("vector")), "after it the log takes arm literal, and still refuses a word it does not know");
  const rowsBeforeReapply = await rows(), checkBeforeReapply = await check();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the106 });
  assert((await rows()) === rowsBeforeReapply && (await check()) === checkBeforeReapply && /'literal'/.test(checkBeforeReapply), `a re-apply of 106 is a no-op: no row moved, the same check (${checkBeforeReapply})`);
  await sql.close();
}

console.log("\n[20ay] Migration 107: refused by name without 094; onto a populated brain at the file before it — a proposal within the cap lists the same, one over a 26-row chain has that side's takes and lapses unread after it, no row and no audit row moved; a re-apply a no-op (SMD-3036)");
{
  const theFile = MIGRATIONS.find((f) => f.endsWith("_listing_caps_its_walks.sql"))!;  // by name: renumbered when main takes its number
  const number = theFile.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "094" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === theFile }).then(() => "applied", (e: Error) => e.message);
  assert(refused === `migration ${number} needs 094 (list_proposal_writers, ob1_accept_takes, ob1_accept_lapses); this schema lacks it`,
    `${number} on a schema stopped before 094 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < theFile });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = `[${Array.from({ length: OPTS.dim }, (_, i) => (i === 1 ? 1 : 0)).join(",")}]`;
  const agentOf = async (seed: string, label: string, scope: string) => ((await sql`SELECT resolve_agent(${seed.repeat(64)}, ${label}, ${scope}) AS r`)[0].r as { agent_id: string }).agent_id;
  // [20aq]'s two keys, as it made them.
  const HOOK = { name: "hook-key", agent_id: await agentOf("5", "hook-key", "capture"), via: "open-brain", scope: "capture" };
  const WRITER = { name: "writer-key", agent_id: await agentOf("4", "writer-key", "write"), via: "open-brain" };
  let serial = 0;
  const cap = async (content: string, actor: Record<string, unknown>, supersedes?: string) =>
    ((await sql`SELECT upsert_thought(${`upgrade ${number}: ${content} ${++serial}`}::text, ${{ metadata: { source: "mcp" }, actor, ...(actor.scope === "capture" ? { recapture: "keep" } : {}), ...(supersedes ? { supersedes } : {}) }}::jsonb, ${vec}::vector) AS r`)[0].r as { id: string }).id;
  const propose = async (older: string, newer: string) =>
    ((await sql`SELECT record_supersession_proposal(${older}::uuid, ${newer}::uuid, 'newer_supersedes_older', 0.9, '[20ay]', 0.9, 'consolidate:stub@p96') AS id`)[0] as { id: string }).id;
  // Within the cap: the hook's rota proposed over the writer's, its next word onto it.
  const W = await cap("the writer's rota, weekly", WRITER);
  const C = await cap("the hook's rota, daily", HOOK);
  await cap("the hook's next word on the rota", HOOK, C);
  const near = await propose(W, C);
  // Past it: the hook's S proposed over the top of 25 of the hook's rows on the writer's B — 26 below.
  // The hook's pointers planted with the check off, as a brain from before 082 holds them.
  let below = await cap("B, the writer's", WRITER);
  await sql`ALTER TABLE thought_audit DISABLE TRIGGER thought_audit_check_capture_pointer`;
  try { for (let i = 1; i <= 25; i++) below = await cap(`c${i}`, HOOK, below); }
  finally { await sql`ALTER TABLE thought_audit ENABLE TRIGGER thought_audit_check_capture_pointer`; }
  const S = await cap("S, the hook's", HOOK);
  const far = await propose(below, S);
  const listed = async () => JSON.stringify(await sql`SELECT * FROM list_proposal_writers(${sql.array([near, far], "UUID")}::uuid[])`);
  const one = async (pid: string) => (await sql`SELECT * FROM list_proposal_writers(ARRAY[${pid}::uuid])`)[0] as Record<string, unknown>;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, supersedes, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), auditBefore = await audits(), nearBefore = JSON.stringify(await one(near)), farBefore = await one(far);
  assert(farBefore.newer_takes === true && (await sql`SELECT to_regprocedure('ob1_listing_walk_fits(uuid, uuid)') AS f`)[0].f === null,
    `[20ay] setup: before ${number} the listing reads the side over the 26-row chain, and there is no cap (${farBefore.newer_takes})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === theFile });
  const farAfter = await one(far), listedAfter = await listed();
  assert(JSON.stringify(await one(near)) === nearBefore && farAfter.newer_takes === null && farAfter.newer_lapses === null
      && farAfter.older_takes === farBefore.older_takes && farAfter.newer_actor_name === farBefore.newer_actor_name && farAfter.same_capturer === farBefore.same_capturer
      && (await rows()) === before && (await audits()) === auditBefore,
    `${number} applied: the proposal within the cap lists the same; the side over 26 rows has its takes and lapses unread, the rest of its row as before; no row or audit row moved`);
  // A re-apply moves nothing.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === theFile });
  assert((await listed()) === listedAfter && (await rows()) === before && (await audits()) === auditBefore, `a re-apply of ${number} is a no-op`);
  await sql.close();
}

console.log("\n[20az] Migration 108: refused by name without 071; onto a populated brain at the file before it — the keyed rebuild there, no thought, audit or gate row moved by the file; a status write and a source row's write wait for the keyed form's locks, as for the full rebuild's; a set change run by the recipe reaching a session that searched eight times before it; a re-apply a no-op (SMD-3160)");
{
  const the108 = MIGRATIONS.find((f) => f.endsWith("_source_gate_keyed_rebuild.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "071" });
  const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the108 }).then(() => "applied", (e: Error) => e.message);
  assert(refused === "migration 108 needs 071 (ob1_source_gate_reconcile, ob1_rebuild_source_gate); this schema lacks it",
    `108 on a schema stopped before 071 is refused up front, naming what it needs (${refused})`);

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the108 });
  const sql = new SQL({ url: URL_, max: 1 });
  const ticket = async (key: string, type: string) =>
    ((await sql`INSERT INTO thoughts (content, metadata) VALUES (${`upgrade 108: ${key}`}, ${{ source: "linear", issue: key, status: type, status_type: type }}::jsonb) RETURNING id::text AS id`)[0] as { id: string }).id;
  const a = await ticket("UPK-1", "duplicate"), b = await ticket("UPK-2", "started");
  for (const [id, key] of [[a, "UPK-1"], [b, "UPK-2"]]) await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${key}, ${key}, 'text/markdown')`;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const mirror = async () => JSON.stringify(await sql`SELECT thought_id, system, gates FROM ob1_source_gate ORDER BY thought_id`);
  const before = await rows(), auditBefore = await audits(), mirrorBefore = await mirror();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the108 });
  const [fn] = await sql`SELECT to_regprocedure('ob1_rebuild_source_gate_for_types(text[])') IS NOT NULL AS ok`;
  const [r] = await sql`SELECT * FROM ob1_rebuild_source_gate_for_types('{duplicate}')`;
  assert(fn.ok && (await rows()) === before && (await audits()) === auditBefore && (await mirror()) === mirrorBefore && r.written === 0 && r.deleted === 0,
    `108 onto the populated brain: the keyed rebuild there, finding the exact mirror exact (${JSON.stringify(r)}), and no thought, audit or gate row moved`);

  // The keyed form holds SHARE on thoughts and on thought_sources to its
  // transaction's end, as the full rebuild does: a status write and a source
  // row's write in the meantime each wait, here cut at 1 s. The second is the
  // one only thought_sources' lock holds off — a source row recorded meanwhile
  // would take its gate from the set as it was (review pass 1).
  const c = await ticket("UPK-3", "duplicate");
  const holder = new SQL({ url: URL_, max: 1 });
  const errOf = (e: Error) => (e as Error & { errno?: string }).errno ?? (e as Error & { code?: string }).code ?? e.message;
  const cut = (write: (tx: SQL) => Promise<unknown>) => sql.begin(async (tx: SQL) => { await tx.unsafe(`SET LOCAL lock_timeout = '1s'`); await write(tx); return "ran"; }).catch(errOf);
  let waited = "ran", sourceWaited = "ran", after = "unread", sourceAfter = "unread";
  try {
    await holder.unsafe(`BEGIN; SELECT * FROM ob1_rebuild_source_gate_for_types('{duplicate}')`);
    waited = await cut((tx) => tx`UPDATE thoughts SET metadata = metadata || '{"status_type": "completed"}'::jsonb WHERE id = ${b}::uuid`);
    sourceWaited = await cut((tx) => tx`SELECT record_thought_source(${c}::uuid, 'linear', 'UPK-3', 'UPK-3', 'text/markdown')`);
    await holder.unsafe(`COMMIT`);
    await sql`UPDATE thoughts SET metadata = metadata || '{"status_type": "completed"}'::jsonb WHERE id = ${b}::uuid`;
    await sql`SELECT record_thought_source(${c}::uuid, 'linear', 'UPK-3', 'UPK-3', 'text/markdown')`;
    after = String(((await sql`SELECT gates FROM ob1_source_gate WHERE thought_id = ${b}::uuid`)[0] as { gates: boolean }).gates);
    sourceAfter = String(((await sql`SELECT gates FROM ob1_source_gate WHERE thought_id = ${c}::uuid`)[0] as { gates: boolean } | undefined)?.gates ?? "no row");
  } finally {
    await holder.unsafe(`ROLLBACK`).catch(() => undefined);
    await holder.close();
  }
  assert(waited === "55P03" && sourceWaited === "55P03" && after === "true" && sourceAfter === "true",
    `a status write and a source row's write each wait for the keyed form's locks to its transaction's end (${waited}, ${sourceWaited} at a 1 s lock_timeout), and go through after, the mirror following both (${after}, ${sourceAfter})`);

  // A set change as the recipe runs it, against a server's pooled
  // connection: a session that searched eight times with prefer_current
  // before it (a cached generic plan) demotes a ticket of the newly settled
  // type after it — the refresh is what reaches it, as [20aw] shows a session
  // without 105's block keeps the old set (review pass 3).
  const VEC = `[${Array.from({ length: OPTS.dim }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
  const [{ id: kdone }] = await sql`INSERT INTO thoughts (content, metadata, embedding) VALUES ('upgrade 108: UPK-9', ${{ source: "linear", issue: "UPK-9", status: "Kgdone", status_type: "kgdone" }}::jsonb, ${VEC}::vector) RETURNING id::text AS id`;
  await sql`SELECT record_thought_source(${kdone}::uuid, 'linear', 'UPK-9', 'UPK-9', 'text/markdown')`;
  const [sets0] = await sql`SELECT node_lifecycle_types() AS k, node_settled_types() AS st`;
  const warm = new SQL({ url: URL_, max: 1 });
  const demoted = async () => (((await warm`SELECT demoted FROM search_thoughts_current(${VEC}::vector, 'upgrade 108', 0, 10, '{}'::jsonb, 0, 30, NULL) WHERE id = ${kdone}::uuid`)[0] as { demoted: string[] | null } | undefined)?.demoted ?? null);
  const warmBefore: (string[] | null)[] = [];
  for (let i = 0; i < 8; i++) warmBefore.push(await demoted());
  const setSql = (k: string[], st: string[]) => `CREATE OR REPLACE FUNCTION node_lifecycle_types() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT '{${k.join(",")}}'::text[] $$;
    CREATE OR REPLACE FUNCTION node_settled_types() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT '{${st.join(",")}}'::text[] $$;`;
  await sql.begin(async (tx: SQL) => {
    await tx.unsafe(setSql([...(sets0.k as string[]), "kgdone"], [...(sets0.st as string[]), "kgdone"]));
    await tx`SELECT ob1_refresh_set_readers()`;
    await tx`SELECT * FROM ob1_rebuild_source_gate_for_types('{kgdone}')`;
  });
  const warmAfter = await demoted();
  await warm.close();
  const [g9] = await sql`SELECT gates FROM ob1_source_gate WHERE thought_id = ${kdone}::uuid`;
  const [d9] = await sql`SELECT count(*)::int AS n FROM ob1_node_projection_drift()`;
  assert(warmBefore.every((d) => d === null) && warmAfter?.join() === "kgdone" && g9.gates === true && d9.n === 0,
    `a set change run as the recipe says — the set, ob1_refresh_set_readers(), the keyed rebuild — reaches a session that searched eight times before it (${JSON.stringify([warmBefore[0], warmAfter])}), and the gate follows with nothing drifting`);
  // The sets as they were, by the same recipe.
  await sql.begin(async (tx: SQL) => {
    await tx.unsafe(setSql(sets0.k as string[], sets0.st as string[]));
    await tx`SELECT ob1_refresh_set_readers()`;
    await tx`SELECT * FROM ob1_rebuild_source_gate_for_types('{kgdone}')`;
  });

  // A re-apply moves nothing.
  const rowsAgain = await rows(), mirrorAgain = await mirror(), auditsAgain = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the108 });
  assert((await rows()) === rowsAgain && (await mirror()) === mirrorAgain && (await audits()) === auditsAgain, "a re-apply of 108 is a no-op: no thought, gate or audit row moved");
  await sql.close();
}

console.log("\n[20ba] Migration 109: refused by name without 016, 025 or 029; onto a populated brain at the file before it — 070's three-argument listing replaced by one form of four, the proposals planted before it listing the same through a three-argument call after it and selecting by their judge key, no proposal, thought or audit row moved; a re-apply a no-op (SMD-3248)");
{
  const the109 = MIGRATIONS.find((f) => f.endsWith("_listing_selects_a_pass.sql"))!;  // by name: renumbered when main takes its number
  // Each prerequisite in turn (review pass 1: 016's and 025's refusals survived a mutant).
  for (const [stop, needs] of [
    ["016", "migration 109 needs 016 (content_fingerprint_of); this schema lacks it"],
    ["025", "migration 109 needs 025 (thoughts.derived_from); this schema lacks it"],
    ["029", "migration 109 needs 029 (supersession_proposals); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the109 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `109 on a schema stopped before ${stop} is refused up front, naming what it needs (${refused})`);
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the109 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const t: string[] = [];
  for (let i = 0; i < 4; i++) {
    t.push(((await sql`SELECT upsert_thought(${`upgrade 109: thought ${i}`}::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`)[0].r as { id: string }).id);
    await sql`UPDATE thoughts SET created_at = now() - make_interval(days => ${10 - i}::int) WHERE id = ${t[i]}::uuid`;
  }
  // Two passes' proposals, as the canary holds them: an older decide version's and a newer one's.
  const A = "consolidate:h2o-lightning-4b+qwen3.8:27b@p4d1", B = "consolidate:h2o-lightning-4b+qwen3.8:27b@p4d3";
  const propose = async (o: number, n: number, confidence: number, key: string) =>
    ((await sql`SELECT record_supersession_proposal(${t[o]}::uuid, ${t[n]}::uuid, 'newer_supersedes_older', ${confidence}::numeric, 'stub', 0.9, ${key}::text) AS id`)[0] as { id: string }).id;
  const a1 = await propose(0, 1, 0.7, A), a2 = await propose(0, 2, 0.6, A), b1 = await propose(1, 3, 0.9, B);
  const SIG3 = "list_supersession_proposals(text, int, boolean)", SIG4 = "list_supersession_proposals(text, int, boolean, text)";
  const forms = async () => (await sql`
    SELECT to_regprocedure(${SIG3}) IS NOT NULL AS three, to_regprocedure(${SIG4}) IS NOT NULL AS four,
           (SELECT count(*)::int FROM pg_proc WHERE proname = 'list_supersession_proposals') AS n,
           (SELECT prosrc LIKE '%ob1:listing-selects-a-pass%' AND prosrc LIKE '%ob1:listing-flags-the-lineage-pair%' FROM pg_proc WHERE oid = to_regprocedure(${SIG4})) AS sentinels`)[0] as { three: boolean; four: boolean; n: number; sentinels: boolean | null };
  // The listing as a caller from before 109 reads it: three arguments, every status, each row whole.
  const listing = async () => String((await sql`SELECT jsonb_agg(l ORDER BY l.id)::text AS j FROM list_supersession_proposals(NULL::text, 200, NULL::boolean) l`)[0].j);
  const proposals = async () => JSON.stringify(await sql`SELECT id, older_id, newer_id, status, verdict, confidence::text AS c, judge_key, judged_at::text AS j FROM supersession_proposals ORDER BY id`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const pre = await forms();
  const listedBefore = await listing(), proposalsBefore = await proposals(), before = await rows(), auditBefore = await audits();
  assert(pre.three === true && pre.four === false && Number(pre.n) === 1, "before 109 the listing is 070's three-argument form alone");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the109 });

  const post = await forms();
  const byKey = async (key: string | null) => ((await sql`SELECT id::text FROM list_supersession_proposals('pending'::text, 50, NULL::boolean, ${key}::text)`) as { id: string }[]).map((r) => r.id).join();
  assert(post.three === false && post.four === true && Number(post.n) === 1 && post.sentinels === true,
    "…and after: the four-argument form alone, carrying both sentinels, the three-argument one gone");
  assert((await listing()) === listedBefore,
    "the proposals planted before the file list the same after it through a three-argument call — every column, every row");
  assert((await byKey(A)) === [a1, a2].join() && (await byKey(B)) === b1 && (await byKey(null)) === [b1, a1, a2].join(),
    "…and select by their judge key: the older pass's two, the newer's one, every pass on NULL, most confident first");
  assert((await proposals()) === proposalsBefore && (await rows()) === before && (await audits()) === auditBefore,
    "the file is DDL alone: no proposal, thought or audit row moved");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the109 });
  const again = await forms();
  assert(Number(again.n) === 1 && again.sentinels === true && (await listing()) === listedBefore && (await byKey(A)) === [a1, a2].join(),
    "a re-apply is a no-op: one form, the same rows, the same selection");
  await sql.close();
}

console.log("\n[20bb] Migration 110: refused by name without 016, 025 or 029; onto a populated brain at the file before it — 109's four-argument listing replaced by one form of seven, the proposals planted before it listing the same through a four-argument call after it (110's two columns beside), walked page by page with the cursor; no proposal, thought or audit row moved; a re-apply a no-op (SMD-3249)");
{
  const the110 = MIGRATIONS.find((f) => f.endsWith("_listing_pages.sql"))!;  // by name: renumbered when main takes its number
  for (const [stop, needs] of [
    ["016", "migration 110 needs 016 (content_fingerprint_of); this schema lacks it"],
    ["025", "migration 110 needs 025 (thoughts.derived_from); this schema lacks it"],
    ["029", "migration 110 needs 029 (supersession_proposals); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the110 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `110 on a schema stopped before ${stop} is refused up front, naming what it needs (${refused})`);
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the110 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const t: string[] = [];
  for (let i = 0; i < 4; i++) {
    t.push(((await sql`SELECT upsert_thought(${`upgrade 110: thought ${i}`}::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`)[0].r as { id: string }).id);
  }
  // Five proposals over distinct pairs, two of one confidence, under one pass.
  let n = 0;
  for (let i = 0; i < 4 && n < 5; i++) for (let j = 0; j < 4 && n < 5; j++) {
    if (i === j) continue;
    await sql`SELECT record_supersession_proposal(${t[i]}::uuid, ${t[j]}::uuid, 'newer_supersedes_older', ${[0.9, 0.8, 0.8, 0.7, 0.6][n]}::numeric, 'stub', 0.9, 'consolidate:stub@p110')`;
    n++;
  }
  const SIG4 = "list_supersession_proposals(text, int, boolean, text)", SIG7 = "list_supersession_proposals(text, int, boolean, text, numeric, timestamptz, uuid)";
  const forms = async () => (await sql`
    SELECT to_regprocedure(${SIG4}) IS NOT NULL AS four, to_regprocedure(${SIG7}) IS NOT NULL AS seven,
           (SELECT count(*)::int FROM pg_proc WHERE proname = 'list_supersession_proposals') AS n,
           (SELECT prosrc LIKE '%ob1:listing-pages%' AND prosrc LIKE '%ob1:listing-selects-a-pass%' AND prosrc LIKE '%ob1:listing-flags-the-lineage-pair%' FROM pg_proc WHERE oid = to_regprocedure(${SIG7})) AS sentinels`)[0] as { four: boolean; seven: boolean; n: number; sentinels: boolean | null };
  // The listing as a caller from before 110 reads it — four arguments — each row's 109 columns, by name.
  const COLS = "id, status, verdict, confidence, reason, similarity, judge_key, judged_at, reviewed_at, review_note, superseding_id, older_id, older_content, older_created_at, newer_id, newer_content, newer_created_at, older_edited, newer_edited, lineage";
  const listing = async () => String((await sql.unsafe(`SELECT jsonb_agg(l ORDER BY l.id)::text AS j FROM (SELECT ${COLS} FROM list_supersession_proposals(NULL::text, 200, NULL::boolean, NULL::text)) l`))[0].j);
  const proposals = async () => JSON.stringify(await sql`SELECT id, older_id, newer_id, status, verdict, confidence::text AS c, judge_key, judged_at::text AS j FROM supersession_proposals ORDER BY id`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const pre = await forms();
  const listedBefore = await listing(), proposalsBefore = await proposals(), before = await rows(), auditBefore = await audits();
  assert(pre.four === true && pre.seven === false && Number(pre.n) === 1, "before 110 the listing is 109's four-argument form alone");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the110 });

  const post = await forms();
  assert(post.four === false && post.seven === true && Number(post.n) === 1 && post.sentinels === true,
    "…and after: the seven-argument form alone, carrying the three sentinels, the four-argument one gone");
  assert((await listing()) === listedBefore, "the proposals planted before the file list the same after it through a four-argument call — every one of 109's columns, every row");
  // A walk in pages of two with the cursor, as the store reads it: each row once, in the listing's order.
  const order = ((await sql`SELECT id::text FROM supersession_proposals ORDER BY confidence DESC, judged_at, id`) as { id: string }[]).map((r) => r.id);
  const seen: string[] = [];
  let after: string[] | null = null;
  for (let k = 0; k < 10; k++) {
    const page = (await sql`SELECT id::text, page_key, remaining FROM list_supersession_proposals('pending'::text, 2, NULL::boolean, NULL::text, ${after?.[0] ?? null}::numeric, ${after?.[1] ?? null}::timestamptz, ${after?.[2] ?? null}::uuid)`) as { id: string; page_key: string; remaining: string }[];
    seen.push(...page.map((r) => r.id));
    if (!page.length || Number(page[0].remaining) <= page.length) break;
    after = JSON.parse(page[page.length - 1].page_key) as string[];
  }
  assert(seen.join() === order.join() && order.length === 5, `walked in pages of two with the cursor: each of the five once, in the listing's order (${seen.length})`);
  assert((await proposals()) === proposalsBefore && (await rows()) === before && (await audits()) === auditBefore, "the file is DDL alone: no proposal, thought or audit row moved");
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the110 });
  const again = await forms();
  assert(Number(again.n) === 1 && again.sentinels === true && (await listing()) === listedBefore, "a re-apply is a no-op: one form, the same rows");
  await sql.close();
}

console.log("\n[20bc] Migration 111: refused by name without 016, 042, 061, 084 or 102; onto a populated brain at the file before it — a relation, a citation and their lineage planted before it standing as they were, a subject refused as an unregistered kind before and written by record_thought_subject after, with its lineage; no thought or audit row moved; a re-apply a no-op (SMD-3306)");
{
  const the111 = MIGRATIONS.find((f) => f.endsWith("_thought_subject.sql"))!;  // by name: renumbered when main takes its number
  // Each prerequisite in turn, the first missing named.
  for (const [stop, needs] of [
    ["016", "migration 111 needs 016 (content_fingerprint_of); this schema lacks it"],
    ["042", "migration 111 needs 042 (thought_facets); this schema lacks it"],
    ["061", "migration 111 needs 061 (ob1_record_derivation); this schema lacks it"],
    ["084", "migration 111 needs 084 (record_thought_relation); this schema lacks it"],
    ["102", "migration 111 needs 102 (record_thought_relation taking distinct); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the111 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `111 on a schema stopped before ${stop} is refused up front, naming what it needs (${refused})`);
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the111 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const t: string[] = [];
  for (let i = 0; i < 3; i++)
    t.push(((await sql`SELECT upsert_thought(${`upgrade 111: Session summary — SMD-${3300 + i} — thought ${i}`}::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`)[0].r as { id: string }).id);
  const fpOf = async (id: string) => String((await sql`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  // A brain before 111 holds relations, with their lineage, and citations: planted here as the pass and a writer leave them.
  await sql`SELECT record_thought_relation(${t[1]}::uuid, ${t[0]}::uuid, 'evolves', 0.8, 'consolidate:h2o-lightning-4b+qwen3.8:27b@p4d4', NULL::uuid, ${await fpOf(t[0])}::text, ${await fpOf(t[1])}::text, NULL::jsonb)`;
  await sql`INSERT INTO thought_facets (thought_id, kind, payload) VALUES (${t[2]}::uuid, 'citation', ${{ text: "rests on thought 0", stance: "stated", source_id: t[0] }}::jsonb)`;
  const facets = async () => JSON.stringify(await sql`SELECT id, thought_id, kind, payload, valid_until::text AS v FROM thought_facets ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_kind, artifact_id, input_ids, input_fingerprints, produced_by, recipe FROM derivations ORDER BY id`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const facetsBefore = await facets(), lineageBefore = await lineage(), before = await rows(), auditBefore = await audits();
  const unregistered = await sql`INSERT INTO thought_facets (thought_id, kind, payload) VALUES (${t[0]}::uuid, 'subject', ${{ key: "ticket:SMD-3300", by: "first_line", judge_key: "subject:x@p1" }}::jsonb)`.then(() => "admitted", (e: Error) => e.message);
  assert(/is not a registered facet kind/.test(unregistered) && JSON.parse(facetsBefore).length === 2, `before 111 a subject is not a registered kind (${unregistered.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the111 });

  assert((await facets()) === facetsBefore && (await lineage()) === lineageBefore && (await rows()) === before && (await audits()) === auditBefore,
    "the file moves nothing it finds: the relation and the citation, their lineage, every thought and audit row stand as they were");
  const w = (await sql`SELECT record_thought_subject(${t[0]}::uuid, 'ticket:SMD-3300', 'first_line', 'subject:qwen3.8:27b@p1', NULL::uuid, ${await fpOf(t[0])}::text, NULL::jsonb) AS r`)[0].r as { action: string; id: string };
  const [row] = (await sql`SELECT artifact_kind AS k, input_ids::text[] AS i FROM derivations WHERE artifact_kind = 'subject' AND artifact_id = ${w.id}::uuid`) as { k: string; i: string[] }[];
  assert(w.action === "added" && row?.k === "subject" && row?.i.join() === t[0], `after it, record_thought_subject writes a subject with its lineage row (${JSON.stringify(w)})`);
  const facetsAfter = await facets(), lineageAfter = await lineage();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the111 });
  assert((await facets()) === facetsAfter && (await lineage()) === lineageAfter && (await rows()) === before,
    "a re-apply is a no-op: every facet, lineage row and thought as it was");
  await sql.close();
}

console.log("\n[20bd] Migration 112: onto a populated brain at the file before it — thoughts with metadata, a caller's client_key among them, standing as they were, and one thought per key after it; rows a caller left sharing a key refused by name, nothing built, then applied once they are cleared; a re-apply a no-op (SMD-3314)");
{
  const the112 = MIGRATIONS.find((f) => f.endsWith("_thought_client_key.sql"))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the112 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const actor = { name: "laptop", via: "open-brain" };
  const key = "0d3f4e1a-2b3c-4d5e-8f60-718293a4b5c6";
  // A brain before 112: a caller's metadata could set client_key like any key of its own (SMD-2014).
  for (const [i, meta] of [{ source: "mcp" }, { source: "mcp", client_key: key }, { source: "mcp", note: "kept" }].entries())
    await sql`SELECT upsert_thought(${`upgrade 112: thought ${i}`}::text, ${{ metadata: meta, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const index = async () => String((await sql`SELECT pg_get_indexdef(to_regclass('thoughts_client_key_unique')) AS d`)[0].d ?? "");

  // A second row sharing the key: refused by name, nothing built, nothing recorded.
  await sql`SELECT upsert_thought('upgrade 112: a second caller''s copy of the key'::text, ${{ metadata: { source: "mcp", client_key: key }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(3)}::vector) AS r`;
  const shared = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the112 }).then(() => "applied", (e: Error) => e.message);
  assert(/^migration 112: 1 metadata\.client_key value\(s\) are kept by more than one thought \(the first: 0d3f4e1a-/.test(shared) && (await index()) === "",
    `rows sharing a key: refused by name, no index built (${shared.slice(0, 100)})`);
  await sql`UPDATE thoughts SET metadata = metadata - 'client_key' WHERE content = 'upgrade 112: a second caller''s copy of the key'`;

  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the112 });
  assert((await rows()) === before && (await audits()) === auditBefore && /^CREATE UNIQUE INDEX thoughts_client_key_unique /.test(await index()),
    "cleared, the file builds the index and moves nothing it finds: every thought and audit row as it was, the caller's key kept");
  const dup = await sql`SELECT upsert_thought('upgrade 112: a third copy'::text, ${{ metadata: { source: "mcp", client_key: key }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(4)}::vector) AS r`.then(() => "admitted", (e: Error) => e.message);
  assert(/thoughts_client_key_unique/.test(dup), `after it, one thought per key (${dup.slice(0, 80)})`);
  const moved = await sql`UPDATE thoughts SET metadata = metadata || ${{ client_key: "0d3f4e1a-2b3c-4d5e-8f60-718293a4b5c7" }}::jsonb WHERE content = 'upgrade 112: thought 1'`.then(() => "applied", (e: Error) => e.message);
  assert(/^client_key is set once: thought /.test(moved), `…and the caller's key, kept from before, is set once: a write moving it refused (${moved.slice(0, 80)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the112 });
  assert((await rows()) === before && /^CREATE UNIQUE INDEX thoughts_client_key_unique /.test(await index()), "a re-apply is a no-op");
  await sql.close();
}

console.log("\n[20be] Migration 113: refused by name without 015, 016 or 111; onto a populated brain at the file before it — thoughts, a subject and the extraction pool standing as they were, and no subject claim until a pool is named; after it a new or edited thought joins the named pool, a metadata edit does not unless it changes metadata.ticket or metadata.issue, and close_thought_subject closes the subject read; a re-apply is a no-op (SMD-3306)");
{
  const the113 = MIGRATIONS.find((f) => f.endsWith("_subject_pool.sql"))!;  // by name: renumbered when main takes its number
  // Each prerequisite in turn, the first missing named.
  for (const [stop, needs] of [
    ["015", "migration 113 needs 015 (claim_thoughts); this schema lacks it"],
    ["016", "migration 113 needs 016 (requeue_thought_work); this schema lacks it"],
    ["111", "migration 113 needs 111 (record_thought_subject); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the113 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `113 on a schema stopped before ${stop} is refused up front, naming what it needs (${refused})`);
  }
  // A database not UTF8 is refused by name, before anything else: the file holds no escape a SQL_ASCII server cannot
  // read (review pass 6, run-it: it failed on them, "conversion between UTF8 and SQL_ASCII is not supported").
  {
    const admin = new SQL({ url: URL_, max: 1 });
    const ascii = new URL(URL_);
    ascii.pathname = "/ob1_up113_ascii";
    try {
      await admin.unsafe("DROP DATABASE IF EXISTS ob1_up113_ascii");
      await admin.unsafe("CREATE DATABASE ob1_up113_ascii ENCODING 'SQL_ASCII' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'");
      const refusedAscii = await applyMigrations(ascii.toString(), { ...OPTS, only: (f) => f === the113 }).then(() => "applied", (e: Error) => e.message);
      assert(refusedAscii === "migration 113 needs a UTF8 database; this one's encoding is SQL_ASCII",
        `113 on a SQL_ASCII database is refused by name (${refusedAscii.slice(0, 120)})`);
    } finally {
      await admin.unsafe("DROP DATABASE IF EXISTS ob1_up113_ascii").catch(() => {});
      await admin.close();
    }
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the113 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const actor = { name: "laptop", via: "open-brain" };
  const POOL = "subjects:r1.2:p2r";
  // A brain before 113: the extraction pool named, so its trigger enqueues; a subject the sweep wrote.
  await sql`INSERT INTO ob1_config (key, value) VALUES ('entity_extraction_key', 'extract:x@p2')`;
  const t: string[] = [];
  for (let i = 0; i < 2; i++)
    t.push(((await sql`SELECT upsert_thought(${`upgrade 113: thought ${i}`}::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`)[0].r as { id: string }).id);
  const fpOf = async (id: string) => String((await sql`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const subject = (await sql`SELECT record_thought_subject(${t[0]}::uuid, 'phrase:upgrade', 'model', 'subject:x@p2', NULL::uuid, ${await fpOf(t[0])}::text, NULL::jsonb) AS r`)[0].r as { id: string };
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const facets = async () => JSON.stringify(await sql`SELECT id, thought_id, kind, payload, valid_until::text AS v FROM thought_facets ORDER BY id`);
  const claims = async () => JSON.stringify(await sql`SELECT thought_id, work_type, status FROM thought_work_claims ORDER BY thought_id, work_type`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = await rows(), facetsBefore = await facets(), claimsBefore = await claims(), auditBefore = await audits();

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the113 });

  assert((await rows()) === before && (await facets()) === facetsBefore && (await claims()) === claimsBefore && (await audits()) === auditBefore,
    "the file moves nothing it finds: every thought, facet, claim and audit row stands as it was");
  const inPool = async (id: string) => String((await sql`SELECT status FROM thought_work_claims WHERE thought_id = ${id}::uuid AND work_type = ${POOL}`)[0]?.status ?? "none");
  const third = ((await sql`SELECT upsert_thought('upgrade 113: thought 2, before a pool is named'::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(2)}::vector) AS r`)[0].r as { id: string }).id;
  assert((await inPool(third)) === "none", "no pool named: a new thought joins none");
  await sql`INSERT INTO ob1_config (key, value) VALUES ('subject_pool_key', ${POOL})`;
  const fourth = ((await sql`SELECT upsert_thought('upgrade 113: thought 3, after'::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(3)}::vector) AS r`)[0].r as { id: string }).id;
  await sql`UPDATE thought_work_claims SET status = 'succeeded', finished_at = now() WHERE thought_id = ${fourth}::uuid AND work_type = ${POOL}`;
  await sql`SELECT update_thought(${t[1]}::uuid, 'upgrade 113: thought 1, edited')`;
  await sql`UPDATE thoughts SET metadata = metadata || '{"note": "a metadata edit"}'::jsonb WHERE id = ${third}::uuid`;
  assert((await inPool(t[1])) === "pending" && (await inPool(third)) === "none" && (await inPool(fourth)) === "succeeded",
    "after it, with a pool named, an edited thought joins it; a metadata edit does not");
  await sql`UPDATE thoughts SET metadata = metadata || '{"issue": "SMD-113"}'::jsonb WHERE id = ${third}::uuid`;
  assert((await inPool(third)) === "pending", "…but filing it under a ticket does: the metadata rule reads it");
  await sql`SELECT update_thought(${fourth}::uuid, 'upgrade 113: thought 3, edited after it was asked')`;
  assert((await inPool(fourth)) === "pending", "…and a thought finished in the pool is put back in it once its text changes");
  const closed = (await sql`SELECT close_thought_subject(${t[0]}::uuid, ${subject.id}::uuid, ${await fpOf(t[0])}::text) AS c`)[0].c as { action: string; id: string };
  assert(closed.action === "closed" && closed.id === subject.id, `close_thought_subject closes the subject read (${JSON.stringify(closed)})`);
  // The door 113 redefines, on the upgraded brain: a model's subject on a thought filed under a ticket is refused as
  // stale, the ticket's rule subject written (review pass 5).
  const door = async (id: string, key: string, by: string) =>
    (await sql`SELECT record_thought_subject(${id}::uuid, ${key}, ${by}, ${`subject:${by}@r1`}, NULL, ${await fpOf(id)}, NULL) AS r`)[0].r as { action: string; stale?: boolean };
  const [modelUp, ruleUp] = [await door(third, "phrase:an upgraded note", "model"), await door(third, "ticket:SMD-113", "metadata")];
  assert(modelUp.action === "none" && modelUp.stale === true && ruleUp.action === "added",
    `the door 113 redefines: a model's subject on a thought filed under a ticket refused as stale, the rule's at its ticket added (${modelUp.action}, ${ruleUp.action})`);
  const after = await rows(), facetsAfter = await facets(), claimsAfter = await claims();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the113 });
  assert((await rows()) === after && (await facets()) === facetsAfter && (await claims()) === claimsAfter, "a re-apply is a no-op: every thought, facet and claim as it was");
  await sql.close();
  // A naming waits for the writers of this database's thoughts alone: a template copy of the brain, its thoughts the
  // same relation by oid, a capture open in it, holds up no naming here (review pass 7, run-it: without the lock read's
  // database filter it listed that writer, and the wait, which has no end of its own, would wait on it). Bounded by a
  // stop, should it wait.
  {
    // A brain of its own, at 113, whose copy is made with no session on it: the suite's database has the earlier
    // sections' sessions on it.
    const pg = new URL(URL_), brain = new URL(URL_), copy = new URL(URL_);
    pg.pathname = "/postgres";
    brain.pathname = "/ob1_up113_brain";
    copy.pathname = "/ob1_up113_copy";
    const admin = new SQL({ url: pg.toString(), max: 1 });
    const copyClient = new SQL({ url: copy.toString(), max: 1 });
    try {
      await admin.unsafe("DROP DATABASE IF EXISTS ob1_up113_copy");
      await admin.unsafe("DROP DATABASE IF EXISTS ob1_up113_brain");
      await admin.unsafe("CREATE DATABASE ob1_up113_brain");
      await applyMigrations(brain.toString(), OPTS);
      await admin.unsafe("CREATE DATABASE ob1_up113_copy TEMPLATE ob1_up113_brain");
      const w = await copyClient.reserve();
      await w`BEGIN`;
      await w`SELECT upsert_thought('upgrade 113: a capture open in a copy of the brain'::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(5)}::vector)`;
      const bound = new AbortController();
      const timer = setTimeout(() => bound.abort(), 10_000);
      const lines: string[] = [];
      const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", OB1_LLM_BASE_URL: "http://127.0.0.1:9/v1", OB1_LLM_LOCAL: "1", OB1_METADATA_MODEL: "stub-meta", OB1_JUDGE_MODEL: "stub-judge" };
      const code = await sweepSubjects({ url: brain.toString(), env, model: false, switchKey: true, signal: bound.signal, writer: { out: (l) => lines.push(l), err: (l) => lines.push(l) } })
        .finally(() => clearTimeout(timer));
      await w`ROLLBACK`;
      w.release();
      assert(code === 0 && !lines.some((l) => /waiting for/.test(l)),
        `a capture open in a template copy of the brain holds up no naming here (exit ${code}: ${lines.find((l) => /waiting|stopped/.test(l))?.trim().slice(0, 100) ?? "no wait"})`);
    } finally {
      await copyClient.close({ timeout: 5 });
      await admin.unsafe("DROP DATABASE IF EXISTS ob1_up113_copy").catch(() => {});
      await admin.unsafe("DROP DATABASE IF EXISTS ob1_up113_brain").catch(() => {});
      await admin.close();
    }
  }
}

console.log("\n[20bf] Migration 114: refused by name without 008, 029, 046 or 050; onto a populated brain at the file before it — proposals decided before it, the reviewer backfilled from the audit for an accept that wrote its pointer and a reject that cleared one, none guessed for a reject that cleared nothing; no thought, audit row or decision moved; a decision after it stamped with its key; a re-apply a no-op (SMD-2608)");
{
  const the114 = MIGRATIONS.find((f) => f.endsWith("_proposal_reviewer.sql"))!;  // by name: renumbered when main takes its number
  for (const [stop, needs] of [
    ["008", "migration 114 needs 008 (ob1_current_actor); this schema lacks it"],
    ["029", "migration 114 needs 029 (supersession_proposals); this schema lacks it"],
    ["046", "migration 114 needs 046 (ob1_registry_kind); this schema lacks it"],
    ["050", "migration 114 needs 050 (thought_audit.seq); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the114 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `114 on a schema stopped before ${stop} is refused up front, naming what it needs (${refused})`);
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the114 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const t: string[] = [];
  for (let i = 0; i < 10; i++)
    t.push(((await sql`SELECT upsert_thought(${`upgrade 114: thought ${i}`}::text, ${{ metadata: { source: "mcp" }, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`)[0].r as { id: string }).id);
  const [{ id: agent }] = await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-114-operator', 'operator') RETURNING canonical_agent_id::text AS id`;
  const OPERATOR = { name: "upgrade-114-operator", via: "consolidate", agent_id: agent };
  // A second key clears what the first accepted: the backfill must name the clear's own row, by its time.
  const [{ id: agent2 }] = await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-114-agent', 'agent') RETURNING canonical_agent_id::text AS id`;
  const AGENT = { name: "upgrade-114-agent", via: "open-brain-api", agent_id: agent2 };
  const propose = async (o: number, n: number) =>
    String((await sql`SELECT record_supersession_proposal(${t[o]}::uuid, ${t[n]}::uuid, 'newer_supersedes_older', 0.9, 'stub', 0.9, 'consolidate:stub@p1') AS id`)[0].id);
  const review = async (id: string, decision: string, actor: object = OPERATOR) =>
    (await sql`SELECT review_supersession_proposal(${id}::uuid, ${decision}, 'decided before 114', NULL, ${actor}::jsonb, false) AS r`)[0].r as { ok: boolean; cleared?: boolean };
  // Before 114: an accept that writes its pointer, an accept then a clearing reject, a reject that clears nothing.
  // reRejected: cleared by one key, then rejected again by another, clearing nothing — the clear's row is an earlier
  // decision's, and the standing one has none.
  const accepted = await propose(0, 1), cleared = await propose(2, 3), plain = await propose(4, 5), reRejected = await propose(3, 5);
  const decisions = [await review(accepted, "accept"), await review(cleared, "accept"), await review(cleared, "reject", AGENT), await review(plain, "reject"),
    await review(reRejected, "accept"), await review(reRejected, "reject", AGENT), await review(reRejected, "reject")];
  // The audit's kind is not always a key's at its decision: a keyless accept under a classified name (055 reads the
  // kind by name), and a key classified after it decided, its audit row's kind filled in by 046's backfill.
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('consolidate', 'operator')`;
  const keyless = await propose(6, 7), lateKind = await propose(8, 9);
  const [{ id: late }] = await sql`INSERT INTO ob1_agents (label) VALUES ('upgrade-114-late') RETURNING canonical_agent_id::text AS id`;
  const LATE = { name: "upgrade-114-late", via: "consolidate", agent_id: late };
  decisions.push(await review(keyless, "accept", { name: "consolidate", via: "consolidate" }), await review(lateKind, "accept", LATE));
  await sql`SELECT set_agent_kind('upgrade-114-late', 'agent')`;
  await sql`SELECT backfill_thought_audit_events(NULL)`;
  const auditKinds = await sql`SELECT actor_name, actor_kind, backfilled_at IS NOT NULL AS late FROM thought_audit WHERE actor_name IN ('consolidate', 'upgrade-114-late') AND diff ? 'supersedes' ORDER BY actor_name`;
  assert(JSON.stringify(auditKinds) === JSON.stringify([{ actor_name: "consolidate", actor_kind: "operator", late: false }, { actor_name: "upgrade-114-late", actor_kind: "agent", late: true }]),
    `before 114 the audit holds a kind for both: the keyless accept's from the name, the late key's filled in (${JSON.stringify(auditKinds)})`);
  assert(decisions.every((d) => d.ok) && decisions[2].cleared === true && decisions[3].cleared === false && decisions[5].cleared === true && decisions[6].cleared === false,
    `the decisions before 114: an accept, a clearing reject, a reject clearing nothing, and a clear then a reject clearing nothing (${JSON.stringify(decisions)})`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, supersedes, updated_at::text AS u FROM thoughts ORDER BY id`);
  const decided = async () => JSON.stringify(await sql`SELECT id, status, reviewed_at::text AS r, review_note, superseding_id, pointer_written FROM supersession_proposals ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const before = { rows: await rows(), decided: await decided(), audits: await audits() };

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the114 });
  const who = async (id: string) => JSON.stringify((await sql`SELECT reviewed_by AS by, reviewed_by_agent_id::text AS agent, reviewed_by_kind AS kind FROM supersession_proposals WHERE id = ${id}::uuid`)[0]);
  const named = JSON.stringify({ by: OPERATOR.name, agent, kind: "operator" }), none = JSON.stringify({ by: null, agent: null, kind: null });
  const namedAgent = JSON.stringify({ by: AGENT.name, agent: agent2, kind: "agent" });
  assert((await who(keyless)) === JSON.stringify({ by: "consolidate", agent: null, kind: null }) && (await who(lateKind)) === JSON.stringify({ by: LATE.name, agent: late, kind: null }),
    `the backfill takes no kind from a name alone, nor one the audit filled in after the decision (${await who(keyless)}, ${await who(lateKind)})`);
  assert((await who(accepted)) === named && (await who(cleared)) === namedAgent && (await who(plain)) === none && (await who(reRejected)) === none,
    `the backfill names the reviewer the audit holds — the accept's write, and the clearing reject's by the other key, not the accept before it — and none for a reject that cleared nothing, after a clear or not (${await who(accepted)}, ${await who(cleared)}, ${await who(plain)}, ${await who(reRejected)})`);
  assert((await rows()) === before.rows && (await decided()) === before.decided && (await audits()) === before.audits,
    "nothing else moved: every thought, every decision and the audit's rows as they were");
  // After it, a reject that clears nothing records its key — the case SMD-2608 found recording nothing.
  const later = await propose(1, 4);
  await review(later, "reject");
  assert((await who(later)) === named, `after 114 a reject that clears nothing records the key that decided it (${await who(later)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the114 });
  assert((await who(later)) === named && (await who(plain)) === none, "a re-apply a no-op: the stamped row kept, none guessed");
  await sql.close();
}

console.log("\n[20bg] Migration 115: onto a populated brain at the file before it — thoughts and their audit standing as they were; refused by name without 061's ob1_actor_agent_id, nothing created; then applied: a claim taken, another holder refused, the claims grant group issued by --grant; a re-apply a no-op, the claims kept (SMD-3597)");
{
  const the115 = MIGRATIONS.find((f) => /^\d{3}_work_claims\.sql$/.test(f))!;  // by name: renumbered when main takes its number ("_work_claims.sql" alone also ends 015's)
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the115 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const actor = { name: "laptop", via: "open-brain" };
  for (const i of [0, 1, 2])
    await sql`SELECT upsert_thought(${`upgrade 115: thought ${i} about SMD-9201`}::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const table = async () => String((await sql`SELECT to_regclass('work_claims')::text AS t`)[0].t ?? "");

  // Without 061's agent reader: refused by name, nothing created.
  await sql`ALTER FUNCTION ob1_actor_agent_id() RENAME TO ob1_actor_agent_id_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the115 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_actor_agent_id_away() RENAME TO ob1_actor_agent_id`;
  assert(/^migration 115 needs 061 \(ob1_actor_agent_id\); this schema lacks it/.test(without) && (await table()) === "",
    `without 061's ob1_actor_agent_id: refused by name, no table created (${without.slice(0, 80)})`);

  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the115 });
  type Answer = { outcome: string; code: string | null; claim: { id: string; holder: string } | null };
  const claimed = ((await sql`SELECT claim_work('smd-9201', NULL, NULL, 14400, NULL, ${actor}::jsonb) AS r`)[0] as { r: Answer }).r;
  const other = ((await sql`SELECT claim_work('SMD-9201', 'PR 1', NULL, 14400, NULL, ${{ name: "desktop" }}::jsonb) AS r`)[0] as { r: Answer }).r;
  assert((await rows()) === before && (await audits()) === auditBefore && claimed.outcome === "claimed" && claimed.claim?.holder === "laptop" && other.outcome === "refused" && other.code === "WORK_CLAIMED",
    `applied, the file moves no thought nor audit row; a claim is taken under the envelope's key, and another holder's piece of it refused (${claimed.outcome}, ${other.code})`);
  const grants = grantStatements("ob1_upgrade_probe", { groups: ["claims"] });
  assert(grants.length === 6 && /^GRANT SELECT, INSERT, UPDATE ON work_claims TO "ob1_upgrade_probe";$/.test(grants[0]) && /^GRANT SELECT, INSERT, UPDATE ON work_claim_cap_settings TO "ob1_upgrade_probe";$/.test(grants[1])
      && /^GRANT SELECT, INSERT ON work_claim_waits TO "ob1_upgrade_probe";$/.test(grants[2])
      && /^GRANT SELECT, INSERT, UPDATE ON ticket_approvals TO "ob1_upgrade_probe";$/.test(grants[3]) && /^GRANT SELECT ON approval_deciders TO "ob1_upgrade_probe";$/.test(grants[4])
      && /^GRANT SELECT, INSERT, UPDATE ON ticket_text_provenance TO "ob1_upgrade_probe";$/.test(grants[5]),
    `--grant's claims group is SELECT, INSERT and UPDATE on work_claims, 140's work_claim_cap_settings, 174's ticket_approvals and 176's ticket_text_provenance, SELECT and INSERT on 158's work_claim_waits, and SELECT alone on 174's approval_deciders, no DELETE (${grants.join("; ")})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the115 });
  const kept = Number((await sql`SELECT count(*)::int AS n FROM list_work_claims(ARRAY['SMD-9201'])`)[0].n);
  assert((await rows()) === before && kept === 1, `a re-apply is a no-op: the thoughts as they were, the claim kept (${kept})`);
  await sql.close();
}

console.log("\n[20bh] Migration 116: onto a populated brain at the file before it — thoughts and their audit standing as they were; refused by name without 115's ob1_work_claim_issue, nothing created; then applied: an operator's and an agent's assertion on one thought, the operator's the winner; the priority grant group issued by --grant, the sources SELECT alone; a re-apply a no-op, the assertions and the projection kept (SMD-3663)");
{
  const the116 = MIGRATIONS.find((f) => /^\d{3}_priority_assertions\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the116 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const actor = { name: "upgrade-op", via: "open-brain" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator'), ('upgrade-bot', 'agent')`;
  for (const i of [0, 1])
    await sql`SELECT upsert_thought(${`upgrade 116: thought ${i}`}::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`;
  const target = String((await sql`SELECT id FROM thoughts ORDER BY created_at, id LIMIT 1`)[0].id);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const table = async () => String((await sql`SELECT to_regclass('priority_assertions')::text AS t`)[0].t ?? "");

  // Without 115's ticket reader: refused by name, nothing created.
  await sql`ALTER FUNCTION ob1_work_claim_issue(text) RENAME TO ob1_work_claim_issue_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the116 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_work_claim_issue_away(text) RENAME TO ob1_work_claim_issue`;
  assert(/^migration 116 needs 115 \(ob1_work_claim_issue\); this schema lacks it/.test(without) && (await table()) === "",
    `without 115's ob1_work_claim_issue: refused by name, no table created (${without.slice(0, 80)})`);

  const before = await rows(), auditBefore = await audits();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the116 });
  type Answer = { outcome: string; assertion: { tier_name: string } | null; winner: { maker: { name: string } } | null };
  const op = ((await sql`SELECT assert_priority('thought', ${target}, 3, p_actor => ${{ ...actor, scope: "write" }}::jsonb) AS r`)[0] as { r: Answer }).r;
  const bot = ((await sql`SELECT assert_priority('thought', ${target}, 4, p_actor => ${{ name: "upgrade-bot", scope: "write" }}::jsonb) AS r`)[0] as { r: Answer }).r;
  assert((await rows()) === before && (await audits()) === auditBefore && op.outcome === "asserted" && op.assertion?.tier_name === "operator"
         && bot.outcome === "asserted" && bot.assertion?.tier_name === "agent" && bot.winner?.maker.name === "upgrade-op",
    `applied, the file moves no thought nor audit row; an operator's High and an agent's Urgent on one thought, the operator's the winner (${op.outcome}, ${bot.assertion?.tier_name}, ${bot.winner?.maker.name})`);
  const grants = grantStatements("ob1_upgrade_probe", { groups: ["priority"] });
  // 117's open items join the group (SELECT on open_items and open_item_events), 132's operator's weights (SELECT,
  // INSERT and UPDATE on priority_weight_settings), 133's thought_sources (SELECT: a ticket's row is its ticket's to
  // the writers) and 142's findings (SELECT, INSERT and UPDATE on priority_findings): the statements are the group's
  // whole list.
  assert(grants.length === 9 && grants[0] === `GRANT SELECT, INSERT, UPDATE ON priority_assertions TO "ob1_upgrade_probe";`
         && grants[1] === `GRANT SELECT, INSERT, UPDATE, DELETE ON priority_current TO "ob1_upgrade_probe";`
         && grants[2] === `GRANT SELECT ON priority_sources TO "ob1_upgrade_probe";`
         && grants[3] === `GRANT SELECT, INSERT, UPDATE ON priority_weight_settings TO "ob1_upgrade_probe";`
         && grants[4] === `GRANT SELECT, INSERT, UPDATE, DELETE ON priority_findings TO "ob1_upgrade_probe";`
         && grants[5] === `GRANT SELECT ON ob1_entities TO "ob1_upgrade_probe";`
         && grants[6] === `GRANT SELECT ON open_items TO "ob1_upgrade_probe";` && grants[7] === `GRANT SELECT ON open_item_events TO "ob1_upgrade_probe";`
         && grants[8] === `GRANT SELECT ON thought_sources TO "ob1_upgrade_probe";`,
    `--grant's priority group: SELECT, INSERT and UPDATE on the assertions, all four on the projection, SELECT alone on the sources and on the entities an assertion may name, SELECT, INSERT and UPDATE on the operator's weights and on the review's findings, SELECT on the source rows (${grants.join("; ")})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the116 });
  const kept = Number((await sql`SELECT count(*)::int AS n FROM priority_assertions`)[0].n);
  const drift = Number((await sql`SELECT count(*)::int AS n FROM ob1_priority_projection_drift()`)[0].n);
  assert((await rows()) === before && kept === 2 && drift === 0, `a re-apply is a no-op: the thoughts as they were, both assertions kept, the projection exact (${kept}, drift ${drift})`);
  await sql.close();
}

console.log("\n[20bi] Migration 117: onto a populated brain at the file before it — thoughts, their audit and 116's assertions standing as they were; refused by name without 116's ob1_priority_owns, nothing created; then applied: an open item opened from a thought, noted at its capture time, and a priority stated on it; the items grant group issued by --grant; a re-apply a no-op, the item, its event and the projection kept (SMD-3665)");
{
  const the117 = MIGRATIONS.find((f) => /^\d{3}_open_items\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the117 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const actor = { name: "upgrade-op", via: "open-brain" };
  const W = { ...actor, scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  for (const i of [0, 1])
    await sql`SELECT upsert_thought(${`upgrade 117: thought ${i}`}::text, ${{ metadata: { source: "mcp", action_items: ["renew the passport"] }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`;
  const target = String((await sql`SELECT id FROM thoughts ORDER BY created_at, id LIMIT 1`)[0].id);
  const capturedAt = String((await sql`SELECT created_at::text AS c FROM thoughts WHERE id = ${target}::uuid`)[0].c);
  await sql`SELECT assert_priority('thought', ${target}, 3, p_actor => ${W}::jsonb)`;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const assertions = async () => JSON.stringify(await sql`SELECT id, closed_at FROM priority_assertions ORDER BY seq`);
  const table = async () => String((await sql`SELECT to_regclass('open_items')::text AS t`)[0].t ?? "");

  // Without 116's ownership reader: refused by name, nothing created.
  await sql`ALTER FUNCTION ob1_priority_owns(text, uuid) RENAME TO ob1_priority_owns_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the117 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_priority_owns_away(text, uuid) RENAME TO ob1_priority_owns`;
  assert(/^migration 117 needs 116 \(ob1_priority_owns\); this schema lacks it/.test(without) && (await table()) === "",
    `without 116's ob1_priority_owns: refused by name, no table created (${without.slice(0, 80)})`);

  const before = await rows(), auditBefore = await audits(), assertedBefore = await assertions();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the117 });
  type Opened = { outcome: string; item: { id: string; status: string } | null };
  const opened = ((await sql`SELECT open_item('renew the passport', p_origin_thought => ${target}::uuid, p_actor => ${W}::jsonb) AS r`)[0] as { r: Opened }).r;
  const noted = String((await sql`SELECT noted_at::text AS c FROM open_items WHERE item_id = ${opened.item?.id ?? null}::uuid`)[0]?.c ?? "");
  // Read before the item's own priority, which adds an assertion of its own.
  const unmoved = (await rows()) === before && (await audits()) === auditBefore && (await assertions()) === assertedBefore;
  const prio = ((await sql`SELECT assert_priority('item', ${opened.item?.id ?? ""}, 4, p_actor => ${W}::jsonb) AS r`)[0] as { r: { outcome: string } }).r;
  assert(unmoved
         && opened.outcome === "opened" && opened.item?.status === "open" && noted === capturedAt && prio.outcome === "asserted",
    `applied, the file moves no thought, audit row or assertion; an item opened from a thought, noted at the thought's capture time, takes a priority (${unmoved}, ${opened.outcome}, ${noted === capturedAt}, ${prio.outcome})`);
  const grants = grantStatements("ob1_upgrade_probe", { groups: ["items"] });
  assert(grants.length === 3 && grants[0] === `GRANT SELECT, INSERT ON open_item_events TO "ob1_upgrade_probe";`
         && grants[1] === `GRANT SELECT, INSERT, UPDATE, DELETE ON open_items TO "ob1_upgrade_probe";`
         && grants[2] === `GRANT SELECT, INSERT, UPDATE ON open_item_close_proposals TO "ob1_upgrade_probe";`,
    `--grant's items group: SELECT and INSERT on the events, all four on the projection, SELECT, INSERT and UPDATE on the proposals (${grants.join("; ")})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the117 });
  const kept = Number((await sql`SELECT count(*)::int AS n FROM open_item_events`)[0].n);
  const items = Number((await sql`SELECT count(*)::int AS n FROM open_items`)[0].n);
  const drift = Number((await sql`SELECT count(*)::int AS n FROM ob1_item_projection_drift()`)[0].n);
  assert((await rows()) === before && kept === 1 && items === 1 && drift === 0, `a re-apply is a no-op: the thoughts as they were, the item and its event kept, the projection exact (${kept}, ${items}, drift ${drift})`);
  await sql.close();
}

console.log("\n[20bj] Migration 118: onto a populated brain at the file before it — thoughts, their audit and the claims standing as they were; refused by name without 115's ob1_work_claim_lock, nothing created; then applied: a closed ticket's claims released with the reason, an open ticket's kept; EXECUTE not PUBLIC's; the closedclaims group issued by --grant; a re-apply a no-op, the release still held from PUBLIC (SMD-3600)");
{
  const the118 = MIGRATIONS.find((f) => /^\d{3}_closed_ticket_claims\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the118 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  const board = { name: "upgrade-board", via: "sync-linear.ts" };
  const agent = { name: "upgrade-agent", via: "open-brain" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-board', 'ingested'), ('upgrade-agent', 'agent')`;
  const ticket = (issue: string, status: string, type: string, axis: number) =>
    sql`SELECT upsert_thought(${`${issue} — upgrade 118\nProject: P · Status: ${status}`}::text, ${{ metadata: { source: "linear", issue, status, status_type: type, linear_updated_at: "2026-11-03T00:00:00.000Z" }, actor: board, embedding_model: OPTS.model }}::jsonb, ${vec(axis)}::vector) AS r`;
  await ticket("SMD-9701", "Done", "completed", 0);
  await ticket("SMD-9702", "In Progress", "started", 1);
  for (const issue of ["SMD-9701", "SMD-9702"]) await sql`SELECT claim_work(${issue}::text, NULL, NULL, 14400, NULL, ${agent}::jsonb)`;
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const claims = async () => JSON.stringify(await sql`SELECT issue, released_at IS NULL AS open, release_reason FROM work_claims ORDER BY issue`);
  const fn = async () => String((await sql`SELECT to_regprocedure('release_closed_ticket_claims(text, boolean, jsonb)')::text AS t`)[0].t ?? "");

  // Without 115's lock: refused by name, nothing created.
  await sql`ALTER FUNCTION ob1_work_claim_lock(text) RENAME TO ob1_work_claim_lock_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the118 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_work_claim_lock_away(text) RENAME TO ob1_work_claim_lock`;
  assert(/^migration 118 needs 115 \(ob1_work_claim_lock\); this schema lacks it/.test(without) && (await fn()) === "",
    `without 115's ob1_work_claim_lock: refused by name, no function created (${without.slice(0, 80)})`);

  const before = await rows(), auditBefore = await audits(), claimsBefore = await claims();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the118 });
  assert((await rows()) === before && (await audits()) === auditBefore && (await claims()) === claimsBefore,
    `applied, the file moves no thought, audit row or claim (${claimsBefore})`);
  type Released = { outcome: string; released: { issue: string; release_reason: string; released_by: string }[] };
  const r = ((await sql`SELECT release_closed_ticket_claims('upgrade-run', false, ${board}::jsonb) AS r`)[0] as { r: Released }).r;
  const left = JSON.parse(await claims()) as { issue: string; open: boolean }[];
  assert(r.outcome === "released" && r.released.length === 1 && r.released[0].issue === "SMD-9701" && r.released[0].release_reason === "SMD-9701 closed: Done (completed); upgrade-run"
         && r.released[0].released_by === "upgrade-board" && left.find((c) => c.issue === "SMD-9702")?.open === true,
    `the Done ticket's claim released with the reason, by the caller's key; the open ticket's kept (${JSON.stringify(r.released.map((c) => c.release_reason))})`);
  const publicExec = async () => Boolean((await sql`SELECT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'release_closed_ticket_claims(text, boolean, jsonb)'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS e`)[0].e);
  assert(!(await publicExec()), "EXECUTE on release_closed_ticket_claims is not PUBLIC's");
  const grants = grantStatements("ob1_upgrade_probe", { groups: ["closedclaims"] });
  assert(grants.length === 2 && grants[0] === `GRANT EXECUTE ON FUNCTION release_closed_ticket_claims(text, boolean, jsonb) TO "ob1_upgrade_probe";`
         && grants[1] === `GRANT SELECT, UPDATE ON work_claims TO "ob1_upgrade_probe";`,
    `--grant's closedclaims group: EXECUTE on the release, SELECT and UPDATE on the claims (${grants.join("; ")})`);
  const after = await claims();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the118 });
  assert((await rows()) === before && (await claims()) === after && !(await publicExec()),
    `a re-apply is a no-op: the thoughts and the claims as they were, EXECUTE still not PUBLIC's`);
  await sql.close();
}

console.log("\n[20bk] Migration 119: onto a populated brain at the file before it — an open item due on a date stored at that day's start, as 117 read it; refused by name without 117's ob1_item_due, nothing changed; then applied: the stored due time unmoved, a new bare date due by the end of its day (the next day's start in UTC), a date and time with no offset that instant in UTC; a re-apply a no-op (SMD-3778)");
{
  const the119 = MIGRATIONS.find((f) => /^\d{3}_due_date_end_of_day\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the119 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  type Opened = { outcome: string; item: { id: string } | null };
  const open = async (text: string, due: string) => ((await sql`SELECT open_item(${text}, p_due_at => ${due}, p_actor => ${W}::jsonb) AS r`)[0] as { r: Opened }).r.item?.id ?? "";
  const dueOf = async (id: string) => String((await sql`SELECT to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS d FROM open_items WHERE item_id = ${id}::uuid`)[0]?.d ?? "");
  const before = await open("upgrade 119: renew the passport", "2027-03-01");
  const storedBefore = await dueOf(before);

  // Without 117's reader: refused by name, the old reader left as it was.
  await sql`ALTER FUNCTION ob1_item_due(text) RENAME TO ob1_item_due_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the119 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_item_due_away(text) RENAME TO ob1_item_due`;
  const stillStart = String((await sql`SELECT to_char(ob1_item_due('2027-04-01') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS d`)[0].d);
  assert(/^migration 119 needs 117 \(ob1_item_due, open_items\); this schema lacks it/.test(without) && storedBefore === "2027-03-01T00:00:00Z" && stillStart === "2027-04-01T00:00:00Z",
    `before 119 a bare date is its day's start; without 117's reader the file is refused by name and nothing changes (${without.slice(0, 80)} | ${storedBefore} ${stillStart})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the119 });
  const after = await open("upgrade 119: book the vet", "2027-03-01");
  const timed = await open("upgrade 119: call the dentist", "2027-03-01T17:00:00");
  const endOfYear = await open("upgrade 119: file the return", "2027-12-31");
  assert((await dueOf(before)) === "2027-03-01T00:00:00Z" && (await dueOf(after)) === "2027-03-02T00:00:00Z" && (await dueOf(timed)) === "2027-03-01T17:00:00Z" && (await dueOf(endOfYear)) === "2028-01-01T00:00:00Z",
    `applied: the stored due time unmoved; a new bare date due by its day's end, the next day's start in UTC, across a year's end too; a date and time with no offset that instant in UTC (${await dueOf(before)} | ${await dueOf(after)} | ${await dueOf(timed)} | ${await dueOf(endOfYear)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the119 });
  const again = await open("upgrade 119: water the ferns", "2027-03-01");
  assert((await dueOf(again)) === "2027-03-02T00:00:00Z" && (await dueOf(before)) === "2027-03-01T00:00:00Z", `a re-apply is a no-op: the end-of-day reading kept, the stored time unmoved (${await dueOf(again)})`);
  await sql.close();
}

console.log("\n[20bl] Migration 120: refused by name without 061, 084, 111 or 113; onto a populated brain at the file before it — thoughts with their subjects, a judged relation and their lineage standing as they were, no edge written (the backfill is db/threads.ts's), the judged relation keeping origin judged under 084's index made again with the judge's clause; after it a subject written links its whole thread beside the judge's edge, the judge's door reads its own edge alone, and thread_relink links a thread the upgrade left; a re-apply a no-op (SMD-3306)");
{
  const the120 = MIGRATIONS.find((f) => f.endsWith("_thread_edges.sql"))!;  // by name: renumbered when main takes its number
  // Each prerequisite in turn, the first missing named.
  for (const [stop, needs] of [
    ["061", "migration 120 needs 061 and 064 (ob1_record_derivation); this schema lacks it"],
    ["084", "migration 120 needs 084 (record_thought_relation); this schema lacks it"],
    ["111", "migration 120 needs 111 (subject_key_valid); this schema lacks it"],
    ["113", "migration 120 needs 113 (close_thought_subject); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the120 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `120 on a schema stopped before ${stop} is refused up front, naming what it needs (${refused})`);
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the120 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const capture = async (i: number) =>
    ((await sql`SELECT upsert_thought(${`upgrade 120: a note on its ticket, the ${i}th`}::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`)[0].r as { id: string }).id;
  const t: string[] = [];
  for (let i = 0; i < 4; i++) t.push(await capture(i));
  const fpOf = async (id: string) => String((await sql`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const subject = async (id: string, key: string) =>
    (await sql`SELECT record_thought_subject(${id}::uuid, ${key}::text, 'first_line', 'subject:qwen3.8:27b@p1', NULL::uuid, ${await fpOf(id)}::text, NULL::jsonb) AS r`)[0].r as { action: string };
  // A brain at 119: two threads' subjects written, and the judge's related on the first thread's pair.
  const K1 = "ticket:SMD-3400", K2 = "ticket:SMD-3401";
  for (const [i, key] of [[0, K1], [1, K1], [2, K2], [3, K2]] as const) await subject(t[i], key);
  const judge = () => sql`SELECT record_thought_relation(${t[1]}::uuid, ${t[0]}::uuid, 'related', 0.7, 'consolidate:h2o-lightning-4b+qwen3.8:27b@p4d4', NULL::uuid, ${"fo"}::text, ${"fn"}::text, NULL::jsonb) AS r`;
  await judge();
  const facets = async () => JSON.stringify(await sql`SELECT id, thought_id, kind, payload, valid_until::text AS v FROM thought_facets ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_kind, artifact_id, input_ids, input_fingerprints, produced_by, recipe FROM derivations ORDER BY id`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const facetsBefore = await facets(), lineageBefore = await lineage(), before = await rows(), auditBefore = await audits();

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the120 });

  const index = String((await sql`SELECT pg_get_indexdef(to_regclass('thought_facets_relation_active_uniq')) AS d`)[0].d ?? "");
  const judged = (await sql`SELECT payload->>'origin' AS o FROM thought_facets WHERE kind = 'relation' AND valid_until IS NULL`) as { o: string }[];
  assert((await facets()) === facetsBefore && (await lineage()) === lineageBefore && (await rows()) === before && (await audits()) === auditBefore
         && judged.length === 1 && judged[0].o === "judged" && /NOT \(payload \? 'key'::text\)/.test(index),
    `the file moves nothing it finds and writes no edge: the subjects, the judged relation (origin judged, under 084's index made again with the judge's clause), their lineage, every thought and audit row as they were (${index})`);
  // Each thread in capture order, as the database orders it.
  const order = async (ids: string[]) => ((await sql`SELECT id::text FROM thoughts WHERE id = ANY(${sql.array(ids, "TEXT")}::uuid[]) ORDER BY created_at, id`) as { id: string }[]).map((r) => r.id);
  const edges = async (key: string) =>
    ((await sql`SELECT thought_id::text AS n, payload->>'target' AS o FROM thought_facets WHERE kind = 'relation' AND valid_until IS NULL AND payload->>'key' = ${key} ORDER BY created_at, id`) as { n: string; o: string }[])
      .map((e) => `${e.n}>${e.o}`).sort().join(" ");
  const chain = (ids: string[]) => ids.slice(1).map((id, i) => `${id}>${ids[i]}`).sort().join(" ");
  t.push(await capture(4));
  const added = await subject(t[4], K1);
  const k1 = await order([t[0], t[1], t[4]]);
  const kept = ((await judge())[0].r as { action: string }).action;
  const onPair = ((await sql`SELECT (payload->>'relation') || '/' || (payload->>'origin') AS w FROM thought_facets
      WHERE thought_id = ${t[1]}::uuid AND kind = 'relation' AND valid_until IS NULL AND payload->>'target' = ${t[0]} ORDER BY 1`) as { w: string }[]).map((r) => r.w).join(" ");
  assert(added.action === "added" && (await edges(K1)) === chain(k1) && kept === "kept" && onPair === "evolves/thread related/judged",
    `after it a subject written links its whole thread, the thoughts the upgrade found among it; the judge's related stands beside the thread's evolves on one pair, and its door keeps its own (${kept}, ${onPair})`);
  const backfill = ((await sql`SELECT thread_relink(${K2}, false) AS r`)[0].r as { added: number; closed: number; thoughts: number });
  assert(backfill.added === 1 && backfill.closed === 0 && backfill.thoughts === 2 && (await edges(K2)) === chain(await order([t[2], t[3]])),
    `a thread the upgrade left unlinked is linked by thread_relink, as db/threads.ts calls it (${JSON.stringify(backfill)})`);
  const facetsAfter = await facets(), lineageAfter = await lineage(), rowsAfter = await rows();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the120 });
  assert((await facets()) === facetsAfter && (await lineage()) === lineageAfter && (await rows()) === rowsAfter,
    "a re-apply is a no-op: every facet, edge, lineage row and thought as it was");
  await sql.close();
}

console.log("\n[20bm] Migration 122: onto a populated brain at the file before it — refused by name without 117's open items, nothing made; then applied: an operator's Medium due tomorrow on a ticket passes its High with no date, a child ticket inherits its Urgent parent's level less one, a ticket blocking three open ones takes +1; nothing stored moved; a re-apply a no-op (SMD-3667)");
{
  const the122 = MIGRATIONS.find((f) => /^\d{3}_effective_priority\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the122 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string, links: { relation: string; target: string }[] = []) => {
    const content = `upgrade 122: ${issue}`;
    const meta = { source: "linear", issue, status: "Backlog", status_type: "backlog", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    if (links.length) await sql`SELECT record_source_links(${id}::uuid, 'linear', (${JSON.stringify(links)}::text)::jsonb)`;
  };
  const put = async (key: string, level: number, due: string | null = null) =>
    String(((await sql`SELECT assert_priority('ticket', ${key}, ${level}::int, ${due}::timestamptz, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb) AS r`)[0] as { r: { outcome: string } }).r.outcome);
  for (const t of ["SMD-9501", "SMD-9502", "SMD-9503", "SMD-9505", "SMD-9506", "SMD-9507"]) await ticket(t);
  await ticket("SMD-9504", [{ relation: "child_of", target: "SMD-9503" }]);
  await ticket("SMD-9508", [{ relation: "blocks", target: "SMD-9505" }, { relation: "blocks", target: "SMD-9506" }, { relation: "blocks", target: "SMD-9507" }]);
  const outcomes = [await put("SMD-9501", 2, "2027-03-12T00:00:00Z"), await put("SMD-9502", 3), await put("SMD-9503", 4), await put("SMD-9508", 2)];
  const stored = async () => String((await sql`SELECT md5(string_agg(a::text, '|' ORDER BY a.seq)) AS h FROM priority_assertions a`)[0].h);
  const storedBefore = await stored();

  // Without 117's open items: refused by name, nothing made.
  await sql`ALTER TABLE open_items RENAME TO open_items_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the122 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER TABLE open_items_away RENAME TO open_items`;
  const made = Number((await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'effective_priority'`)[0].n);
  assert(outcomes.every((o) => o === "asserted") && /^migration 122 needs 053, 068 and 117/.test(without) && made === 0,
    `the fixture's four statements asserted; without 117's open items the file is refused by name and nothing is made (${outcomes} | ${without.slice(0, 80)} | ${made})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the122 });
  type Row = { item_key: string; effective: string; inherited_from: { key: string } | null; unblocks: number };
  const asked = JSON.stringify(["SMD-9501", "SMD-9502", "SMD-9504", "SMD-9508"].map((key) => ({ kind: "ticket", key })));
  const read = async () => (await sql`SELECT item_key, effective::text AS effective, inherited_from, unblocks FROM effective_priority((${asked}::text)::jsonb, NULL, '2027-03-10T15:00:00Z')`) as Row[];
  const r = await read();
  const fx = (k: string) => r.find((x) => x.item_key === k);
  assert(Number(fx("SMD-9501")?.effective) === 4 && Number(fx("SMD-9502")?.effective) === 3 && Number(fx("SMD-9504")?.effective) === 3 && fx("SMD-9504")?.inherited_from?.key === "SMD-9503"
         && fx("SMD-9508")?.unblocks === 3 && Number(fx("SMD-9508")?.effective) === 3 && (await stored()) === storedBefore,
    `applied: the Medium due tomorrow (4) passes the High with no date (3); the child inherits its Urgent parent's 3; the blocker of three takes +1; no stored statement moved (${r.map((x) => `${x.item_key} ${x.effective}`).join(", ")})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the122 });
  assert(JSON.stringify(await read()) === JSON.stringify(r), "a re-apply is a no-op: the same read");
  await sql.close();
}

console.log("\n[20bn] Migration 123: onto a populated brain at the file before it — refused by name without 122's effective_priority, nothing made; then applied: the agenda ranks a ticket due tomorrow above its High, leaves the completed one out, and an agenda row logs to query_log; nothing stored moved, the log's search and action rows among it; a re-apply a no-op (SMD-3669)");
{
  const the123 = MIGRATIONS.find((f) => /^\d{3}_agenda\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the123 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string, st = "backlog") => {
    const content = `upgrade 123: ${issue}`;
    const meta = { source: "linear", issue, status: st, status_type: st, project: "Upgrade 123", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
  };
  await ticket("SMD-9601"); await ticket("SMD-9602"); await ticket("SMD-9603", "completed");
  await sql`SELECT assert_priority('ticket', 'SMD-9601', 3, NULL, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  await sql`SELECT assert_priority('ticket', 'SMD-9602', 2, '2027-03-12T00:00:00Z'::timestamptz, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  // The log 123 alters already holds a search row and an action row (review pass 11: it held none, so nothing showed
  // they come through the new column and CHECKs unchanged).
  const target = String((await sql`SELECT id FROM thoughts WHERE content = 'upgrade 123: SMD-9601'`)[0].id);
  await sql`INSERT INTO query_log (kind, tool, query, result_ids) VALUES ('search', 'search_thoughts', 'upgrade 123', ARRAY[${target}::uuid])`;
  await sql`INSERT INTO query_log (kind, tool, target_id) VALUES ('action', 'fetch', ${target}::uuid)`;
  const stored = async () => String((await sql`SELECT md5(string_agg(a::text, '|' ORDER BY a.seq)) AS h FROM priority_assertions a`)[0].h)
    + " " + String((await sql`SELECT md5(string_agg((to_jsonb(q) - 'result_items')::text, '|' ORDER BY q.id)) AS h FROM query_log q WHERE kind <> 'agenda'`)[0].h);
  const storedBefore = await stored();

  // Without 122's read: refused by name, nothing made.
  await sql`ALTER FUNCTION effective_priority(jsonb, jsonb, timestamptz) RENAME TO effective_priority_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the123 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION effective_priority_away(jsonb, jsonb, timestamptz) RENAME TO effective_priority`;
  const made = Number((await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'agenda'`)[0].n);
  const column = Number((await sql`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'query_log' AND column_name = 'result_items'`)[0].n);
  assert(/^migration 123 needs 122 \(effective_priority\)/.test(without) && made === 0 && column === 0,
    `without 122's effective_priority the file is refused by name, and neither the read nor the log's column is made (${without.slice(0, 80)} | ${made} ${column})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the123 });
  const read = async () => ((await sql`SELECT agenda('{"project": "Upgrade 123"}'::jsonb, NULL, 20, false, false, false, NULL, '2027-03-10T15:00:00Z') AS a`)[0] as { a: { items: { key: string; effective: number }[]; total: number } }).a;
  const r = await read();
  await sql`INSERT INTO query_log (kind, tool, result_items) VALUES ('agenda', 'agenda', (${JSON.stringify(r.items.map((i) => ({ kind: "ticket", key: i.key, effective: i.effective })))}::text)::jsonb)`;
  const rows = Number((await sql`SELECT count(*)::int AS n FROM query_log WHERE kind = 'agenda'`)[0].n);
  assert(r.items.map((i) => i.key).join(" ") === "SMD-9602 SMD-9601" && r.total === 2 && rows === 1 && (await stored()) === storedBefore,
    `applied: the Medium due tomorrow ranks above the High, the completed ticket left out; an agenda row logs; no stored statement and no search or action row moved (${r.items.map((i) => `${i.key} ${i.effective}`).join(", ")}; ${rows})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the123 });
  assert(JSON.stringify(await read()) === JSON.stringify(r), "a re-apply is a no-op: the same read");
  await sql.close();
}

console.log("\n[20bo] Migration 124: onto a populated brain at the file before it — refused by name without 123's ob1_item_blockers, nothing made; then applied: one agenda, of nine arguments; a ticket row says its status; a started ticket is left out and counted unless asked; claims_live says how many live claims the brain holds (SMD-4162)");
{
  const the124 = MIGRATIONS.find((f) => /^\d{3}_agenda_unstarted\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the124 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string, status: string, statusType: string) => {
    const content = `upgrade 124: ${issue}`;
    const meta = { source: "linear", issue, status, status_type: statusType, project: "Upgrade 124", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
  };
  await ticket("SMD-9701", "Backlog", "backlog"); await ticket("SMD-9702", "In Progress", "started");
  for (const k of ["SMD-9701", "SMD-9702"]) await sql`SELECT assert_priority('ticket', ${k}, 3, NULL, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  const stored = async () => String((await sql`SELECT md5(string_agg(a::text, '|' ORDER BY a.seq)) AS h FROM priority_assertions a`)[0].h);
  const storedBefore = await stored();
  const agendas = async () => (await sql`SELECT pronargs::int AS n FROM pg_proc WHERE proname = 'agenda' ORDER BY pronargs`).map((r: { n: number }) => r.n).join(",");

  // Without 123's blockers helper: refused by name, 123's agenda left as it was.
  await sql`ALTER FUNCTION ob1_item_blockers(text, text) RENAME TO ob1_item_blockers_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the124 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_item_blockers_away(text, text) RENAME TO ob1_item_blockers`;
  const kept = await agendas();
  assert(/^migration 124 needs 034, 068, 115, 122 and 123 \(query_log, /.test(without) && kept === "8",
    `without 123's ob1_item_blockers the file is refused by name, and 123's eight-argument agenda stays alone (${without.slice(0, 80)} | ${kept})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the124 });
  type A = { items: { key: string; status: string | null; status_type: string | null }[]; total: number; left_out: { started: number }; claims_live: number | null };
  const read = async (started: boolean) => ((await sql`SELECT agenda('{"project": "Upgrade 124"}'::jsonb, NULL, 20, false, false, false, NULL, '2027-03-10T15:00:00Z', ${started}::boolean) AS a`)[0] as { a: A }).a;
  const plain = await read(false), all = await read(true);
  const eight = ((await sql`SELECT agenda('{"project": "Upgrade 124"}'::jsonb, NULL, 20, false, false, false, NULL, '2027-03-10T15:00:00Z') AS a`)[0] as { a: A }).a;
  assert(await agendas() === "9" && plain.items.map((i) => `${i.key} ${i.status} ${i.status_type}`).join(" | ") === "SMD-9701 Backlog backlog" && plain.total === 1
      && plain.left_out.started === 1 && plain.claims_live === 0
      && all.items.map((i) => i.key).sort().join(" ") === "SMD-9701 SMD-9702" && all.left_out.started === 0
      && JSON.stringify(eight) === JSON.stringify(plain) && (await stored()) === storedBefore,
    `applied: one agenda, of nine arguments; the Backlog ticket listed with its status, the In Progress one left out and counted, listed with include_started; 123's eight positional arguments read as the default; no live claim; no stored statement moved (${await agendas()} | ${plain.items.map((i) => `${i.key} ${i.status}`).join(", ")} | started ${plain.left_out.started} | claims_live ${plain.claims_live})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the124 });
  assert(JSON.stringify(await read(false)) === JSON.stringify(plain) && await agendas() === "9", "a re-apply is a no-op: the same read, the one function");
  await sql.close();
}

console.log("\n[20bp] Migration 125: onto a populated brain at the file before it — refused by name without 122's helpers, nothing replaced; then applied: a note whose open item is due tomorrow and stated High reads High +2 from that item, where 122 read it unknown; the agenda's answer unchanged; nothing stored moved; a re-apply a no-op (SMD-4149)");
{
  const the125 = MIGRATIONS.find((f) => /^\d{3}_effective_priority_from_items\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the125 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const note = String((await sql`INSERT INTO thoughts (content) VALUES ('upgrade 125: the bill is due tomorrow') RETURNING id`)[0].id);
  const opened = (await sql`SELECT open_item('pay the bill', NULL, '2027-03-11', ${note}::uuid, NULL, false, (${JSON.stringify(W)}::text)::jsonb) AS r`)[0] as { r: { outcome: string; item: { id: string } } };
  if (opened.r.outcome !== "opened") throw new Error(`[20bp] fixture: open_item answered ${JSON.stringify(opened.r)}`);
  const item = opened.r.item.id;
  await sql`SELECT assert_priority('item', ${item}, 3, NULL, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  const stored = async () => String((await sql`SELECT md5(string_agg(a::text, '|' ORDER BY a.seq)) AS h FROM priority_assertions a`)[0].h)
    + " " + String((await sql`SELECT md5(string_agg(i::text, '|' ORDER BY i.item_id)) AS h FROM open_items i`)[0].h);
  const storedBefore = await stored();
  const NOW = "2027-03-10T15:00:00Z";
  const eff = async () => (await sql`SELECT effective::text AS effective, due_from, terms FROM effective_priority((${JSON.stringify([{ kind: "thought", key: note }])}::text)::jsonb, NULL, ${NOW}::timestamptz)`)[0] as { effective: string; due_from: string | null; terms: { term: string; item?: string }[] };
  const agenda = async () => JSON.stringify(((await sql`SELECT agenda('{"source": "items"}'::jsonb, NULL, 20, false, false, false, NULL, ${NOW}::timestamptz) AS a`)[0] as { a: { items: unknown[] } }).a.items);
  const before = await eff();
  const agendaBefore = await agenda();

  // Without 122's helpers: refused by name, nothing replaced.
  await sql`ALTER FUNCTION ob1_priority_counted(text, text, boolean) RENAME TO ob1_priority_counted_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the125 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_priority_counted_away(text, text, boolean) RENAME TO ob1_priority_counted`;
  const made = Number((await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('ob1_priority_due', 'ob1_thought_items')`)[0].n);
  assert(/^migration 125 needs 122 \(effective_priority's helpers\)/.test(without) && made === 0,
    `without 122's helpers the file is refused by name, and neither helper is made (${without.slice(0, 80)} | ${made})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the125 });
  const after = await eff();
  assert(Number(before.effective) === 2 && before.terms.map((t) => t.term).join(" ") === "unknown"
         && Number(after.effective) === 5 && after.due_from === "from_items" && after.terms.map((t) => t.term).join(" ") === "from_items urgency" && after.terms.every((t) => t.item === item)
         && (await agenda()) === agendaBefore && (await stored()) === storedBefore,
    `applied: the note read unknown 2 under 122 and now reads its open item's High plus +2, each term naming the item; the agenda's answer and every stored statement and item unmoved (${before.effective} → ${after.effective}, ${after.terms.map((t) => t.term).join(" ")})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the125 });
  assert(JSON.stringify(await eff()) === JSON.stringify(after), "a re-apply is a no-op: the same read");
  await sql.close();
}

console.log("\n[20bq] Migration 126: onto a populated brain at the file before it — refused by name without 123's ob1_item_blockers, nothing made; then applied: one agenda, of nine arguments, reading named tickets alone with the settled and missing ones beside; an agenda row logged before kept, a plan_context row taken; a re-apply a no-op (SMD-2684)");
{
  const the126 = MIGRATIONS.find((f) => /^\d{3}_plan_context\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the126 });
  const sql = new SQL({ url: URL_, max: 1 });
  const ticket = async (issue: string, status: string, statusType: string) => {
    const content = `upgrade 126: ${issue}`;
    const meta = { source: "linear", issue, status, status_type: statusType, project: "Upgrade 126", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
  };
  await ticket("SMD-9711", "Backlog", "backlog"); await ticket("SMD-9712", "Done", "completed");
  await sql`INSERT INTO query_log (kind, tool, match_count, filter, result_items) VALUES ('agenda', 'agenda', 20, '{}'::jsonb, '[]'::jsonb)`;
  const agendas = async () => (await sql`SELECT pronargs::int AS n FROM pg_proc WHERE proname = 'agenda' ORDER BY pronargs`).map((r: { n: number }) => r.n).join(",");
  const kindCheck = async () => String((await sql`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'query_log_kind_check'`)[0]?.d ?? "");

  // Without 123's blockers helper: refused by name, 124's agenda and query_log's kinds left as they were.
  const kindsBefore = await kindCheck();
  await sql`ALTER FUNCTION ob1_item_blockers(text, text) RENAME TO ob1_item_blockers_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the126 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_item_blockers_away(text, text) RENAME TO ob1_item_blockers`;
  assert(/^migration 126 needs 034, 068, 115, 122 and 123 \(query_log and its result_items, /.test(without) && await agendas() === "9" && await kindCheck() === kindsBefore && !/plan_context/.test(kindsBefore),
    `without 123's ob1_item_blockers the file is refused by name, 124's agenda and the log's kinds left as they were (${without.slice(0, 80)} | ${await agendas()})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the126 });
  type A = { items: { key: string }[]; keyed: { others: { key: string; status: string | null; status_type: string | null; settled: boolean }[]; missing: string[] } | null };
  const read = async () => ((await sql`SELECT agenda('{"keys": ["SMD-9711", "SMD-9712", "SMD-9719"]}'::jsonb, NULL, 100, true, true, false, NULL, '2027-03-10T15:00:00Z', true) AS a`)[0] as { a: A }).a;
  const named = await read();
  const agendaRows = Number((await sql`SELECT count(*)::int AS n FROM query_log WHERE kind = 'agenda'`)[0].n);
  const took = await sql`INSERT INTO query_log (kind, tool, query, match_count, result_ids, result_items) VALUES ('plan_context', 'plan_context', 'upgrade 126', 8, '{}', '[]'::jsonb)`.then(() => "ok", (e: Error) => e.message);
  assert(await agendas() === "9" && named.items.map((i) => i.key).join(" ") === "SMD-9711"
      && named.keyed?.others.map((o) => `${o.key} ${o.status}/${o.status_type} ${o.settled}`).join(", ") === "SMD-9712 Done/completed true"
      && JSON.stringify(named.keyed?.missing) === '["SMD-9719"]'
      && agendaRows === 1 && took === "ok",
    `applied: one agenda, of nine arguments, the named open ticket listed, the Done one and the unknown key beside; the agenda row logged before kept; a plan_context row taken (${named.items.map((i) => i.key)} | ${JSON.stringify(named.keyed)} | ${agendaRows} | ${took})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the126 });
  assert(JSON.stringify(await read()) === JSON.stringify(named) && await agendas() === "9", "a re-apply is a no-op: the same read, the one function");
  await sql.close();
}

console.log("\n[20br] Migration 127: onto a populated brain at the file before it — refused by name without 125's helpers, nothing replaced; then applied: an overdue note with no stated level, which read 5 above an Urgent ticket at 4, now reads 2.6 below it at 4, its terms the same names; 122's weights passed by name give 125's numbers back; nothing stored moved; a re-apply a no-op (SMD-4177)");
{
  const the127 = MIGRATIONS.find((f) => /^\d{3}_effective_priority_level_first\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the127 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const note = String((await sql`INSERT INTO thoughts (content) VALUES ('upgrade 127: the gutters, two weeks overdue') RETURNING id`)[0].id);
  const opened = (await sql`SELECT open_item('clean the gutters', NULL, '2027-02-24', ${note}::uuid, NULL, false, (${JSON.stringify(W)}::text)::jsonb) AS r`)[0] as { r: { outcome: string } };
  if (opened.r.outcome !== "opened") throw new Error(`[20br] fixture: open_item answered ${JSON.stringify(opened.r)}`);
  const content = "upgrade 127: SMD-9611";
  const meta = { source: "linear", issue: "SMD-9611", status: "Todo", status_type: "unstarted", linear_updated_at: "2027-03-01T00:00:00Z" };
  const row = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
  await sql`SELECT record_thought_source(${row}::uuid, 'linear', 'SMD-9611', ${content}, 'text/markdown')`;
  await sql`SELECT assert_priority('ticket', 'SMD-9611', 4, NULL, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  const stored = async () => String((await sql`SELECT md5(string_agg(a::text, '|' ORDER BY a.seq)) AS h FROM priority_assertions a`)[0].h)
    + " " + String((await sql`SELECT md5(string_agg(i::text, '|' ORDER BY i.item_id)) AS h FROM open_items i`)[0].h);
  const storedBefore = await stored();
  const NOW = "2027-03-10T15:00:00Z";
  const OLD = { soon: 2, week: 1, overdue: 3, unblocks_one: 0.5, unblocks_many: 1 };
  const eff = async (weights: object | null = null) => (await sql`SELECT item_key, effective::text AS effective, terms FROM effective_priority((${JSON.stringify([{ kind: "thought", key: note }, { kind: "ticket", key: "SMD-9611" }])}::text)::jsonb, (${weights === null ? null : JSON.stringify(weights)}::text)::jsonb, ${NOW}::timestamptz)`) as { item_key: string; effective: string; terms: { term: string }[] }[];
  const show = (r: Awaited<ReturnType<typeof eff>>) => r.map((x) => `${Number(x.effective)} ${x.terms.map((t) => t.term).join("+")}`).join(", ");
  const before = await eff();

  // Without 125's helpers: refused by name, nothing replaced.
  const defaultsOf = async () => String((await sql`SELECT pg_get_functiondef('effective_priority(jsonb, jsonb, timestamptz)'::regprocedure) ~ '"overdue": 3,' AS old`)[0].old);
  await sql`ALTER FUNCTION ob1_thought_items(uuid, boolean) RENAME TO ob1_thought_items_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the127 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_thought_items_away(uuid, boolean) RENAME TO ob1_thought_items`;
  const stillOld = await defaultsOf();
  assert(/^migration 127 needs 125 \(effective_priority's from_items helpers\)/.test(without) && stillOld === "true",
    `without 125's helpers the file is refused by name, and 125's read stands (${without.slice(0, 80)} | old defaults ${stillOld})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the127 });
  const after = await eff();
  const asOld = await eff(OLD);
  assert(show(before) === "5 unknown+overdue, 4 level" && show(after) === "2.6 unknown+overdue, 4 level" && show(asOld) === show(before) && (await stored()) === storedBefore,
    `applied: the overdue note goes from above the Urgent ticket (5 over 4) to below it (2.6 under 4), the same terms; 122's weights by name read as before; nothing stored moved (${show(before)} → ${show(after)}; old weights ${show(asOld)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the127 });
  assert(JSON.stringify(await eff()) === JSON.stringify(after), "a re-apply is a no-op: the same read");
  await sql.close();
}

console.log("\n[20bs] Migration 128: onto a populated brain at the file before it — refused by name without effective_priority, nothing made; then applied: the defaults function holds 127's weights, the span is 5.8, and every effective number reads as before; nothing stored moved; a re-apply a no-op (SMD-4194)");
{
  const the128 = MIGRATIONS.find((f) => /^\d{3}_priority_defaults\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the128 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string) => {
    const content = `upgrade 128: ${issue}`;
    const meta = { source: "linear", issue, status: "Todo", status_type: "unstarted", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
  };
  await ticket("SMD-9621"); await ticket("SMD-9622");
  await sql`SELECT assert_priority('ticket', 'SMD-9621', 3, '2027-03-12T00:00:00Z'::timestamptz, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  await sql`SELECT assert_priority('ticket', 'SMD-9622', 2, '2027-03-01T00:00:00Z'::timestamptz, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  const stored = async () => String((await sql`SELECT md5(string_agg(a::text, '|' ORDER BY a.seq)) AS h FROM priority_assertions a`)[0].h);
  const storedBefore = await stored();
  const eff = async () => ((await sql`SELECT item_key, effective::text AS effective FROM effective_priority('[{"kind":"ticket","key":"SMD-9621"},{"kind":"ticket","key":"SMD-9622"}]'::jsonb, NULL, '2027-03-10T15:00:00Z')`) as { item_key: string; effective: string }[])
    .map((r) => `${r.item_key} ${Number(r.effective)}`).join(", ");
  const before = await eff();

  // Without 127's read: refused by name, nothing made.
  await sql`ALTER FUNCTION effective_priority(jsonb, jsonb, timestamptz) RENAME TO effective_priority_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the128 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION effective_priority_away(jsonb, jsonb, timestamptz) RENAME TO effective_priority`;
  const made = Number((await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('ob1_priority_defaults', 'ob1_priority_span')`)[0].n);
  assert(/^migration 128 needs 125 and 127 \(effective_priority and 125's helpers/.test(without) && made === 0,
    `without effective_priority the file is refused by name, and neither function is made (${without.slice(0, 80)} | ${made})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the128 });
  const span = Number((await sql`SELECT ob1_priority_span()::text AS s`)[0].s);
  const overdue = Number(((await sql`SELECT ob1_priority_defaults()->>'overdue' AS o`)[0] as { o: string }).o);
  const after = await eff();
  assert(before === "SMD-9621 3.4, SMD-9622 2.6" && after === before && span === 5.8 && overdue === 0.6 && (await stored()) === storedBefore,
    `applied: the defaults hold 127's weights (overdue ${overdue}), the span is ${span}, and the High due tomorrow and the overdue Medium read as before (${before} → ${after}); nothing stored moved`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the128 });
  assert(await eff() === after && Number((await sql`SELECT ob1_priority_span()::text AS s`)[0].s) === 5.8, "a re-apply is a no-op: the same read, the same span");
  await sql.close();
}

console.log("\n[20bt] Migration 130: refused by name without 111, 113 or 120; onto a populated brain at the file before it — thoughts with their subjects, a thread's edges and their lineage standing as they were, 111's index on the thought alone replaced by one on the thought and key; after it a thought's set stands in each key's thread, a set replaced moving the thought between threads, and 113's door on it a set of one; a re-apply a no-op (SMD-3306)");
{
  const the130 = MIGRATIONS.find((f) => f.endsWith("_subject_sets.sql"))!;  // by name: renumbered when main takes its number
  // Each prerequisite in turn, the first missing named.
  for (const [stop, needs] of [
    ["111", "migration 130 needs 111 (record_thought_subject); this schema lacks it"],
    ["113", "migration 130 needs 113 (close_thought_subject); this schema lacks it"],
    ["120", "migration 130 needs 120 (thread_relink); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only: (f) => f < stop });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the130 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `130 on a schema stopped before ${stop} is refused up front, naming what it needs (${refused})`);
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the130 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const capture = async (i: number) =>
    ((await sql`SELECT upsert_thought(${`upgrade 130: a session note, the ${i}th`}::text, ${{ metadata: { source: "mcp" }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`)[0].r as { id: string }).id;
  const t: string[] = [];
  for (let i = 0; i < 4; i++) t.push(await capture(i));
  const fpOf = async (id: string) => String((await sql`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const JUDGE = "subject:qwen3.8:27b@p2r";
  const subject = async (id: string, key: string | null) =>
    (await sql`SELECT record_thought_subject(${id}::uuid, ${key}::text, 'model', ${JUDGE}, NULL::uuid, ${await fpOf(id)}::text, NULL::jsonb) AS r`)[0].r as { action: string; id?: string };
  // A brain at the file before: two threads, their edges written by 120's triggers as the subjects landed, and history
  // beside them — t[1] keyed K1 first, then K2, leaving a closed subject, its lineage and a closed edge (review pass 3).
  const K1 = "ticket:SMD-3410", K2 = "ticket:SMD-3411", K3 = "pr:3412";
  for (const [i, key] of [[0, K1], [1, K1], [1, K2], [2, K1], [3, K2]] as const) await subject(t[i], key);
  const facets = async () => JSON.stringify(await sql`SELECT id, thought_id, kind, payload, valid_until::text AS v FROM thought_facets ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_kind, artifact_id, input_ids, input_fingerprints, produced_by, recipe FROM derivations ORDER BY id`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const audits = async () => Number((await sql`SELECT count(*)::int AS c FROM thought_audit`)[0].c);
  const facetsBefore = await facets(), lineageBefore = await lineage(), before = await rows(), auditBefore = await audits();
  const oldIndex = String((await sql`SELECT pg_get_indexdef(to_regclass('thought_facets_subject_active_uniq')) AS d`)[0].d ?? "");

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the130 });

  const [idx] = (await sql`SELECT pg_get_indexdef(to_regclass('thought_facets_subject_key_uniq')) AS uniq, to_regclass('thought_facets_subject_active_uniq')::text AS old`) as { uniq: string | null; old: string | null }[];
  assert((await facets()) === facetsBefore && (await lineage()) === lineageBefore && (await rows()) === before && (await audits()) === auditBefore
         && /\(thought_id\)/.test(oldIndex) && /\(thought_id, \(\(payload ->> 'key'::text\)\)\)/.test(idx.uniq ?? "") && idx.old === null,
    `the file moves nothing it finds: the subjects and the threads' edges, standing and closed, their lineage, every thought and audit row as they were; 111's index on the thought (${oldIndex.slice(0, 60)}…) replaced by one on the thought and key (${idx.uniq})`);
  // Each thread in capture order, as the database orders it.
  const order = async (ids: string[]) => ((await sql`SELECT id::text FROM thoughts WHERE id = ANY(${sql.array(ids, "TEXT")}::uuid[]) ORDER BY created_at, id`) as { id: string }[]).map((r) => r.id);
  const edges = async (key: string) =>
    ((await sql`SELECT thought_id::text AS n, payload->>'target' AS o FROM thought_facets WHERE kind = 'relation' AND valid_until IS NULL AND payload->>'key' = ${key} ORDER BY created_at, id`) as { n: string; o: string }[])
      .map((e) => `${e.n}>${e.o}`).sort().join(" ");
  const chain = (ids: string[]) => ids.slice(1).map((id, i) => `${id}>${ids[i]}`).sort().join(" ");
  const sets = async (id: string, keys: string[]) =>
    (await sql`SELECT record_thought_subjects(${id}::uuid, ${sql.array(keys, "TEXT")}::text[], 'model', ${JUDGE}, NULL::uuid, ${await fpOf(id)}::text, NULL::jsonb) AS r`)[0].r as { action: string; added: number; kept: number; closed: number };
  // A session on both tickets, captured after them: a set of two, standing in each thread.
  t.push(await capture(4));
  const both = await sets(t[4], [K2, K1]);
  assert(both.action === "added" && both.added === 2 && (await edges(K1)) === chain(await order([t[0], t[2], t[4]])) && (await edges(K2)) === chain(await order([t[1], t[3], t[4]])),
    `after it a set of two stands in both threads, each linked through the thought (${JSON.stringify(both)})`);
  // Replaced: K1 dropped, K3 written, K2 kept; the thought leaves K1's thread and joins K3's.
  t.push(await capture(5));
  await subject(t[5], K3);
  const moved = await sets(t[4], [K2, K3]);
  assert(moved.action === "replaced" && moved.kept === 1 && moved.added === 1 && moved.closed === 1
         && (await edges(K1)) === chain(await order([t[0], t[2]])) && (await edges(K2)) === chain(await order([t[1], t[3], t[4]])) && (await edges(K3)) === chain(await order([t[4], t[5]])),
    `a set replaced moves the thought between threads, the kept one's standing (${JSON.stringify(moved)})`);
  // 113's door on it: a set of one, 113's answer.
  const one = await subject(t[4], K2);
  const left = ((await sql`SELECT payload->>'key' AS k FROM thought_facets WHERE thought_id = ${t[4]}::uuid AND kind = 'subject' AND valid_until IS NULL`) as { k: string }[]).map((r) => r.k).join();
  assert(one.action === "replaced" && typeof one.id === "string" && left === K2 && (await edges(K3)) === "",
    `record_thought_subject on a thought's set narrows it to its one key, 113's answer (${JSON.stringify(one)})`);
  const facetsAfter = await facets(), lineageAfter = await lineage(), rowsAfter = await rows();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the130 });
  assert((await facets()) === facetsAfter && (await lineage()) === lineageAfter && (await rows()) === rowsAfter,
    "a re-apply is a no-op: every facet, edge, lineage row and thought as it was");
  await sql.close();
}

console.log("\n[20bu] Migration 129: onto a populated brain at the file before it — refused by name without 123's ob1_item_blockers, nothing replaced; then applied: the ten-argument agenda and the nine-argument wrapper; a nine-argument call, as a server before 129 makes, reads as before, in the priority order; the due order lists the overdue ticket first; a re-apply a no-op (SMD-4192)");
{
  const the129 = MIGRATIONS.find((f) => /^\d{3}_agenda_order\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the129 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string, level: number, due: string | null) => {
    const content = `upgrade 129: ${issue}`;
    const meta = { source: "linear", issue, status: "Backlog", status_type: "backlog", project: "Upgrade 129", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    await sql`SELECT assert_priority('ticket', ${issue}, ${level}::int, ${due}::timestamptz, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  };
  // An Urgent with no date, a Low overdue.
  await ticket("SMD-9731", 4, null); await ticket("SMD-9732", 1, "2027-03-01T00:00:00Z");
  const agendas = async () => (await sql`SELECT pronargs::int AS n FROM pg_proc WHERE proname = 'agenda' ORDER BY pronargs`).map((r: { n: number }) => r.n).join(",");
  type A = { items: { key: string }[]; order?: string };
  const nine = async () => ((await sql`SELECT agenda('{"project": "Upgrade 129"}'::jsonb, NULL, 100, false, false, false, NULL, '2027-03-10T15:00:00Z', false) AS a`)[0] as { a: A }).a;
  const keys = (a: A) => a.items.map((i) => i.key).join(" ");
  const before = await nine();

  // Without 123's blockers helper: refused by name, 126's agenda left as it was.
  await sql`ALTER FUNCTION ob1_item_blockers(text, text) RENAME TO ob1_item_blockers_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the129 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_item_blockers_away(text, text) RENAME TO ob1_item_blockers`;
  assert(/^migration 129 needs 034, 068, 115, 122 and 123 \(query_log and its result_items, /.test(without) && await agendas() === "9",
    `without 123's ob1_item_blockers the file is refused by name, 126's agenda left as it was (${without.slice(0, 80)} | ${await agendas()})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the129 });
  const after = await nine();
  const due = ((await sql`SELECT agenda('{"project": "Upgrade 129"}'::jsonb, NULL, 100, false, false, false, NULL, '2027-03-10T15:00:00Z', false, 'due') AS a`)[0] as { a: A }).a;
  assert(await agendas() === "9,10" && keys(before) === "SMD-9731 SMD-9732" && keys(after) === keys(before) && after.order === "priority" && before.order === undefined
      && keys(due) === "SMD-9732 SMD-9731" && due.order === "due",
    `applied: two agendas, the nine-argument wrapper and the ten-argument one; a nine-argument call reads as before, in the priority order; due lists the overdue Low first (${await agendas()} | ${keys(before)} → ${keys(after)} | ${keys(due)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the129 });
  assert(JSON.stringify(await nine()) === JSON.stringify(after) && await agendas() === "9,10", "a re-apply is a no-op: the same read, the same two functions");
  await sql.close();
}

console.log("\n[20bv] Migration 131: onto a populated brain at the file before it — refused by name without 128's ob1_priority_defaults, nothing made; then applied: ob1_priority_span(jsonb) beside 128's, 9 under 122's weights, 5.8 under none, and the agenda under them puts an overdue Medium above a High with no date, which the defaults keep below it; a re-apply a no-op (SMD-4193)");
{
  const the131 = MIGRATIONS.find((f) => /^\d{3}_priority_span_weights\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the131 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string, level: number, due: string | null) => {
    const content = `upgrade 131: ${issue}`;
    const meta = { source: "linear", issue, status: "Backlog", status_type: "backlog", project: "Upgrade 131", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    await sql`SELECT assert_priority('ticket', ${issue}, ${level}::int, ${due}::timestamptz, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  };
  // A High with no date, a Medium overdue.
  await ticket("SMD-9741", 3, null); await ticket("SMD-9742", 2, "2027-03-01T00:00:00Z");
  const W122 = JSON.stringify({ soon: 2, week: 1, overdue: 3, unblocks_one: 0.5, unblocks_many: 1 });
  type A = { items: { key: string; effective: number }[] };
  const agenda = async (weights: string | null) =>
    ((await sql`SELECT agenda('{"project": "Upgrade 131"}'::jsonb, NULL, 100, false, false, false, (${weights}::text)::jsonb, '2027-03-10T15:00:00Z', false) AS a`)[0] as { a: A }).a;
  const read = (a: A) => a.items.map((i) => `${i.key} ${i.effective}`).join(", ");
  const spans = async () => Number((await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'ob1_priority_span'`)[0].n);
  const before = read(await agenda(null));

  // Without 128's defaults: refused by name, nothing made.
  await sql`ALTER FUNCTION ob1_priority_defaults() RENAME TO ob1_priority_defaults_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the131 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_priority_defaults_away() RENAME TO ob1_priority_defaults`;
  assert(/^migration 131 needs 034 and 128 \(query_log, ob1_priority_defaults, ob1_priority_span and effective_priority\)/.test(without) && await spans() === 1,
    `without 128's ob1_priority_defaults the file is refused by name, and only 128's span stands (${without.slice(0, 80)} | ${await spans()})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the131 });
  const span = Number((await sql`SELECT ob1_priority_span((${W122}::text)::jsonb)::text AS s`)[0].s);
  const span0 = Number((await sql`SELECT ob1_priority_span()::text AS s`)[0].s);
  const after = read(await agenda(null)), weighed = read(await agenda(W122));
  assert(await spans() === 2 && span === 9 && span0 === 5.8 && before === "SMD-9741 3, SMD-9742 2.6" && after === before && weighed === "SMD-9742 5, SMD-9741 3",
    `applied: two spans, 9 under 122's weights and 5.8 under none; the defaults keep the overdue Medium below the High, and 122's weights put it above (${before} → ${after} | ${weighed})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the131 });
  assert(Number((await sql`SELECT ob1_priority_span((${W122}::text)::jsonb)::text AS s`)[0].s) === 9 && await spans() === 2 && read(await agenda(null)) === after,
    "a re-apply is a no-op: the same span, the same two functions, the same read");
  await sql.close();
}

console.log("\n[20bw] Migration 132: onto a populated brain at the file before it — refused by name without 131's ob1_priority_span(jsonb), nothing made; then applied: no setting, every read as before; the operator's 122's weights put an overdue Medium above a High with no date for every reader, the span 9, a call's own weights overriding them; a clear restores the read; a re-apply with a setting standing a no-op (SMD-4193 PR 2)");
{
  const the132 = MIGRATIONS.find((f) => /^\d{3}_priority_weight_setting\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the132 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  const opId = String((await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator') RETURNING canonical_agent_id`)[0].canonical_agent_id);
  const OP = JSON.stringify({ ...W, agent_id: opId });
  const ticket = async (issue: string, level: number, due: string | null) => {
    const content = `upgrade 132: ${issue}`;
    const meta = { source: "linear", issue, status: "Backlog", status_type: "backlog", project: "Upgrade 132", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    await sql`SELECT assert_priority('ticket', ${issue}, ${level}::int, ${due}::timestamptz, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  };
  // A High with no date, a Medium overdue.
  await ticket("SMD-9751", 3, null); await ticket("SMD-9752", 2, "2027-03-01T00:00:00Z");
  const W122 = JSON.stringify({ soon: 2, week: 1, overdue: 3, unblocks_one: 0.5, unblocks_many: 1 });
  const W127 = JSON.stringify({ soon: 0.4, week: 0.2, overdue: 0.6, unblocks_one: 0.1, unblocks_many: 0.2 });
  type A = { items: { key: string; effective: number }[] };
  const agenda = async (weights: string | null) =>
    ((await sql`SELECT agenda('{"project": "Upgrade 132"}'::jsonb, NULL, 100, false, false, false, (${weights}::text)::jsonb, '2027-03-10T15:00:00Z', false) AS a`)[0] as { a: A }).a;
  const read = (a: A) => a.items.map((i) => `${i.key} ${i.effective}`).join(", ");
  const table = async () => (await sql`SELECT to_regclass('priority_weight_settings') IS NOT NULL AS t`)[0].t as boolean;
  const set = async (w: string | null) => ((await sql`SELECT set_priority_weights((${w}::text)::jsonb, (${OP}::text)::jsonb) AS r`)[0] as { r: Record<string, unknown> }).r;
  const span = async () => Number((await sql`SELECT ob1_priority_span()::text AS s`)[0].s);
  const before = read(await agenda(null));
  // Roles granted 116's priority group before 132 (review pass 2): a writer's (SELECT, INSERT, UPDATE on the
  // assertions), a reader's (SELECT alone), and one holding none of it.
  for (const r of ["ob1_upgrade_132_writer", "ob1_upgrade_132_reader", "ob1_upgrade_132_none"]) await sql.unsafe(`CREATE ROLE ${r} NOLOGIN`);
  await sql.unsafe(`GRANT SELECT, INSERT, UPDATE ON priority_assertions TO ob1_upgrade_132_writer; GRANT SELECT ON priority_assertions TO ob1_upgrade_132_reader`);
  const held = async (role: string) => (await Promise.all(["SELECT", "INSERT", "UPDATE", "DELETE"].map(async (p) =>
    (await sql`SELECT has_table_privilege(${role}, 'priority_weight_settings', ${p}) AS h`)[0].h ? p : null))).filter(Boolean).join(",");

  // Without 131's span of a read's weights: refused by name, nothing made.
  await sql`ALTER FUNCTION ob1_priority_span(jsonb) RENAME TO ob1_priority_span_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the132 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_priority_span_away(jsonb) RENAME TO ob1_priority_span`;
  assert(/^migration 132 needs 131 \(ob1_priority_span\(jsonb\)\); this schema lacks it/.test(without) && !(await table()),
    `without 131's ob1_priority_span(jsonb) the file is refused by name, and no table is made (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the132 });
  const after = read(await agenda(null)), span0 = await span();
  const first = await set(W122);
  const operator = read(await agenda(null)), spanW = await span(), overridden = read(await agenda(W127));
  assert(await table() && before === "SMD-9751 3, SMD-9752 2.6" && after === before && span0 === 5.8 && first.ok === true && first.changed === true
         && operator === "SMD-9752 5, SMD-9751 3" && spanW === 9 && overridden === before,
    `applied: with no setting every read as before; the operator's 122's weights put the overdue Medium above the High for every reader and the span at 9; a call's 127 weights read as before (${before} → ${operator} | ${overridden})`);
  const grants = { writer: await held("ob1_upgrade_132_writer"), reader: await held("ob1_upgrade_132_reader"), none: await held("ob1_upgrade_132_none") };
  assert(grants.writer === "SELECT,INSERT,UPDATE" && grants.reader === "SELECT" && grants.none === "",
    `the file grants its table to the roles holding the priority group already: a writer SELECT, INSERT and UPDATE, a reader SELECT, a role without the group nothing, and DELETE to none (${JSON.stringify(grants)})`);

  // A re-apply with a setting standing: the rows kept, the same read; then a clear restores the read.
  const rowsBefore = Number((await sql`SELECT count(*)::int AS n FROM priority_weight_settings`)[0].n);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the132 });
  const reapplied = read(await agenda(null)), rowsAfter = Number((await sql`SELECT count(*)::int AS n FROM priority_weight_settings`)[0].n);
  const cleared = await set("{}");
  assert(reapplied === operator && rowsAfter === rowsBefore && rowsAfter === 1 && cleared.changed === true && read(await agenda(null)) === before && await span() === 5.8,
    `a re-apply is a no-op, the setting standing and its read the same; {} clears it and the read is as before (${reapplied} | ${rowsAfter} rows)`);
  for (const r of ["ob1_upgrade_132_writer", "ob1_upgrade_132_reader", "ob1_upgrade_132_none"]) await sql.unsafe(`DROP OWNED BY ${r}; DROP ROLE ${r}`);
  await sql.close();
}

console.log("\n[20bx] Migration 133: onto a populated brain at the file before it — refused by name without 122's ob1_priority_open, nothing replaced; then applied: a maker's two open statements across a ticket and its row (116's writers allowed them) closed to its newest, another maker's and a note's untouched, the projection exact; a write naming the row takes the ticket's lock; a clear on the ticket reaches the row; the priority group's roles given SELECT on thought_sources; a re-apply a no-op (SMD-4127)");
{
  const the133 = MIGRATIONS.find((f) => /^\d{3}_priority_ticket_pool_writers\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the133 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator'), ('upgrade-bot', 'agent')`;
  const OP = JSON.stringify({ name: "upgrade-op", via: "open-brain", scope: "write" }), BOT = JSON.stringify({ name: "upgrade-bot", via: "open-brain", scope: "write" });
  const content = "upgrade 133: SMD-9781";
  const meta = { source: "linear", issue: "SMD-9781", status: "Backlog", status_type: "backlog", linear_updated_at: "2027-03-01T00:00:00Z" };
  const row = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
  await sql`SELECT record_thought_source(${row}::uuid, 'linear', 'SMD-9781', ${content}, 'text/markdown')`;
  const note = String((await sql`INSERT INTO thoughts (content) VALUES ('upgrade 133: a note') RETURNING id`)[0].id);
  const put = async (kind: string, key: string, level: number, actor: string) =>
    ((await sql`SELECT assert_priority(${kind}, ${key}, ${level}::int, NULL, NULL, NULL, NULL, NULL, false, (${actor}::text)::jsonb) AS r`)[0] as { r: { outcome: string } }).r.outcome;
  // At 132: the operator's Critical on the row, then its Low on the ticket — both stay open under 116's writers; the agent's
  // High on the row; the operator's Medium on a note.
  const at132 = [await put("thought", row, 5, OP), await put("ticket", "SMD-9781", 1, OP), await put("thought", row, 3, BOT), await put("thought", note, 2, OP)];
  const open = async () => ((await sql`SELECT a.item_kind || ':' || a.maker_name || ':' || a.level AS s FROM priority_assertions a
      WHERE a.closed_at IS NULL AND (a.item_key IN ('SMD-9781', ${row}, ${note})) ORDER BY a.seq`) as { s: string }[]).map((r) => r.s);
  const before = await open();
  for (const r of ["ob1_upgrade_133_writer", "ob1_upgrade_133_reader", "ob1_upgrade_133_none"]) await sql.unsafe(`CREATE ROLE ${r} NOLOGIN`);
  // A writer reading thoughts (as the capture group grants), and a role reading priorities alone (review pass 3).
  await sql.unsafe(`GRANT SELECT, INSERT, UPDATE ON priority_assertions TO ob1_upgrade_133_writer; GRANT SELECT ON thoughts TO ob1_upgrade_133_writer; GRANT SELECT ON priority_assertions TO ob1_upgrade_133_reader`);
  const held = async (role: string) => (await sql`SELECT has_table_privilege(${role}, 'thought_sources', 'SELECT') AS h`)[0].h as boolean;
  const pool = async () => (await sql`SELECT to_regprocedure('ob1_priority_pool_items(text, text)') IS NOT NULL AS p`)[0].p as boolean;

  // Without 122's ob1_priority_open: refused by name, nothing replaced.
  await sql`ALTER FUNCTION ob1_priority_open(text, text) RENAME TO ob1_priority_open_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the133 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_priority_open_away(text, text) RENAME TO ob1_priority_open`;
  assert(/^migration 133 needs 122 \(ob1_priority_open\); this schema lacks it/.test(without) && !(await pool()) && JSON.stringify(await open()) === JSON.stringify(before),
    `without 122's ob1_priority_open the file is refused by name; no function made, no statement closed (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the133 });
  const after = await open();
  const drift = Number((await sql`SELECT count(*)::int AS n FROM ob1_priority_projection_drift()`)[0].n);
  const replaced = (await sql`SELECT a.close_reason, b.item_kind AS by_kind FROM priority_assertions a JOIN priority_assertions b ON b.id = a.closed_by
      WHERE a.item_key = ${row} AND a.maker_name = 'upgrade-op'`)[0] as { close_reason: string; by_kind: string } | undefined;
  assert(JSON.stringify(at132) === JSON.stringify(["asserted", "asserted", "asserted", "asserted"])
         && JSON.stringify(before) === JSON.stringify(["thought:upgrade-op:5", "ticket:upgrade-op:1", "thought:upgrade-bot:3", "thought:upgrade-op:2"])
         && JSON.stringify(after) === JSON.stringify(["ticket:upgrade-op:1", "thought:upgrade-bot:3", "thought:upgrade-op:2"])
         && replaced?.close_reason === "replaced" && replaced?.by_kind === "ticket" && drift === 0,
    `applied: the operator's older statement across SMD-9781's pool (the Critical on its row) closed as replaced by its newest (the Low on the ticket); the agent's on the row and the operator's on a note untouched; no drift (${JSON.stringify(after)})`);
  const grants = { writer: await held("ob1_upgrade_133_writer"), reader: await held("ob1_upgrade_133_reader"), none: await held("ob1_upgrade_133_none") };
  assert(grants.writer && !grants.reader && !grants.none,
    `the file grants SELECT on thought_sources to a role holding the priority group and SELECT on thoughts already; none to a role reading priorities without thoughts, nor to one without the group (${JSON.stringify(grants)})`);

  // The pool's lock, on Postgres: a write naming the row takes the ticket's key (116's hash of 'ticket:SMD-9781'), so a
  // writer naming the ticket waits on it; a note's lock is its own.
  const locks = await sql.begin(async (tx) => {
    await tx`SELECT ob1_priority_lock('thought', ${row})`;
    await tx`SELECT ob1_priority_lock('thought', ${note})`;
    const held = ((await tx`SELECT ((l.classid::bigint << 32) | l.objid::bigint)::text AS k FROM pg_locks l
        WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() ORDER BY 1`) as { k: string }[]).map((r) => r.k);
    const want = ((await tx`SELECT k::text FROM (SELECT hashtextextended('ob1:priority:ticket:SMD-9781', 0) AS k
        UNION ALL SELECT hashtextextended('ob1:priority:thought:' || ${note}, 0)) w ORDER BY 1`) as { k: string }[]).map((r) => r.k);
    return { held, want };
  });
  assert(locks.held.length === 2 && JSON.stringify(locks.held) === JSON.stringify(locks.want),
    `a write naming a ticket's row takes the ticket's lock, 116's hash of its key; a note's is its own (${JSON.stringify(locks)})`);

  // The writers, after: a clear naming the ticket closes the operator's statement wherever it stands in the pool.
  const cleared = ((await sql`SELECT clear_priority('ticket', 'SMD-9781', (${OP}::text)::jsonb) AS r`)[0] as { r: { outcome: string } }).r.outcome;
  await put("thought", row, 4, OP);
  const viaRow = ((await sql`SELECT clear_priority('ticket', 'SMD-9781', (${OP}::text)::jsonb) AS r`)[0] as { r: { outcome: string; assertion: { item: { kind: string } } } }).r;
  assert(cleared === "cleared" && viaRow.outcome === "cleared" && viaRow.assertion.item.kind === "thought"
         && JSON.stringify(await open()) === JSON.stringify(["thought:upgrade-bot:3", "thought:upgrade-op:2"]),
    `after it a clear on the ticket closes the operator's statement there, and one stated on the row since (${cleared}, ${viaRow.outcome} on its ${viaRow.assertion.item.kind})`);

  // The rebuild takes its locks in their subjects' order (review pass 1): drift on a row of SMD-9789 and on ticket
  // SMD-9782, which by (kind, key) put the row first and so SMD-9789's lock before SMD-9782's. With another session
  // holding SMD-9782's lock, the rebuild must wait there holding nothing, so SMD-9789's lock stays free to take; then it
  // finishes once that session ends.
  const row89 = String((await sql`INSERT INTO thoughts (content, metadata) VALUES ('upgrade 133: SMD-9789',
      '{"source": "linear", "issue": "SMD-9789", "status": "Backlog", "status_type": "backlog"}'::jsonb) RETURNING id`)[0].id);
  await sql`SELECT record_thought_source(${row89}::uuid, 'linear', 'SMD-9789', 'upgrade 133: SMD-9789', 'text/markdown')`;
  for (const [kind, key] of [["thought", row89], ["ticket", "SMD-9782"]]) {
    await sql`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_source, tier, asserted_at) VALUES (${kind}, ${key}, 2, 'upgrade-raw', false, 4, now())`;
  }
  const other = new SQL({ url: URL_, max: 1 });
  let rebuilt: Promise<unknown> = Promise.resolve();
  let freeWhileWaiting: boolean | null = null;
  await other.begin(async (tx) => {
    await tx`SELECT ob1_priority_lock('ticket', 'SMD-9782')`;
    rebuilt = sql`SELECT * FROM ob1_rebuild_priority_projection()`.then((r) => r);
    // Probed only once the rebuild waits on an advisory lock, never on a guess at its timing (review pass 3: a slow
    // start would find the lock free under either order).
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i++) {
      waiting = Number((await tx`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)[0].n) > 0;
      if (!waiting) await Bun.sleep(50);
    }
    if (!waiting) throw new Error("[20bx] the rebuild never waited on SMD-9782's lock within 10 s");
    freeWhileWaiting = Boolean((await tx`SELECT pg_try_advisory_xact_lock(hashtextextended('ob1:priority:ticket:SMD-9789', 0)) AS got`)[0].got);
  });
  await rebuilt;
  await other.close();
  const driftAfter = Number((await sql`SELECT count(*)::int AS n FROM ob1_priority_projection_drift()`)[0].n);
  assert(freeWhileWaiting === true && driftAfter === 0,
    `the rebuild takes its items' locks in their subjects' order: waiting on ticket SMD-9782's it holds none, so a row of SMD-9789's lock is free meanwhile; it then repairs both (free ${freeWhileWaiting}, drift ${driftAfter})`);

  // A re-apply is a no-op: nothing more closed.
  const closed = async () => Number((await sql`SELECT count(*)::int AS n FROM priority_assertions WHERE closed_at IS NOT NULL`)[0].n);
  const closedBefore = await closed();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the133 });
  assert(await closed() === closedBefore && JSON.stringify(await open()) === JSON.stringify(["thought:upgrade-bot:3", "thought:upgrade-op:2"]),
    `a re-apply is a no-op: nothing more closed (${closedBefore})`);
  for (const r of ["ob1_upgrade_133_writer", "ob1_upgrade_133_reader", "ob1_upgrade_133_none"]) await sql.unsafe(`DROP OWNED BY ${r}; DROP ROLE ${r}`);
  await sql.close();
}

console.log("\n[20by] Migration 134: onto a populated brain at the file before it — refused by name without 120's thread_relink, nothing made; then applied: the facets standing as they were, a subject and a citation still judged by 120's rules; a deliverable recorded and verified, its facet the events' projection, a raw status UPDATE refused; a re-apply a no-op, its events and facet kept (SMD-1715)");
{
  const the134 = MIGRATIONS.find((f) => /^\d{3}_deliverables\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the134 });
  const sql = new SQL({ url: URL_, max: 1 });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, '{}'::jsonb) RETURNING id`)[0].id);
  const spec = await thought("upgrade 134: the spec"), out = await thought("upgrade 134: the output"), other = await thought("upgrade 134: a subject's thought");
  // The facets a brain at 133 holds: a citation and a subject.
  await sql`INSERT INTO thought_facets (thought_id, kind, payload) VALUES (${out}::uuid, 'citation', (${JSON.stringify({ text: "rests on the spec", stance: "stated", source_id: spec })}::text)::jsonb)`;
  await sql`INSERT INTO thought_facets (thought_id, kind, payload) VALUES (${other}::uuid, 'subject', '{"key": "ticket:SMD-9761", "by": "metadata", "judge_key": "upgrade-134"}'::jsonb)`;
  const facets = async () => JSON.stringify(await sql`SELECT thought_id, kind, payload, valid_until FROM thought_facets ORDER BY thought_id, kind`);
  const table = async () => (await sql`SELECT to_regclass('deliverable_events') IS NOT NULL AS t`)[0].t as boolean;
  const before = await facets();

  // Without 120's thread_relink: refused by name, nothing made.
  await sql`ALTER FUNCTION thread_relink(text, boolean) RENAME TO thread_relink_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the134 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION thread_relink_away(text, boolean) RENAME TO thread_relink`;
  assert(/^migration 134 needs 120 \(thread_relink\); this schema lacks it/.test(without) && !(await table()),
    `without 120's thread_relink the file is refused by name, and no table is made (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the134 });
  const after = await facets();
  const refused = async (q: Promise<unknown>) => q.then(() => "written", (e: Error) => e.message);
  const badSubject = await refused(sql`INSERT INTO thought_facets (thought_id, kind, payload) VALUES (${spec}::uuid, 'subject', '{"key": "not a key", "by": "metadata", "judge_key": "x"}'::jsonb)`);
  const selfCite = await refused(sql`INSERT INTO thought_facets (thought_id, kind, payload) VALUES (${spec}::uuid, 'citation', (${JSON.stringify({ text: "t", stance: "stated", source_id: spec })}::text)::jsonb)`);
  assert(await table() && after === before && /a subject's key is ticket/.test(badSubject) && /cannot cite itself/.test(selfCite),
    `applied: the facets stand as they were, and a malformed subject and a self-citation are refused by 120's rules (${badSubject.slice(0, 60)} | ${selfCite.slice(0, 60)})`);

  type R = { outcome: string; code?: string; deliverable?: { status: string } };
  const W = (name: string) => JSON.stringify({ name, scope: "write" });
  const rec = ((await sql`SELECT record_deliverable(${out}, ${spec}, 'c0ffee', (${W("upgrade-maker")}::text)::jsonb) AS r`)[0] as { r: R }).r;
  const ver = ((await sql`SELECT verify_deliverable(${out}, 'verified', 'review', 'it meets the spec', (${W("upgrade-checker")}::text)::jsonb) AS r`)[0] as { r: R }).r;
  const raw = await refused(sql`UPDATE thought_facets SET payload = jsonb_set(payload, '{status}', '"unverified"') WHERE thought_id = ${out}::uuid AND kind = 'deliverable'`);
  assert(rec.outcome === "captured" && ver.outcome === "changed" && ver.deliverable?.status === "verified" && /a deliverable facet is the projection of its events/.test(raw),
    `a deliverable recorded and verified by another key, and a raw UPDATE of its status refused (${rec.outcome} | ${ver.outcome} | ${raw.slice(0, 60)})`);

  // A re-apply: the events and the facet kept, the projection current.
  const kept = async () => JSON.stringify([await sql`SELECT seq, event, status FROM deliverable_events ORDER BY seq`, await facets()]);
  const once = await kept();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the134 });
  const drift = await sql`SELECT * FROM ob1_deliverable_projection_drift()`;
  assert(await kept() === once && drift.length === 0, `a re-apply is a no-op: the events and the facets as they were, and no drift (${drift.length})`);
  await sql.close();
}

console.log("\n[20bz] Migration 135: refused by name without 122 or 130; onto a populated brain at the file before it — the facets, lineage and thoughts as they were; after it a thought holding a set of two ticket subjects serves both, a filed ticket alone; a re-apply a no-op (SMD-3306)");
{
  const the135 = MIGRATIONS.find((f) => f.endsWith("_item_serves_subject_set.sql"))!;  // by name: renumbered when main takes its number
  const the130 = MIGRATIONS.find((f) => f.endsWith("_subject_sets.sql"))!;
  // Each prerequisite in turn, the first missing named.
  for (const [only, needs] of [
    [(f: string) => f < "122", "migration 135 needs 122 (ob1_item_serves); this schema lacks it"],
    [(f: string) => f < the130, "migration 135 needs 130 (record_thought_subjects); this schema lacks it"],
  ] as const) {
    await dropSchema(URL_);
    await applyMigrations(URL_, { ...OPTS, only });
    const refused = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the135 }).then(() => "applied", (e: Error) => e.message);
    assert(refused === needs, `135 on a schema stopped before its prerequisite is refused up front, naming what it needs (${refused})`);
  }

  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the135 });
  const sql = new SQL({ url: URL_, max: 1 });
  const vec = (axis: number) => `[${Array.from({ length: OPTS.dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
  await sql`SELECT set_agent_kind('laptop', 'operator')`;
  const actor = { name: "laptop", via: "open-brain" };
  const capture = async (i: number, metadata: Record<string, unknown> = {}) =>
    ((await sql`SELECT upsert_thought(${`upgrade 135: a session note, the ${i}th`}::text, ${{ metadata: { source: "mcp", ...metadata }, actor, embedding_model: OPTS.model }}::jsonb, ${vec(i)}::vector) AS r`)[0].r as { id: string }).id;
  const fpOf = async (id: string) => String((await sql`SELECT COALESCE(content_fingerprint, content_fingerprint_of(content)) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const sets = async (id: string, keys: string[]) =>
    sql`SELECT record_thought_subjects(${id}::uuid, ${sql.array(keys, "TEXT")}::text[], 'model', 'subject:qwen3.8:27b@p3r', NULL::uuid, ${await fpOf(id)}::text, NULL::jsonb)`;
  const serves = async (id: string) => ((await sql`SELECT kind, key FROM ob1_item_serves('thought', ${id})`) as { kind: string; key: string }[]).map((r) => `${r.kind}:${r.key}`).join(",");
  // A brain at the file before: a thought holding a set of two ticket subjects, and one filed under a ticket.
  const session = await capture(0), filed = await capture(1, { ticket: "SMD-3421" });
  await sets(session, ["ticket:SMD-3420", "ticket:SMD-3422"]);
  const facets = async () => JSON.stringify(await sql`SELECT id, thought_id, kind, payload, valid_until::text AS v FROM thought_facets ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_kind, artifact_id, input_ids, input_fingerprints, produced_by, recipe FROM derivations ORDER BY id`);
  const rows = async () => JSON.stringify(await sql`SELECT id, content, metadata, created_at::text AS c, updated_at::text AS u FROM thoughts ORDER BY id`);
  const facetsBefore = await facets(), lineageBefore = await lineage(), before = await rows();
  const servedBefore = await serves(session);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the135 });

  const servedAfter = await serves(session), filedAfter = await serves(filed);
  assert((await facets()) === facetsBefore && (await lineage()) === lineageBefore && (await rows()) === before
         && /^ticket:SMD-342[02]$/.test(servedBefore) && servedAfter === "ticket:SMD-3420,ticket:SMD-3422" && filedAfter === "ticket:SMD-3421",
    `the file moves nothing it finds; before it the set's thought served one of its tickets (${servedBefore}), after it both (${servedAfter}), the filed one its ticket alone (${filedAfter})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the135 });
  assert((await serves(session)) === servedAfter && (await facets()) === facetsBefore, "a re-apply is a no-op");
  await sql.close();
}

console.log("\n[20ca] Migration 136: onto a populated brain at the file before it — refused by name without 133's ob1_priority_lock_key, nothing made; then applied: the statements a deleted thought and a merged-away entity left open at 133 close as deleted, a living thought's stay; after it a delete_thought closes its thought's, a merge restates the loser's on the survivor, and a role without the priority grants deletes as before; a re-apply a no-op (SMD-3711)");
{
  const the136 = MIGRATIONS.find((f) => /^\d{3}_priority_deleted_items\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the136 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const OP = JSON.stringify({ name: "upgrade-op", via: "open-brain", scope: "write" });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content) VALUES (${content}) RETURNING id`)[0].id);
  const entity = async (name: string) => String((await sql`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('tool', ${name}, lower(${name})) RETURNING id`)[0].id);
  const put = async (kind: string, key: string, level: number) =>
    ((await sql`SELECT assert_priority(${kind}, ${key}, ${level}::int, NULL, NULL, NULL, NULL, NULL, false, (${OP}::text)::jsonb) AS r`)[0] as { r: { assertion: { id: string } } }).r.assertion.id;
  const reason = async (id: string) => ((await sql`SELECT close_reason FROM priority_assertions WHERE id = ${id}::uuid`)[0] as { close_reason: string | null }).close_reason;
  const drift = async () => Number((await sql`SELECT count(*)::int AS n FROM ob1_priority_projection_drift()`)[0].n);

  // At 133: a thought deleted and an entity merged away, each leaving an open statement; a living thought's.
  const doomed = await thought("upgrade 136: a note deleted at 133"), living = await thought("upgrade 136: a note that stays");
  const onDoomed = await put("thought", doomed, 4), onLiving = await put("thought", living, 2);
  const s133 = await entity("upgrade 136 survivor"), l133 = await entity("upgrade 136 loser");
  const onL133 = await put("entity", l133, 3);
  await sql`SELECT delete_thought(${doomed}::uuid, (${OP}::text)::jsonb)`;
  await sql`SELECT merge_entities(${s133}::uuid, ${l133}::uuid)`;
  const at133 = [await reason(onDoomed), await reason(onL133)];

  // A role granted the extraction group before 136 (DELETE on ob1_entities), which the file grants what closing takes.
  await sql.unsafe(`CREATE ROLE ob1_upgrade_136_extraction NOLOGIN; GRANT DELETE ON ob1_entities TO ob1_upgrade_136_extraction`);
  const closes = async () => ((await sql`SELECT has_table_privilege('ob1_upgrade_136_extraction', 'priority_assertions', 'UPDATE')
      AND has_table_privilege('ob1_upgrade_136_extraction', 'priority_current', 'DELETE') AS c`)[0] as { c: boolean }).c;
  const closesBefore = await closes();

  // Without 133's ob1_priority_lock_key: refused by name, nothing made.
  await sql`ALTER FUNCTION ob1_priority_lock_key(text, text) RENAME TO ob1_priority_lock_key_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the136 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_priority_lock_key_away(text, text) RENAME TO ob1_priority_lock_key`;
  const made = async () => (await sql`SELECT to_regprocedure('ob1_close_orphan_priorities()') IS NOT NULL AS m`)[0].m as boolean;
  assert(/^migration 136 needs 133 \(ob1_priority_lock_key\); this schema lacks it/.test(without) && !(await made()) && await reason(onDoomed) === null,
    `without 133's ob1_priority_lock_key the file is refused by name; nothing made, nothing closed (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the136 });
  assert(JSON.stringify(at133) === "[null,null]" && await reason(onDoomed) === "deleted" && await reason(onL133) === "deleted" && await reason(onLiving) === null && await drift() === 0,
    `applied: the statements a thought deleted and an entity merged away at 133 left open close as deleted; a living thought's stays open; no drift (at 133: ${JSON.stringify(at133)})`);
  assert(!closesBefore && await closes(), `the file grants a role holding DELETE on ob1_entities (the extraction group's) what closing takes`);
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_136_extraction; DROP ROLE ob1_upgrade_136_extraction`);

  // After it: a delete_thought closes its thought's; a merge restates the loser's on the survivor.
  const later = await thought("upgrade 136: a note deleted after"), onLater = await put("thought", later, 5);
  await sql`SELECT delete_thought(${later}::uuid, (${OP}::text)::jsonb)`;
  const s = await entity("upgrade 136 survivor two"), l = await entity("upgrade 136 loser two"), onL = await put("entity", l, 4);
  const merged = ((await sql`SELECT merge_entities(${s}::uuid, ${l}::uuid) AS r`)[0] as { r: { priorities_moved: number } }).r;
  const onS = (await sql`SELECT level FROM priority_assertions WHERE item_kind = 'entity' AND item_key = ${s} AND closed_at IS NULL`) as { level: number }[];
  assert(await reason(onLater) === "deleted" && merged.priorities_moved === 1 && await reason(onL) === "replaced" && onS.length === 1 && onS[0].level === 4 && await drift() === 0,
    `after it a delete_thought closes its thought's statement as deleted, and a merge restates the loser's on the survivor (${JSON.stringify(merged)})`);

  // A role holding the capture and server groups alone deletes as before, on Postgres's own privileges; the sweep closes
  // what it left.
  const ROLE = "ob1_upgrade_136_nopriority";
  await sql.unsafe(`CREATE ROLE ${ROLE} NOLOGIN; GRANT USAGE ON SCHEMA public TO ${ROLE}`);
  // The groups as a brain at 136 holds them: an object a later file adds (139's thought_forgotten in the capture
  // group) is skipped, as migrate.ts --grant skips it on a partly migrated database.
  const present136 = new Set(((await sql.unsafe(grantPresenceSql(grantedObjects(["capture", "server"])))) as { name: string; present: boolean }[])
    .filter((r) => r.present).map((r) => r.name));
  for (const st of grantStatements(ROLE, { groups: ["capture", "server"], present: present136 })) await sql.unsafe(st);
  const byRole = await thought("upgrade 136: deleted by a role without the priority grants"), onByRole = await put("thought", byRole, 2);
  let roleDelete = "";
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL ROLE ${ROLE}`);
      roleDelete = String(((await tx`SELECT delete_thought(${byRole}::uuid, (${OP}::text)::jsonb) AS r`)[0] as { r: { ok: boolean } }).r.ok);
    });
  } catch (e) { roleDelete = `raised: ${(e as Error).message.split("\n")[0]}`; }
  const leftOpen = await reason(onByRole);
  const swept = (await sql`SELECT * FROM ob1_close_orphan_priorities()`)[0] as { thoughts_closed: number };
  assert(roleDelete === "true" && leftOpen === null && swept.thoughts_closed === 1 && await reason(onByRole) === "deleted",
    `a role without the priority grants deletes a thought as before, its statement left open; the sweep closes it (${roleDelete}, ${JSON.stringify(swept)})`);
  await sql.unsafe(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);

  // A re-apply is a no-op: nothing more closed.
  const closed = async () => Number((await sql`SELECT count(*)::int AS n FROM priority_assertions WHERE closed_at IS NOT NULL`)[0].n);
  const closedBefore = await closed();
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the136 });
  assert(await closed() === closedBefore && await reason(onLiving) === null, `a re-apply is a no-op: nothing more closed (${closedBefore})`);
  await sql.close();
}

console.log("\n[20cb] Migration 137: onto a populated brain at the file before it — refused by name without 129's ten-argument agenda, nothing replaced; then applied: of two Mediums tied at 2.2, the one blocking 5 open tickets comes before the one blocking 3 whose key sorts first, under a nine-argument call too; a re-apply a no-op (SMD-4264)");
{
  const the137 = MIGRATIONS.find((f) => /^\d{3}_agenda_unblocks_order\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the137 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string, blockedBy: string | null) => {
    const content = `upgrade 137: ${issue}`;
    const meta = { source: "linear", issue, status: "Backlog", status_type: "backlog", project: "Upgrade 137", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    if (blockedBy) await sql`SELECT record_source_links(${id}::uuid, 'linear', (${JSON.stringify([{ relation: "blocked_by", target: blockedBy }])}::text)::jsonb)`;
  };
  // Two Mediums with no date: SMD-9741 blocking 3 open tickets, SMD-9742 blocking 5.
  await ticket("SMD-9741", null); await ticket("SMD-9742", null);
  for (let i = 1; i <= 3; i++) await ticket(`SMD-97410${i}`, "SMD-9741");
  for (let i = 1; i <= 5; i++) await ticket(`SMD-97420${i}`, "SMD-9742");
  for (const issue of ["SMD-9741", "SMD-9742"]) {
    await sql`SELECT assert_priority('ticket', ${issue}, 2, NULL, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  }
  type A = { items: { key: string; effective: number; unblocks: number }[] };
  const read = async (args: 9 | 10) => ((args === 9
    ? await sql`SELECT agenda('{"project": "Upgrade 137"}'::jsonb, NULL, 100, false, false, false, NULL, '2027-03-10T15:00:00Z', false) AS a`
    : await sql`SELECT agenda('{"project": "Upgrade 137"}'::jsonb, NULL, 100, false, false, false, NULL, '2027-03-10T15:00:00Z', false, 'priority') AS a`)[0] as { a: A }).a;
  const keys = (a: A) => a.items.map((i) => `${i.key}:${i.effective}:${i.unblocks}`).join(" ");
  const body = async () => String((await sql`SELECT prosrc FROM pg_proc WHERE proname = 'agenda' AND pronargs = 10`)[0]?.prosrc ?? "");
  const before = await read(10), bodyBefore = await body();

  // Without 129's ten-argument agenda: refused by name, nothing replaced.
  await sql`ALTER FUNCTION agenda(jsonb, jsonb, int, boolean, boolean, boolean, jsonb, timestamptz, boolean, text) RENAME TO agenda_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the137 }).then(() => "applied", (e: Error) => e.message);
  const made = Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'agenda' AND pronargs = 10`)[0].c);
  await sql`ALTER FUNCTION agenda_away(jsonb, jsonb, int, boolean, boolean, boolean, jsonb, timestamptz, boolean, text) RENAME TO agenda`;
  assert(/^migration 137 needs 034, 068, 115, 122, 123 and 129 \(.*the ten-argument agenda\); this schema lacks one/.test(without) && made === 0 && await body() === bodyBefore,
    `without 129's ten-argument agenda the file is refused by name, nothing replaced (${without.slice(0, 90)} | ${made})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the137 });
  const after = await read(10), afterNine = await read(9);
  assert(keys(before) === "SMD-9741:2.2:3 SMD-9742:2.2:5" && keys(after) === "SMD-9742:2.2:5 SMD-9741:2.2:3" && keys(afterNine) === keys(after)
      && /COALESCE\(\(k\.s->>'unblocks'\)::int, 0\) DESC/.test(await body()) && !/COALESCE\(\(k\.s->>'unblocks'\)::int, 0\) DESC/.test(bodyBefore),
    `applied: the tie at 2.2 goes to the one blocking 5, which key order put second; a nine-argument call the same (${keys(before)} → ${keys(after)} | ${keys(afterNine)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the137 });
  assert(keys(await read(10)) === keys(after), "a re-apply is a no-op: the same read");
  await sql.close();
}

console.log("\n[20cc] Migration 138: onto a populated brain at the file before it — refused by name without 133's ob1_priority_lock_key, nothing made; then applied: a key's two statements left open at 137 on a ticket and its row, a clear naming the ticket lists both, newest first, and names the ticket; a set closing two lists both; a set racing a delete that closed the key's statement replaces nothing, and a restatement of the one left open is unchanged; a re-apply a no-op (SMD-4238)");
{
  const the138 = MIGRATIONS.find((f) => /^\d{3}_priority_replies_name_every_close\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the138 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const OP = JSON.stringify({ name: "upgrade-op", via: "open-brain", scope: "write" });
  type Answer = { outcome: string; item?: { kind: string; key: string }; closed?: { id: string; item: { kind: string } }[]; assertion: { id: string } | null; replaced?: { id: string } | null };
  // A ticket as board-sync writes it: its own row, a linear source row (053).
  const ticketRow = async (issue: string) => {
    const content = `upgrade 138: ${issue}`;
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify({ source: "linear", issue, status: "Backlog", status_type: "backlog", linear_updated_at: "2027-03-01T00:00:00Z" })}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    return id;
  };
  // A key's statement written raw, as a late row or a by-name statement leaves two open in one pool.
  const raw = async (kind: string, key: string, level: number) =>
    String((await sql`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
      VALUES (${kind}, ${key}, ${level}::smallint, 'upgrade-op', (SELECT canonical_agent_id FROM ob1_agents WHERE label = 'upgrade-op'), 'operator', 'operator', 'write', false, 1, clock_timestamp()) RETURNING id`)[0].id);
  const clear = async (kind: string, key: string) => ((await sql`SELECT clear_priority(${kind}, ${key}, (${OP}::text)::jsonb) AS r`)[0] as { r: Answer }).r;
  const put = async (kind: string, key: string, level: number) =>
    ((await sql`SELECT assert_priority(${kind}, ${key}, ${level}::int, NULL, NULL, NULL, NULL, NULL, false, (${OP}::text)::jsonb) AS r`)[0] as { r: Answer }).r;

  // At 137: a key's two statements open in one pool, on the ticket and its row; the clear names the newest alone.
  const row = await ticketRow("SMD-9997");
  await raw("ticket", "SMD-9997", 1);
  const onRow = await raw("thought", row, 5);
  const at137 = await clear("ticket", "SMD-9997");

  // Without 133's ob1_priority_lock_key: refused by name, nothing made.
  await sql`ALTER FUNCTION ob1_priority_lock_key(text, text) RENAME TO ob1_priority_lock_key_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the138 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_priority_lock_key_away(text, text) RENAME TO ob1_priority_lock_key`;
  const made = async () => (await sql`SELECT to_regprocedure('ob1_priority_closed_json(uuid[])') IS NOT NULL AS m`)[0].m as boolean;
  assert(/^migration 138 needs 133 \(ob1_priority_lock_key\); this schema lacks it/.test(without) && !(await made()),
    `without 133's ob1_priority_lock_key the file is refused by name; nothing made (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the138 });
  const t1 = await raw("ticket", "SMD-9997", 2);
  const r1 = await raw("thought", row, 4);
  const both = await clear("ticket", "smd-9997");
  const t2 = await raw("ticket", "SMD-9997", 3);
  const r2 = await raw("thought", row, 2);
  const setBoth = await put("thought", row, 1);
  assert(at137.outcome === "cleared" && at137.closed === undefined && at137.item === undefined && at137.assertion?.id === onRow
         && both.outcome === "cleared" && both.item?.kind === "ticket" && both.item?.key === "SMD-9997" && both.closed?.map((c) => c.id).join() === `${r1},${t1}`
         && setBoth.outcome === "asserted" && setBoth.closed?.map((c) => c.id).join() === `${r2},${t2}` && setBoth.replaced?.id === r2 && await made(),
    `applied: a clear naming the ticket lists the key's statements on the row and the ticket, newest first, and names the ticket as 116 keys it; a set lists both it closed (at 137 the clear named the newest alone: ${JSON.stringify(Object.keys(at137))})`);

  // A set run while another session's delete_thought holds the deleted thought's statements' row locks, uncommitted,
  // and answered once the delete commits (a raise read as a value). Probed only once the set waits on a row lock in its
  // own session — one connection, whose backend pid it reads, pg_locks being the cluster's (review pass 3) — never on a
  // guess at its timing.
  const setPid = Number((await sql`SELECT pg_backend_pid() AS p`)[0].p);
  const underDelete = async (deleted: string, set: () => Promise<Answer>, what: string): Promise<Answer> => {
    const other = new SQL({ url: URL_, max: 1 });
    let answer: Promise<Answer> = Promise.resolve({ outcome: "never ran", assertion: null });
    try {
      await other.begin(async (tx) => {
        await tx`SELECT delete_thought(${deleted}::uuid, (${OP}::text)::jsonb)`;
        answer = set().catch((e: Error): Answer => ({ outcome: `raised: ${e.message.split("\n")[0]}`, assertion: null }));
        let waiting = false;
        for (let i = 0; i < 200 && !waiting; i++) {
          waiting = Number((await tx`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid = ${setPid} AND locktype IN ('transactionid', 'tuple')`)[0].n) > 0;
          if (!waiting) await Bun.sleep(50);
        }
        if (!waiting) throw new Error(`[20cc] ${what} never waited on a row lock within 10 s`);
      });
      return await answer;
    } finally {
      await other.close();
    }
  };
  const reasonOf = async (id: string) => ((await sql`SELECT close_reason FROM priority_assertions WHERE id = ${id}::uuid`)[0] as { close_reason: string | null }).close_reason;

  // A delete racing a set (review pass 1): the delete's trigger closes the key's statement on the thought, and the set,
  // having read it open, waits on its row lock. Once the delete commits, the statement is no longer open: the set
  // replaces nothing and lists nothing, rather than naming a statement it never closed as `replaced`. The set's own
  // statement on the deleted thought is the gap 136 left to ob1_close_orphan_priorities (the maintainer kept it, review
  // pass 2), not this row's to hold.
  const raced = String((await sql`INSERT INTO thoughts (content) VALUES ('upgrade 138: a note deleted under a set') RETURNING id`)[0].id);
  const onRaced = (await put("thought", raced, 2)).assertion!.id;
  const raceAnswer = await underDelete(raced, () => put("thought", raced, 4), "the set");
  const racedReason = await reasonOf(onRaced);
  assert(raceAnswer.outcome === "asserted" && raceAnswer.replaced === null && JSON.stringify(raceAnswer.closed) === "[]" && racedReason === "deleted",
    `a set racing a delete that closed the key's statement replaces nothing and lists nothing: the statement is the delete's, closed as deleted (${raceAnswer.outcome}, replaced ${JSON.stringify(raceAnswer.replaced ?? null)?.slice(0, 40)}, ${racedReason})`);

  // The same race with two statements in one pool (review pass 2): the key's statement on a ticket and a newer one on
  // its row, the row deleted under a set restating the ticket's word for word. The set waits on the row's statement,
  // which the delete closes; the one left open is the same statement, so the set is unchanged, writing nothing,
  // rather than counting the two it read before the lock and replacing the ticket's with a copy of itself.
  const row98 = await ticketRow("SMD-9998");
  const onTicket98 = (await put("ticket", "SMD-9998", 3)).assertion!.id;
  await raw("thought", row98, 5);
  const restated = await underDelete(row98, () => put("ticket", "SMD-9998", 3), "the restatement");
  const ticketReason = await reasonOf(onTicket98);
  assert(restated.outcome === "unchanged" && restated.assertion?.id === onTicket98 && ticketReason === null,
    `a restatement racing a delete that closed the key's other statement in the pool is unchanged: the one left open says the same, and stays (${restated.outcome}, ${ticketReason})`);

  // And with the older statement the one closing (review pass 3): the key's newest on a ticket, an older one on its
  // row, the row deleted under a restatement of the ticket's. The set locks every statement of the key's still open,
  // so it waits on the row's, which the delete closes; then the one left is the same words, and the set is unchanged.
  // Locking the newest alone (pass 2's), the set counted the row's still open, waited only in its UPDATE, and wrote a
  // copy of the ticket's. The fixture: the ticket's statement as the writer makes it, the row's written raw after it,
  // then the ticket's copied raw (its words exactly) as the newest — the first closed before, as 116's index keeps one
  // open an item and maker — so the row's and the copy are both open.
  const row96 = await ticketRow("SMD-9996");
  const first96 = (await put("ticket", "SMD-9996", 3)).assertion!.id;
  await raw("thought", row96, 5);
  const onTicket96 = crypto.randomUUID();
  await sql`UPDATE priority_assertions SET closed_at = clock_timestamp(), close_reason = 'replaced', closed_by = ${onTicket96}::uuid WHERE id = ${first96}::uuid`;
  await sql`INSERT INTO priority_assertions (id, item_kind, item_key, level, due_at, not_before, due_ref_kind, due_ref_key, reason, inferred,
      maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
    SELECT ${onTicket96}::uuid, item_kind, item_key, level, due_at, not_before, due_ref_kind, due_ref_key, reason, inferred,
           maker_name, maker_agent_id, maker_kind, maker_trust, maker_scope, maker_source, tier, clock_timestamp()
      FROM priority_assertions WHERE id = ${first96}::uuid`;
  const restated96 = await underDelete(row96, () => put("ticket", "SMD-9996", 3), "the restatement of the newest");
  const ticket96Reason = await reasonOf(onTicket96);
  assert(restated96.outcome === "unchanged" && restated96.assertion?.id === onTicket96 && ticket96Reason === null,
    `a restatement racing a delete of the key's older statement in the pool is unchanged too: every open one is locked before the count (${restated96.outcome}, ${ticket96Reason})`);

  // A re-apply is a no-op: the writers answer as before.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the138 });
  const again = await clear("thought", row);
  assert(again.outcome === "cleared" && again.closed?.map((c) => c.id).join() === setBoth.assertion?.id && again.item?.key === row,
    `a re-apply is a no-op: the writers answer with the item and the closed list (${again.outcome})`);
  await sql.close();
}

console.log("\n[20cd] Migration 140: onto a populated brain at the file before it — refused by name without 115's ob1_work_claims_in_the_way, nothing made; then applied: the built-in cap 50, an operator sets a cap of 1, a holder's second live claim refused CLAIM_LIMIT while its renewal is taken; two new claims by one holder racing under the per-holder lock, only one taken; a re-apply a no-op (SMD-3606)");
{
  const the140 = MIGRATIONS.find((f) => /^\d{3}_work_claim_cap\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the140 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('cap-op', 'operator'), ('cap-holder', 'agent')`;
  const idOf = async (label: string) => String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = ${label}`)[0].id);
  // The actor envelope carries the key's agent id, as the server resolves and passes it (050): the operator check and the
  // per-holder count both read it, never the client's word.
  const OP = JSON.stringify({ name: "cap-op", agent_id: await idOf("cap-op"), via: "open-brain", scope: "write" });
  const H = JSON.stringify({ name: "cap-holder", agent_id: await idOf("cap-holder") });
  type Ans = { outcome: string; code: string | null; cap?: number; held?: number; claim: { id: string } | null; token: string | null };
  const claim = async (issue: string, actor: string, token: string | null = null): Promise<Ans> =>
    ((await sql`SELECT claim_work(${issue}, NULL, NULL, 14400, ${token}, (${actor}::text)::jsonb) AS r`)[0] as { r: Ans }).r;
  const setCap = async (cap: number | null) => ((await sql`SELECT set_work_claim_cap(${cap}, (${OP}::text)::jsonb) AS r`)[0] as { r: { ok: boolean; cap: number | null } }).r;
  const capNow = async () => Number((await sql`SELECT ob1_work_claim_cap() AS c`)[0].c);

  // Without 115's ob1_work_claims_in_the_way: refused by name, nothing made.
  await sql`ALTER FUNCTION ob1_work_claims_in_the_way(text, text, uuid, timestamp with time zone) RENAME TO ob1_work_claims_in_the_way_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the140 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_work_claims_in_the_way_away(text, text, uuid, timestamp with time zone) RENAME TO ob1_work_claims_in_the_way`;
  const made = async () => (await sql`SELECT to_regprocedure('ob1_work_claim_cap()') IS NOT NULL AS m`)[0].m as boolean;
  assert(/^migration 140 needs 115 \(ob1_work_claims_in_the_way\); this schema lacks it/.test(without) && !(await made()),
    `without 115's ob1_work_claims_in_the_way the file is refused by name; nothing made (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the140 });
  // The built-in 50; an operator sets 1; a second live claim refused, the renewal taken.
  const builtIn = await capNow();
  const set1 = await setCap(1);
  const c1 = await claim("SMD-7001", H);
  const c2 = await claim("SMD-7002", H);
  const renew = await claim("SMD-7001", H, c1.token);
  assert(builtIn === 50 && set1.ok === true && (await capNow()) === 1 && c1.outcome === "claimed" && c2.outcome === "refused" && c2.code === "CLAIM_LIMIT" && c2.cap === 1 && c2.held === 1 && renew.outcome === "renewed",
    `applied: the built-in cap 50, an operator sets 1, the holder's second live claim refused CLAIM_LIMIT and its own renewal taken (${builtIn}, set ${set1.ok}, ${c2.code}, renew ${renew.outcome})`);

  // Two NEW claims by one holder racing under the per-holder lock: the first, in an open transaction, holds the lock; the
  // second waits on it, and once the first commits (a claim taken, at the cap) the second counts it and is refused
  // CLAIM_LIMIT. Without the lock both would read one below the cap and both insert. Probed only once the second waits on
  // the advisory lock in its own session (sql, one connection, whose backend pid it reads), never on a guess at timing.
  await setCap(2);  // room for one more over the single live claim (SMD-7001), so the race is at the boundary
  const racePid = Number((await sql`SELECT pg_backend_pid() AS p`)[0].p);
  const other = new SQL({ url: URL_, max: 1 });
  let second: Promise<Ans> = Promise.resolve({ outcome: "never ran", code: null, claim: null, token: null });
  let firstOutcome = "never ran";
  try {
    await other.begin(async (tx) => {
      const first = ((await tx`SELECT claim_work('SMD-7003', NULL, NULL, 14400, NULL, (${H}::text)::jsonb) AS r`)[0] as { r: Ans }).r;
      firstOutcome = first.outcome;  // claimed, but uncommitted: it holds the per-holder advisory lock
      second = claim("SMD-7004", H).catch((e: Error): Ans => ({ outcome: `raised: ${e.message.split("\n")[0]}`, code: null, claim: null, token: null }));
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        waiting = Number((await tx`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid = ${racePid} AND locktype = 'advisory'`)[0].n) > 0;
        if (!waiting) await Bun.sleep(50);
      }
      if (!waiting) throw new Error(`[20cd] the second claim never waited on the per-holder advisory lock within 10 s`);
    });  // the first commits here, releasing the lock; the second then counts it and is refused
  } finally {
    await other.close();
  }
  const secondAns = await second;
  assert(firstOutcome === "claimed" && secondAns.outcome === "refused" && secondAns.code === "CLAIM_LIMIT",
    `two new claims by one holder race under the per-holder lock: the first taken (at the cap of 2), the second, waiting on the lock, refused CLAIM_LIMIT once the first commits (${firstOutcome}, ${secondAns.outcome}:${secondAns.code})`);

  // A re-apply is a no-op: a clear leaves the built-in cap, and a claim is taken.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the140 });
  await setCap(null);
  assert((await capNow()) === 50 && (await claim("SMD-7005", H)).outcome === "claimed",
    `a re-apply is a no-op: clearing the setting leaves the built-in cap 50 and a claim is taken (${await capNow()})`);
  await sql.close();
}

console.log("\n[20ce] Migration 141: onto a populated brain at the file before it — refused by name without 136's ob1_priority_can_close, nothing made; then applied: an extraction's prune spares an entity with an open statement (at the file before, the same prune closed one as deleted); a merge waits on the lock of an item whose due reference names the loser while another session writes there, then restates both statements to name the survivor, and on a ticket's pool restates one written on its other row; a merge with nothing to move takes no advisory lock; a re-apply a no-op (SMD-4241)");
{
  const the141 = MIGRATIONS.find((f) => /^\d{3}_entity_priorities_follow\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the141 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator'), ('upgrade-bot', 'agent')`;
  const OP = JSON.stringify({ name: "upgrade-op", via: "open-brain", scope: "write" });
  const BOT = JSON.stringify({ name: "upgrade-bot", via: "open-brain", scope: "write" });
  type Answer = { outcome: string; assertion: { id: string } | null };
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content) VALUES (${content}) RETURNING id`)[0].id);
  const extract = async (id: string, names: string[]) =>
    ((await sql`SELECT record_thought_entities(${id}::uuid, 'extract:upgrade', (${JSON.stringify(names.map((name) => ({ name, type: "tool", confidence: 0.9 })))}::text)::jsonb, '[]'::jsonb, NULL, NULL) AS r`)[0] as { r: { pruned_entities: number } }).r;
  const idOf = async (name: string) => String((await sql`SELECT id FROM ob1_entities WHERE entity_type = 'tool' AND normalized_name = normalize_entity_name(${name})`)[0]?.id ?? "");
  const put = async (kind: string, key: string, level: number, actor: string, ref: string | null = null) =>
    ((await sql`SELECT assert_priority(${kind}, ${key}, ${level}::int, NULL, NULL, ${ref ? "entity" : null}, ${ref}, NULL, false, (${actor}::text)::jsonb) AS r`)[0] as { r: Answer }).r;
  const reasonOf = async (id: string) => ((await sql`SELECT close_reason FROM priority_assertions WHERE id = ${id}::uuid`)[0] as { close_reason: string | null }).close_reason;
  const exists = async (id: string) => Number((await sql`SELECT count(*)::int AS n FROM ob1_entities WHERE id = ${id}::uuid`)[0].n) === 1;
  const ent = async (name: string) => String((await sql`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('tool', ${name}, ${name.toLowerCase()}) RETURNING id`)[0].id);

  // Before 141: the thought's next extraction names the entity no more, and the prune closes its statement as deleted.
  const tBefore = await thought("upgrade 141: Halyard before it");
  await extract(tBefore, ["Upgrade Halyard"]);
  const halyard = await idOf("Upgrade Halyard");
  const onHalyard = (await put("entity", halyard, 3, OP)).assertion!.id;
  const prunedBefore = await extract(tBefore, []);
  const before141 = { pruned: prunedBefore.pruned_entities, gone: !(await exists(halyard)), reason: await reasonOf(onHalyard) };

  // Without 136's ob1_priority_can_close: refused by name, nothing made.
  await sql`ALTER FUNCTION ob1_priority_can_close() RENAME TO ob1_priority_can_close_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the141 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_priority_can_close_away() RENAME TO ob1_priority_can_close`;
  const made = async () => (await sql`SELECT to_regprocedure('ob1_entity_has_open_priority(uuid)') IS NOT NULL AS m`)[0].m as boolean;
  assert(/^migration 141 needs 136 \(ob1_priority_can_close\); this schema lacks it/.test(without) && !(await made()),
    `without 136's ob1_priority_can_close the file is refused by name; nothing made (${without.slice(0, 80)})`);

  // Applied: the same prune spares an entity with an open statement.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the141 });
  const tAfter = await thought("upgrade 141: Bowline at 141");
  await extract(tAfter, ["Upgrade Bowline"]);
  const bowline = await idOf("Upgrade Bowline");
  const onBowline = (await put("entity", bowline, 3, OP)).assertion!.id;
  const prunedAfter = await extract(tAfter, []);
  assert(before141.pruned === 1 && before141.gone && before141.reason === "deleted" && await made()
         && prunedAfter.pruned_entities === 0 && await exists(bowline) && await reasonOf(onBowline) === null,
    `applied: the prune spares the entity with an open statement, which stays open (before 141 it pruned one and closed its statement as deleted: ${JSON.stringify(before141)})`);

  // A merge beside a writer on an item whose due reference names the loser: the writer holds that item's priority lock,
  // uncommitted, having added a second statement naming the loser; the merge waits on the lock — probed in pg_locks by
  // its own backend's pid, never by timing — and, once the writer commits, restates both to name the survivor.
  const S = await ent("Upgrade Survivor");
  const L = await ent("Upgrade Loser");
  const due = await thought("upgrade 141: due when the loser is");
  const onDue = (await put("thought", due, 3, OP, L)).assertion!.id;
  const mergePid = Number((await sql`SELECT pg_backend_pid() AS p`)[0].p);
  const other = new SQL({ url: URL_, max: 1 });
  let merged: Promise<{ priority_refs_moved?: number; ok?: boolean; raised?: string }> = Promise.resolve({ raised: "never ran" });
  let botId = "";
  try {
    await other.begin(async (tx) => {
      botId = ((await tx`SELECT assert_priority('thought', ${due}, 2, NULL, NULL, 'entity', ${L}, NULL, false, (${BOT}::text)::jsonb) AS r`)[0] as { r: Answer }).r.assertion!.id;
      merged = sql`SELECT merge_entities(${S}::uuid, ${L}::uuid) AS r`.then((r) => (r[0] as { r: { priority_refs_moved: number; ok: boolean } }).r,
        (e: Error) => ({ raised: e.message.split("\n")[0] }));
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        waiting = Number((await tx`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid = ${mergePid} AND locktype = 'advisory'`)[0].n) > 0;
        if (!waiting) await Bun.sleep(50);
      }
      if (!waiting) throw new Error("[20ce] the merge never waited on the item's priority lock within 10 s");
    });
  } finally {
    await other.close();
  }
  const answer = await merged;
  const openOnDue = (await sql`SELECT maker_name, due_ref_key FROM priority_assertions WHERE item_kind = 'thought' AND item_key = ${due} AND closed_at IS NULL ORDER BY maker_name`) as { maker_name: string; due_ref_key: string }[];
  assert(answer.ok === true && answer.priority_refs_moved === 2 && await reasonOf(onDue) === "replaced" && await reasonOf(botId) === "replaced"
         && openOnDue.length === 2 && openOnDue.every((r) => r.due_ref_key === S),
    `a merge waits on the lock of an item whose due reference names the loser, then restates both statements there, the one written under the lock too, to name the survivor (${JSON.stringify(answer)})`);

  // The same race on a ticket's pool (review pass 1): one row of the ticket holds a statement naming the loser, so the
  // merge locks the pool; another session, holding that pool's lock, writes a statement naming the loser on the ticket's
  // other row, which the merge's first read never saw. Read again by pool under the lock, it is restated too.
  const ticketRow = async (issue: string, n: number) => {
    const content = `upgrade 141: ${issue} row ${n}`;
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify({ source: "linear", issue, status: "Backlog", status_type: "backlog", linear_updated_at: "2027-03-01T00:00:00Z" })}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    return id;
  };
  const S2 = await ent("Upgrade Survivor two");
  const L2 = await ent("Upgrade Loser two");
  const row1 = await ticketRow("SMD-9995", 1);
  await put("thought", row1, 3, OP, L2);
  const row2 = await ticketRow("SMD-9995", 2);
  const pools = (await sql`SELECT ob1_priority_lock_key('thought', ${row1}) AS a, ob1_priority_lock_key('thought', ${row2}) AS b`)[0] as { a: string; b: string };
  const other2 = new SQL({ url: URL_, max: 1 });
  let merged2: Promise<{ priority_refs_moved?: number; ok?: boolean; raised?: string }> = Promise.resolve({ raised: "never ran" });
  try {
    await other2.begin(async (tx) => {
      await tx`SELECT assert_priority('thought', ${row2}, 2, NULL, NULL, 'entity', ${L2}, NULL, false, (${BOT}::text)::jsonb)`;
      merged2 = sql`SELECT merge_entities(${S2}::uuid, ${L2}::uuid) AS r`.then((r) => (r[0] as { r: { priority_refs_moved: number; ok: boolean } }).r,
        (e: Error) => ({ raised: e.message.split("\n")[0] }));
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        waiting = Number((await tx`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid = ${mergePid} AND locktype = 'advisory'`)[0].n) > 0;
        if (!waiting) await Bun.sleep(50);
      }
      if (!waiting) throw new Error("[20ce] the merge never waited on the ticket pool's priority lock within 10 s");
    });
  } finally {
    await other2.close();
  }
  const answer2 = await merged2;
  const onRow2 = (await sql`SELECT due_ref_key FROM priority_assertions WHERE item_kind = 'thought' AND item_key = ${row2} AND closed_at IS NULL`) as { due_ref_key: string }[];
  const row2Current = (await sql`SELECT count(*)::int AS n FROM ob1_priority_projection_drift()`)[0].n as number;
  assert(pools.a === "ticket:SMD-9995" && pools.b === pools.a && answer2.ok === true && answer2.priority_refs_moved === 2
         && onRow2.length === 1 && onRow2[0].due_ref_key === S2 && row2Current === 0,
    `a statement written on another row of a locked ticket's pool while the merge waits is restated too, read again by pool, and its item re-projected (${pools.a}; ${JSON.stringify(answer2)})`);

  // A merge with nothing to move takes no advisory lock (review pass 3: the gate's merges share one transaction, and
  // their locks piled up one per entity until the shared lock table ran out); one with a statement to move takes them.
  // Counted on Postgres, in the merge's own transaction (PGlite's pg_locks lists none).
  const sBare = await ent("Upgrade survivor bare"), lBare = await ent("Upgrade loser bare");
  const sHeld = await ent("Upgrade survivor held"), lHeld = await ent("Upgrade loser held");
  await put("entity", lHeld, 2, OP);
  const advisoryAfter = async (s: string, l: string) => Number(await sql.begin(async (tx) => {
    await tx`SELECT merge_entities(${s}::uuid, ${l}::uuid)`;
    return (await tx`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`)[0].n;
  }));
  const bareLocks = await advisoryAfter(sBare, lBare), heldLocks = await advisoryAfter(sHeld, lHeld);
  assert(bareLocks === 0 && heldLocks >= 2, `a merge with nothing to move takes no advisory lock; one moving a statement locks both entities (${bareLocks}, ${heldLocks})`);

  // A re-apply is a no-op: the prune still spares the entity.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the141 });
  await sql`SELECT prune_orphan_entities()`;
  assert(await exists(bowline) && await reasonOf(onBowline) === null,
    `a re-apply is a no-op: prune_orphan_entities still spares the entity with an open statement`);
  await sql.close();
}

console.log("\n[20cf] Migration 142: onto a populated brain at the file before it — refused by name without 122's ob1_item_settled, nothing made; then applied: the scan finds the disagreement a statement written at the file before left, one pending finding, and a second scan none new; a role holding the priority group before 142 gains its grant on priority_findings; a re-apply a no-op (SMD-3671)");
{
  const the142 = MIGRATIONS.find((f) => /^\d{3}_priority_findings\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the142 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const OP = JSON.stringify({ name: "upgrade-op", via: "open-brain", scope: "write" });
  // Before 142: a note the operator states 4 on and its source 1, two tiers apart.
  const note = String((await sql`INSERT INTO thoughts (content) VALUES ('upgrade 142: a note two tiers disagree on') RETURNING id`)[0].id);
  await sql`INSERT INTO priority_assertions (item_kind, item_key, level, maker_name, maker_kind, maker_trust, maker_scope, maker_source, tier, asserted_at)
    VALUES ('thought', ${note}, 1, 'upgrade-source', 'ingested', 'ingested', 'write', true, 2, now())`;
  await sql`SELECT assert_priority('thought', ${note}, 4, NULL, NULL, NULL, NULL, NULL, false, (${OP}::text)::jsonb)`;
  // A role holding the priority group's grants before 142.
  const OLD = "ob1_test_priority_old_142";
  await sql.unsafe(`DROP ROLE IF EXISTS ${OLD}`);
  await sql.unsafe(`CREATE ROLE ${OLD} NOLOGIN; GRANT SELECT, INSERT ON priority_assertions TO ${OLD}`);

  // Without 122's ob1_item_settled: refused by name, nothing made.
  await sql`ALTER FUNCTION ob1_item_settled(text, text) RENAME TO ob1_item_settled_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the142 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_item_settled_away(text, text) RENAME TO ob1_item_settled`;
  const made = async () => (await sql`SELECT to_regclass('priority_findings') IS NOT NULL AS m`)[0].m as boolean;
  assert(/^migration 142 needs 122 \(ob1_item_settled\); this schema lacks it/.test(without) && !(await made()),
    `without 122's ob1_item_settled the file is refused by name; nothing made (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the142 });
  const first = (await sql`SELECT ob1_priority_review() AS r`)[0].r as { found: number; pending: number };
  const second = (await sql`SELECT ob1_priority_review() AS r`)[0].r as { found: number; refreshed: number; pending: number };
  const rows = (await sql`SELECT kind, status FROM priority_findings WHERE item_key = ${note}`) as { kind: string; status: string }[];
  const granted = (await sql`SELECT has_table_privilege(${OLD}, 'priority_findings', 'INSERT') AND has_table_privilege(${OLD}, 'priority_findings', 'UPDATE') AND has_table_privilege(${OLD}, 'priority_findings', 'DELETE')
                               AND has_table_privilege(${OLD}, 'priority_findings', 'SELECT') AS g`)[0].g as boolean;
  assert(await made() && first.found === 1 && second.found === 0 && second.refreshed === 1 && rows.length === 1 && rows[0].kind === "disagree" && rows[0].status === "pending" && granted,
    `applied: the scan finds the operator's 4 against the source's 1 written before, one pending finding, and a second scan none new; the role holding the priority group gains the findings' grant (${JSON.stringify(first)})`);

  // A re-apply is a no-op: the finding stands, the scan answers as before.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the142 });
  const again = (await sql`SELECT ob1_priority_review() AS r`)[0].r as { found: number; pending: number };
  assert(again.found === 0 && again.pending === first.pending, `a re-apply is a no-op: the finding stands and the scan finds nothing new (${JSON.stringify(again)})`);
  await sql.unsafe(`DROP OWNED BY ${OLD}; DROP ROLE ${OLD}`);
  await sql.close();
}

console.log("\n[20cg] Migration 139: onto a populated brain at the file before it — refused by name without 067's rebuild_derived, nothing made; then applied: a role that writes thoughts reads the ledger; a thought captured and edited at 138 forgotten, every event of it redacted with its actor kept, the text refused on its way back; while a forget runs, a capture of an earlier text waits on its fingerprint lock, then is refused OB005; an edit that commits while the forget waits on the row gives its text to the ledger, refused after; a priority writer holding the item's lock is waited for; a close decision in flight is waited for, its copied reason blanked; a re-apply a no-op (SMD-1723)");
{
  const the139 = MIGRATIONS.find((f) => /^\d{3}_forget_thought\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the139 });
  const sql = new SQL({ url: URL_, max: 1 });
  const SECRET = "upgrade 139: the door code is 2468";
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ACT = JSON.stringify({ name: "upgrade-op", scope: "write" });
  let id = "";
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('ob1.actor', ${ACT}, true)`;
    id = String((await tx`INSERT INTO thoughts (content, content_fingerprint) VALUES (${SECRET}, content_fingerprint_of(${SECRET})) RETURNING id`)[0].id);
  });
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('ob1.actor', ${ACT}, true)`;
    await tx`UPDATE thoughts SET content = ${`${SECRET}, edited`}, content_fingerprint = content_fingerprint_of(${`${SECRET}, edited`}) WHERE id = ${id}::uuid`;
  });
  // A role granted thoughts' writes before 139, which the file grants the ledger the refusal reads.
  await sql.unsafe(`CREATE ROLE ob1_upgrade_139_writer NOLOGIN; GRANT INSERT, UPDATE ON thoughts TO ob1_upgrade_139_writer`);
  // …and one granted an UPDATE of one column alone, which the table's own ACL does not show (review pass 7).
  await sql.unsafe(`CREATE ROLE ob1_upgrade_139_col NOLOGIN; GRANT UPDATE (content) ON thoughts TO ob1_upgrade_139_col`);
  const made = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'forget_thought'`)[0].c);

  // Without 067's rebuild_derived: refused by name, nothing made.
  await sql`ALTER FUNCTION rebuild_derived(uuid, text, boolean, text[], boolean, boolean) RENAME TO rebuild_derived_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the139 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION rebuild_derived_away(uuid, text, boolean, text[], boolean, boolean) RENAME TO rebuild_derived`;
  assert(/^migration 139 needs 016, 034, 053, 055, 060, 064, 067, 116, 117, 123 and 134 /.test(without) && await made() === 0,
    `without 067's rebuild_derived the file is refused by name, nothing made (${without.slice(0, 90)} | ${await made()})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the139 });
  const reads = Boolean((await sql`SELECT has_table_privilege('ob1_upgrade_139_writer', 'thought_forgotten', 'SELECT')
                                          AND has_table_privilege('ob1_upgrade_139_col', 'thought_forgotten', 'SELECT') AS r`)[0].r);
  const ans = (await sql`SELECT forget_thought(${id}::uuid, (${ACT}::text)::jsonb) AS r`)[0].r as { ok: boolean; removed: { audit_events: number } };
  const log = (await sql`SELECT count(*)::int AS n, count(*) FILTER (WHERE redacted_at IS NOT NULL)::int AS red,
                                count(*) FILTER (WHERE actor_name = 'upgrade-op')::int AS act,
                                count(*) FILTER (WHERE diff::text LIKE '%door code%')::int AS text
                           FROM thought_audit WHERE thought_id = ${id}::uuid`)[0] as { n: number; red: number; act: number; text: number };
  let back = "taken";
  try { await sql`INSERT INTO thoughts (content) VALUES (${SECRET})`; } catch (e) { back = String((e as { errno?: string }).errno ?? (e as { code?: string }).code); }
  assert(reads && ans.ok === true && ans.removed.audit_events === 3 && log.n === 3 && log.red === 3 && log.act === 3 && log.text === 0 && back === "OB005",
    `applied: the writers read the ledger, the column grant's too; the thought from 138 forgotten, its capture, edit and tombstone redacted with their actor kept; the text refused OB005 (${reads} | ${JSON.stringify(log)} | ${back})`);
  await sql.unsafe(`DROP OWNED BY ob1_upgrade_139_writer; DROP ROLE ob1_upgrade_139_writer; DROP OWNED BY ob1_upgrade_139_col; DROP ROLE ob1_upgrade_139_col`);

  // A race, on two connections (review pass 1): while a forget of R runs, a capture of R's earlier text waits on the
  // fingerprint lock the forget holds; after the commit it is refused OB005, nothing written. (Another store's racing
  // write is swept by a second forget: test-schema [129].)
  const r = String((await sql`SELECT (upsert_thought(${"upgrade 139: the race's first text"}, '{}'::jsonb)->>'id') AS id`)[0].id);
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('ob1.actor', ${ACT}, true)`;
    await tx`UPDATE thoughts SET content = ${"upgrade 139: the race's last text"}, content_fingerprint = content_fingerprint_of(${"upgrade 139: the race's last text"}) WHERE id = ${r}::uuid`;
  });
  const other = new SQL({ url: URL_, max: 2 });
  const errOf = (e: unknown) => String((e as { errno?: string }).errno ?? (e as Error).message);
  let capture: Promise<string> = Promise.resolve("not started");
  const settled: string[] = [];
  let waitedThenRefused = false;
  await sql.begin(async (tx) => {
    await tx`SELECT forget_thought(${r}::uuid, (${ACT}::text)::jsonb)`;
    capture = other`SELECT upsert_thought(${"upgrade 139: the race's first text"}, '{}'::jsonb) AS r`
      .then(() => "taken", errOf).finally(() => settled.push("capture"));
    await new Promise((res) => setTimeout(res, 400));
    // Read before the commit: once it lands the waiters are released, and on a fast runner they settle before the
    // line after the transaction runs (CI, first push).
    waitedThenRefused = settled.length === 0;
  });
  const cap = await capture;
  await other.close();
  const leftR = (await sql`SELECT count(*)::int AS t FROM thoughts WHERE content LIKE 'upgrade 139: the race%'`)[0] as { t: number };
  assert(waitedThenRefused && cap === "OB005" && leftR.t === 0,
    `while the forget ran the capture did not settle; after it the capture of the earlier text was refused OB005, nothing written (${waitedThenRefused}; ${cap}; ${JSON.stringify(leftR)})`);

  // An edit that holds the row while the forget starts (review pass 3): the forget reads the texts before the row
  // lock, waits, and reads them again under it, so the edited text reaches the ledger and is refused after.
  const e = String((await sql`SELECT (upsert_thought(${"upgrade 139: before the edit"}, '{}'::jsonb)->>'id') AS id`)[0].id);
  const editor = new SQL({ url: URL_, max: 1 });
  let forgetting: Promise<unknown> = Promise.resolve(null);
  await editor.begin(async (tx) => {
    await tx`SELECT set_config('ob1.actor', ${ACT}, true)`;
    await tx`UPDATE thoughts SET content = ${"upgrade 139: after the edit"}, content_fingerprint = content_fingerprint_of(${"upgrade 139: after the edit"}) WHERE id = ${e}::uuid`;
    forgetting = sql`SELECT forget_thought(${e}::uuid, (${ACT}::text)::jsonb) AS r`.then((x) => x);  // started now: a Bun query runs when awaited or then-ed
    await new Promise((res) => setTimeout(res, 400));
  });
  await forgetting;
  await editor.close();
  const editedFp = String((await sql`SELECT content_fingerprint_of(${"upgrade 139: after the edit"}) AS f`)[0].f);
  const inLedger = Boolean((await sql`SELECT EXISTS (SELECT 1 FROM thought_forgotten WHERE thought_id = ${e}::uuid AND ${editedFp} = ANY(fingerprints)) AS x`)[0].x);
  let editedBack = "taken";
  try { await sql`SELECT upsert_thought(${"upgrade 139: after the edit"}, '{}'::jsonb)`; } catch (err) { editedBack = String((err as { errno?: string }).errno ?? (err as Error).message); }
  assert(inLedger && editedBack === "OB005",
    `an edit committed while the forget waited on the row: its text in the ledger, refused after (${inLedger}; ${editedBack})`);

  // A priority writer holding the item's lock (review pass 7): the forget takes each item's lock before it deletes
  // the item's statements, so it waits for the writer, as 116's writers wait for one another. The writer then takes a
  // share lock on the thought's row, as a capture-scoped assert_priority does (138): the forget takes the priority
  // locks before its row lock, so neither waits on the other (review pass 8: taken after it, the two deadlocked).
  const pr = String((await sql`SELECT (upsert_thought(${"upgrade 139: a thought with a priority"}, '{}'::jsonb)->>'id') AS id`)[0].id);
  await sql`SELECT assert_priority('thought', ${pr}, 4, NULL, NULL, NULL, NULL, 'upgrade 139', false, (${ACT}::text)::jsonb)`;
  const lockHolder = new SQL({ url: URL_, max: 1 });
  const codeOf = (e: unknown) => String((e as { errno?: string }).errno ?? (e as { code?: string }).code ?? (e as Error).message);
  let prForget: Promise<string> = Promise.resolve("not started");
  const prSettled: string[] = [];
  let prWaited = false;
  let share = "not run";
  await lockHolder.begin(async (tx) => {
    await tx`SELECT ob1_priority_lock('thought', ${pr})`;
    prForget = sql`SELECT forget_thought(${pr}::uuid, (${ACT}::text)::jsonb) AS r`
      .then((x) => String(((x as { r: { ok: boolean } }[])[0].r).ok), codeOf).finally(() => prSettled.push("forget"));  // started now
    await new Promise((res) => setTimeout(res, 400));
    prWaited = prSettled.length === 0;  // read before the commit releases it
    share = await tx`SELECT 1 FROM thoughts WHERE id = ${pr}::uuid FOR SHARE`.then(() => "taken", codeOf);
  }).catch((e) => { share = `${share}; the writer's transaction: ${codeOf(e)}`; });
  const prAnswer = await prForget;
  await lockHolder.close();
  const prLeft = Number((await sql`SELECT count(*)::int AS c FROM priority_assertions WHERE item_key = ${pr}`)[0].c);
  assert(prWaited && share === "taken" && prAnswer === "true" && prLeft === 0,
    `a priority writer holding the thought's lock, then a share lock on its row: the forget waited for it, neither deadlocked, then the statement deleted (${prWaited}, ${share}, ${prAnswer}, ${prLeft})`);

  // A close decision in flight (review pass 6): it copies the proposal's reason onto the item's status event and holds
  // the proposal; the forget locks the proposals citing its thought first, so it waits, then blanks the copy.
  const cited = String((await sql`SELECT (upsert_thought(${"upgrade 139: the cited note, door code 1357"}, '{}'::jsonb)->>'id') AS id`)[0].id);
  const holder = String((await sql`SELECT (upsert_thought(${"upgrade 139: the item's own note"}, '{}'::jsonb)->>'id') AS id`)[0].id);
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-decider', 'operator')`;
  const itemH = String(((await sql`SELECT open_item('an item of the holder', NULL, NULL, ${holder}::uuid, NULL, false, (${ACT}::text)::jsonb) AS r`)[0] as { r: { item: { id: string } } }).r.item.id);
  await sql`SELECT propose_item_close(${itemH}, 'done', ${cited}::uuid, NULL, ${"done, per the door code 1357"}, (${ACT}::text)::jsonb)`;
  const propId = String((await sql`SELECT id FROM open_item_close_proposals WHERE item_id = ${itemH}::uuid`)[0].id);
  const decider = new SQL({ url: URL_, max: 1 });
  let racing: Promise<unknown> = Promise.resolve(null);
  await decider.begin(async (tx) => {
    await tx`SELECT decide_item_close(${propId}::uuid, true, NULL, (${JSON.stringify({ name: "upgrade-decider", scope: "write" })}::text)::jsonb)`;
    racing = sql`SELECT forget_thought(${cited}::uuid, (${ACT}::text)::jsonb) AS r`.then((x) => x);  // started now
    await new Promise((res) => setTimeout(res, 400));
  });
  await racing;
  await decider.close();
  const copyLeft = Number((await sql`SELECT count(*)::int AS c FROM open_item_events WHERE item_id = ${itemH}::uuid AND reason LIKE '%1357%'`)[0].c);
  const itemKept = Number((await sql`SELECT count(*)::int AS c FROM open_items WHERE item_id = ${itemH}::uuid`)[0].c);
  assert(copyLeft === 0 && itemKept === 1,
    `a close decision in flight: the forget waited on the proposal, then blanked the reason it copied, the holder's item kept (${copyLeft}, ${itemKept})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the139 });
  const ledger = Number((await sql`SELECT count(*)::int AS c FROM thought_forgotten`)[0].c);
  assert(ledger === 5 && await made() === 1, "a re-apply is a no-op: the ledger kept, one forget_thought");
  await sql.close();
}

console.log("\n[20ch] Migration 143: onto a populated brain at the file before it — refused by name without 115's ob1_work_claim_text, the eight-argument form not made; then applied: list_work_claims pages with the after-cursor, each claim once to the end, remaining counting down; a partial cursor refused; a re-apply a no-op (SMD-3606)");
{
  const the143 = MIGRATIONS.find((f) => /^\d{3}_work_claims_cursor\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the143 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('cur-holder', 'agent')`;
  const hid = String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'cur-holder'`)[0].id);
  const H = JSON.stringify({ name: "cur-holder", agent_id: hid });

  // Without 115's ob1_work_claim_text (the body calls it): refused by name, the new form not made.
  await sql`ALTER FUNCTION ob1_work_claim_text(text, integer, text) RENAME TO ob1_work_claim_text_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the143 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_work_claim_text_away(text, integer, text) RENAME TO ob1_work_claim_text`;
  const eight = async () => (await sql`SELECT to_regprocedure('list_work_claims(text[],text,boolean,integer,text,text,timestamptz,uuid)') IS NOT NULL AS m`)[0].m as boolean;
  assert(/^migration 143 needs 115 \(ob1_work_claim_text\); this schema lacks it/.test(without) && !(await eight()),
    `without 115's ob1_work_claim_text the file is refused by name; the eight-argument form not made (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the143 });

  // Five claims by one holder (the built-in cap 50 allows), on tickets that sort in order.
  for (const n of [1, 2, 3, 4, 5]) await sql`SELECT claim_work(${`SMD-710${n}`}, NULL, NULL, 14400, NULL, (${H}::text)::jsonb)`;
  type Row = { id: string; issue: string; page_key: string; remaining: number | string };
  const page = async (after: string[] | null): Promise<Row[]> =>
    await sql`SELECT id, issue, page_key, remaining
                FROM list_work_claims(NULL, ${"cur-holder"}::text, false, 2, ${after?.[0] ?? null}::text, ${after?.[1] ?? null}::text, ${after?.[2] ?? null}::timestamptz, ${after?.[3] ?? null}::uuid)` as Row[];
  const seen: string[] = [];
  let after: string[] | null = null;
  let more = true;
  for (let i = 0; i < 10 && more; i++) {
    const rows: Row[] = await page(after);
    if (rows.length === 0) break;
    for (const r of rows) seen.push(r.issue);
    const left = Number(rows[rows.length - 1].remaining) - rows.length;  // the rows after this page
    more = left > 0;
    after = more ? JSON.parse(rows[rows.length - 1].page_key) as string[] : null;
  }
  assert(seen.length === 5 && new Set(seen).size === 5 && JSON.stringify(seen) === JSON.stringify(["SMD-7101", "SMD-7102", "SMD-7103", "SMD-7104", "SMD-7105"]),
    `list_work_claims pages with the after-cursor, each of the five claims once to the end, in ticket order (${seen.join(",")})`);

  // A partial cursor — some of the four values set, not all — is refused by name, no rows.
  const partial = await sql`SELECT * FROM list_work_claims(NULL, NULL, false, 2, 'SMD-7101', NULL, NULL, NULL)`.then(() => "listed", (e: Error) => e.message);
  assert(/the after-cursor is four values/.test(partial), `a partial after-cursor is refused by name (${partial.slice(0, 80)})`);

  // A re-apply is a no-op: the listing still pages, remaining counts the five.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the143 });
  const reapplied = await page(null);
  assert(reapplied.length === 2 && Number(reapplied[0].remaining) === 5,
    `a re-apply is a no-op: the listing still pages, remaining counts the five (${reapplied.length}, ${reapplied[0]?.remaining})`);

  await sql.close();
}

console.log("\n[20ci] Migration 144: onto a populated brain at the file before it — refused by name without 139's forget_thought, nothing changed; then applied: forget_thought its owner's, EXECUTE no longer PUBLIC's but carried to the role 139's function was granted to; a role holding a plain --grant, refused at 142 for want of the stores' privileges, forgets a thought at 144; a replay's setting the role set first is not carried in, and is its own again after; a re-apply a no-op (SMD-1723)");
{
  const the144 = MIGRATIONS.find((f) => /^\d{3}_forget_thought_definer\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the144 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-144-op', 'operator')`;
  const ACT = JSON.stringify({ name: "upgrade-144-op", scope: "write" });
  const thought = async (content: string) => {
    let id = "";
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('ob1.actor', ${ACT}, true)`;
      id = String((await tx`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
    });
    return id;
  };
  // Roles made at 142: one granted every group a plain migrate.ts --grant issues (the objects there), one that may
  // delete a thought, one that may only read.
  const ROLE = "ob1_upgrade_144_granted";
  await sql.unsafe(`CREATE ROLE ${ROLE} NOLOGIN; GRANT USAGE ON SCHEMA public TO ${ROLE};
                    CREATE ROLE ob1_upgrade_144_deleter NOLOGIN; GRANT SELECT, DELETE ON thoughts TO ob1_upgrade_144_deleter;
                    CREATE ROLE ob1_upgrade_144_reader NOLOGIN; GRANT SELECT ON thoughts TO ob1_upgrade_144_reader`);
  const present142 = new Set(((await sql.unsafe(grantPresenceSql(grantedObjects([...ROLE_GRANT_GROUPS])))) as { name: string; present: boolean }[])
    .filter((r) => r.present).map((r) => r.name));
  for (const st of grantStatements(ROLE, { groups: [...ROLE_GRANT_GROUPS], present: present142 })) await sql.unsafe(st);
  /** forget_thought as the granted role, `before` run first as it; the answer, or the error's SQLSTATE, and the role's settings after. */
  const forgetAs = async (id: string, before: string[] = []) => {
    let out = "";
    let after = "";
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${ROLE}`);
        for (const st of before) await tx.unsafe(st);
        const r = (await tx`SELECT forget_thought(${id}::uuid, (${ACT}::text)::jsonb) AS r`)[0].r as { ok: boolean; error?: string };
        out = r.ok ? "ok" : String(r.error);
        after = String((await tx`SELECT current_setting('ob1.projecting_replay', true) AS v`)[0].v);
      });
    } catch (e) { out = String((e as { errno?: string }).errno ?? (e as Error).message); }
    return { out, after };
  };
  const A = await thought("upgrade 144: the door code is 8642");
  const at142 = await forgetAs(A);
  // to_regprocedure, read as the statement runs: a ::regprocedure literal is resolved when the statement is planned,
  // and the cached plan kept the OID 144 renames to ob1_forget_thought_body.
  const definer = async () => Boolean((await sql`SELECT prosecdef AS d FROM pg_proc WHERE oid = to_regprocedure('forget_thought(uuid, jsonb, boolean)')`)[0].d);

  // Without 139's forget_thought: refused by name, nothing changed.
  await sql`ALTER FUNCTION forget_thought(uuid, jsonb, boolean) RENAME TO forget_thought_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the144 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION forget_thought_away(uuid, jsonb, boolean) RENAME TO forget_thought`;
  assert(at142.out === "42501" && /^migration 144 needs 139 and 142 /.test(without) && !(await definer()),
    `at 142 a role holding a plain --grant may not forget (${at142.out}); without forget_thought the file is refused by name, the function its caller's still (${without.slice(0, 60)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the144 });
  const may = async (role: string) => Boolean((await sql`SELECT has_function_privilege(${role}, 'forget_thought(uuid, jsonb, boolean)', 'EXECUTE') AS y`)[0].y);
  const publicMay = Boolean((await sql`SELECT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure('forget_thought(uuid, jsonb, boolean)') AND a.grantee = 0) AS y`)[0].y);
  const shape144 = async () => JSON.stringify({ definer: await definer(), deleter: await may("ob1_upgrade_144_deleter"), reader: await may("ob1_upgrade_144_reader"), granted: await may(ROLE),
    acl: (await sql`SELECT proacl::text AS a FROM pg_proc WHERE oid = to_regprocedure('forget_thought(uuid, jsonb, boolean)')`)[0].a });
  assert(await definer() && await may(ROLE) && !(await may("ob1_upgrade_144_deleter")) && !(await may("ob1_upgrade_144_reader")) && !publicMay,
    `applied: forget_thought its owner's; EXECUTE PUBLIC's no more, carried from 139's function to the --grant role, not given to a role that may only delete or read (${await shape144()})`);

  // The same role forgets now: the row gone, its events redacted, the ledger written, as the owner.
  const at144 = await forgetAs(A);
  const left = (await sql`SELECT (SELECT count(*)::int FROM thoughts WHERE id = ${A}::uuid) AS row,
      (SELECT count(*)::int FROM thought_audit WHERE thought_id = ${A}::uuid AND (redacted_at IS NULL OR diff::text LIKE '%8642%')) AS open,
      (SELECT count(*)::int FROM thought_forgotten WHERE thought_id = ${A}::uuid AND actor_name = 'upgrade-144-op') AS led`)[0] as { row: number; open: number; led: number };
  assert(at144.out === "ok" && left.row === 0 && left.open === 0 && left.led === 1,
    `at 144 the same role forgets the thought: the row gone, its events redacted, the ledger naming the actor (${at144.out}; ${JSON.stringify(left)})`);

  // A replay's setting, set by the role first: not carried in — the forget runs as a live write, no REPLAYING — and
  // the role's own again after the call.
  const B = await thought("upgrade 144: forgotten by a caller claiming a replay");
  const replayed = await forgetAs(B, [`SELECT set_config('ob1.projecting_replay', 'on', true)`]);
  const bLed = Number((await sql`SELECT count(*)::int AS c FROM thought_forgotten WHERE thought_id = ${B}::uuid`)[0].c);
  assert(replayed.out === "ok" && replayed.after === "on" && bLed === 1,
    `a caller's ob1.projecting_replay is not carried in: forgotten as a live write, and the setting is the caller's again after (${replayed.out}, ${replayed.after})`);

  // A re-apply is a no-op: still the owner's, the grants kept.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the144 });
  assert(await definer() && await may(ROLE) && !(await may("ob1_upgrade_144_deleter")) && !(await may("ob1_upgrade_144_reader")),
    `a re-apply is a no-op: the definer and the grants kept (${await shape144()})`);
  await sql.unsafe(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}; DROP OWNED BY ob1_upgrade_144_deleter; DROP ROLE ob1_upgrade_144_deleter;
                    DROP OWNED BY ob1_upgrade_144_reader; DROP ROLE ob1_upgrade_144_reader`);
  await sql.close();
}
console.log("\n[20cj] Migration 145: onto a populated brain at the file before it — refused by name without 115's ob1_work_claim_actor, release_holder_claims not made; then applied: an operator ends every live claim one holder holds with the reason, counted and named; an agent key refused NOT_OPERATOR, nothing more released; a re-apply a no-op (SMD-3606)");
{
  const the145 = MIGRATIONS.find((f) => /^\d{3}_release_holder_claims\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the145 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`SELECT set_agent_kind('up-op', 'operator')`;
  await sql`SELECT set_agent_kind('up-h', 'agent')`;
  const opid = String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'up-op'`)[0].id);
  const hid = String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'up-h'`)[0].id);
  const OP = JSON.stringify({ name: "up-op", agent_id: opid });
  const H = JSON.stringify({ name: "up-h", agent_id: hid });
  const live = async (name: string) => Number((await sql`SELECT count(*)::int AS n FROM work_claims WHERE holder_name = ${name} AND released_at IS NULL AND expires_at > now()`)[0].n);

  // Without 115's ob1_work_claim_actor (the body calls it): refused by name, the function not made.
  await sql`ALTER FUNCTION ob1_work_claim_actor(jsonb, text) RENAME TO ob1_work_claim_actor_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the145 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_work_claim_actor_away(jsonb, text) RENAME TO ob1_work_claim_actor`;
  const made = async () => (await sql`SELECT to_regprocedure('release_holder_claims(text,text,jsonb)') IS NOT NULL AS m`)[0].m as boolean;
  assert(/^migration 145 needs 115 \(ob1_work_claim_actor\); this schema lacks it/.test(without) && !(await made()),
    `without 115's ob1_work_claim_actor the file is refused by name; release_holder_claims not made (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the145 });

  // Three live claims by one holder (the built-in cap 50 allows); an operator ends them all.
  for (const n of [1, 2, 3]) await sql`SELECT claim_work(${`SMD-720${n}`}, NULL, NULL, 14500, NULL, (${H}::text)::jsonb)`;
  const out = (await sql`SELECT release_holder_claims(${"up-h"}, ${"upgrade cleanup"}, (${OP}::text)::jsonb) AS r`)[0].r as { ok: boolean; holder: string; released: number; claims: { issue: string }[] };
  // Two more claims, then an agent key is refused — nothing more released.
  for (const n of [4, 5]) await sql`SELECT claim_work(${`SMD-720${n}`}, NULL, NULL, 14500, NULL, (${H}::text)::jsonb)`;
  const byAgent = (await sql`SELECT release_holder_claims(${"up-h"}, ${"nope"}, (${H}::text)::jsonb) AS r`)[0].r as { ok: boolean; error: string; kind: string | null };
  assert(out.ok === true && out.holder === "up-h" && out.released === 3 && out.claims.length === 3
         && byAgent.ok === false && byAgent.error === "NOT_OPERATOR" && byAgent.kind === "agent" && (await live("up-h")) === 2,
    `an operator ends the holder's three live claims (released ${out.released}, ${out.claims.length} named); an agent key refused NOT_OPERATOR, the two later claims left (${byAgent.error}:${byAgent.kind}, ${await live("up-h")} live)`);

  // A re-apply is a no-op: the operator still releases the two left.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the145 });
  const after = (await sql`SELECT release_holder_claims(${"up-h"}, ${"after re-apply"}, (${OP}::text)::jsonb) AS r`)[0].r as { released: number };
  assert(after.released === 2 && (await live("up-h")) === 0,
    `a re-apply is a no-op: the operator still releases the two left (${after.released})`);

  await sql.close();
}
console.log("\n[20ck] Migration 148: onto a populated brain at the file before it — a re-tag that came out the same records nothing there; refused by name without 063's derivations.stale_since, update_thought left as it was; then applied: the same re-tag records the tags' row, and settles it once marked stale, with no event; a re-apply a no-op (SMD-2298)");
{
  const the148 = MIGRATIONS.find((f) => /^\d{3}_update_thought_settles_tags\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the148 });
  const sql = new SQL({ url: URL_, max: 1 });
  const id = String((await sql`SELECT (upsert_thought(${"[20ck] a tagged thought on the release train"}, ${JSON.stringify({ metadata: { type: "note", topics: ["alpha"] } })}::text::jsonb))->>'id' AS id`)[0].id);
  const LINEAGE = JSON.stringify({ metadata: { deterministic: false, model: "up-m1", prompt_version: 1, prompt_hash: "h1", temperature: 0 } });
  const SAME = JSON.stringify({ type: "note", topics: ["alpha"] });
  const retag = () => sql`SELECT update_thought(${id}::uuid, p_metadata_patch => ${SAME}::text::jsonb, p_lineage => ${LINEAGE}::text::jsonb) AS r`;
  const tagsRow = async () => (await sql`SELECT stale_since IS NOT NULL AS marked, recipe->>'model' AS model FROM derivations WHERE artifact_kind = 'metadata' AND artifact_id = ${id}::uuid`)[0] as { marked: boolean; model: string } | undefined;
  const events = async () => Number((await sql`SELECT count(*)::int AS n FROM thought_audit WHERE thought_id = ${id}::uuid`)[0].n);
  const settles = async () => Boolean((await sql`SELECT bool_or(prosrc LIKE '%ob1:tags-row-settled-by-its-recipe%') AS s FROM pg_proc WHERE proname = 'update_thought'`)[0].s);

  // At the file before: the same tags under a recipe record nothing (061's rule).
  await retag();
  const before = await tagsRow();
  // Without 063's stale_since (the condition reads it): refused by name, update_thought left as it was.
  await sql`ALTER TABLE derivations RENAME COLUMN stale_since TO stale_since_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the148 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER TABLE derivations RENAME COLUMN stale_since_away TO stale_since`;
  assert(before === undefined && /^migration 148 needs 073 \(ob1_declared_trust, ob1_actor_stamp\) and 063 \(derivations\.stale_since\); this schema lacks one/.test(without) && !(await settles()),
    `at the file before, a same-tags re-tag records no tags' row; without 063's stale_since the file is refused by name, update_thought left as it was (${without.slice(0, 90)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the148 });
  const ev0 = await events();
  await retag();
  const recorded = await tagsRow();
  await sql`UPDATE derivations SET stale_since = now(), stale_reason = 'upgrade: the text moved' WHERE artifact_kind = 'metadata' AND artifact_id = ${id}::uuid`;
  await retag();
  const settled = await tagsRow();
  assert(recorded?.model === "up-m1" && recorded.marked === false && settled?.marked === false && (await events()) === ev0 && (await settles()),
    `applied: the same re-tag records the tags' row, and settles it once marked stale, with no event (${JSON.stringify(recorded)}, ${JSON.stringify(settled)}, ${await events()} vs ${ev0} events)`);

  // A re-apply is a no-op: one update_thought, still settling.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the148 });
  await sql`UPDATE derivations SET stale_since = now(), stale_reason = 'upgrade: again' WHERE artifact_kind = 'metadata' AND artifact_id = ${id}::uuid`;
  await retag();
  const forms = Number((await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'update_thought'`)[0].n);
  assert(forms === 1 && (await tagsRow())?.marked === false && (await events()) === ev0, `a re-apply is a no-op: one update_thought (${forms}), a marked row still settled, no event`);

  await sql.close();
}

console.log("\n[20cl] Migration 149: onto a populated brain at the file before it — refused by name without 068's ob1_superseded_by, thought_validity not made; then applied: the brain's own thoughts read, a superseded one superseded, a contested one contested, an untouched one unchallenged; a re-apply a no-op (SMD-3887)");
{
  const the149 = MIGRATIONS.find((f) => /^\d{3}_thought_validity\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the149 });
  const sql = new SQL({ url: URL_, max: 1 });
  const ins = async (content: string) => String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, '{}'::jsonb) RETURNING id`)[0].id);
  const older = await ins("up-149 older"), newer = await ins("up-149 newer"), plain = await ins("up-149 plain");
  const doubted = await ins("up-149 doubted"), doubter = await ins("up-149 doubter");
  await sql`UPDATE thoughts SET supersedes = ${older}::uuid WHERE id = ${newer}::uuid`;
  await sql`SELECT record_supersession_proposal(${doubted}::uuid, ${doubter}::uuid, 'newer_supersedes_older', 0.7, 'up', 0.9, 'consolidate:up@p1', NULL, NULL, NULL, NULL)`;

  // Without 068's projection (the read's superseded): refused by name, the function not made.
  await sql`ALTER TABLE ob1_superseded_by RENAME TO ob1_superseded_by_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the149 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER TABLE ob1_superseded_by_away RENAME TO ob1_superseded_by`;
  const made = async () => (await sql`SELECT to_regprocedure('thought_validity(uuid[])') IS NOT NULL AS m`)[0].m as boolean;
  assert(/^migration 149 needs 016, 029, 042, 046, 050, 061, 063, 068, 114, 134 and 139; this schema lacks ob1_superseded_by/.test(without) && !(await made()),
    `without 068's ob1_superseded_by the file is refused by name; thought_validity not made (${without.slice(0, 100)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the149 });
  type V = { ok: boolean; thoughts: { id: string; validity: { state: string } }[] };
  const states = async () => ((await sql`SELECT thought_validity(${`{${older},${doubted},${plain}}`}::uuid[]) AS r`)[0].r as V).thoughts.map((t) => t.validity.state).join();
  const first = await states();
  assert(first === "superseded,contested,unchallenged",
    `the brain's own thoughts read: superseded, contested, unchallenged (${first})`);

  // A re-apply is a no-op: the same answers.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the149 });
  const again = await states();
  assert(again === first, `a re-apply is a no-op: the same answers (${again})`);

  await sql.close();
}

console.log("\n[20cm] Migration 150: onto a populated brain at the file before it — a stale tags row there is marked alone though a retag key is recorded; refused by name without 016's requeue_thought_work, rebuild_derived left as it was; then applied: the stale tags row is requeued under the recorded key; a re-apply a no-op (SMD-2298)");
{
  const the150 = MIGRATIONS.find((f) => /^\d{3}_rebuild_requeues_tags\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the150 });
  const sql = new SQL({ url: URL_, max: 1 });
  const KEY = "retag:up-m1@p1";
  await sql`INSERT INTO ob1_config (key, value) VALUES ('retag_key', ${KEY})`;
  const LINEAGE = JSON.stringify({ metadata: { deterministic: false, model: "up-m1", prompt_version: 1, prompt_hash: "h1", temperature: 0 } });
  const tagged = async (text: string) => {
    const id = String((await sql`SELECT (upsert_thought(${text}, ${JSON.stringify({ metadata: { type: "note", topics: ["alpha"] } })}::text::jsonb))->>'id' AS id`)[0].id);
    await sql`SELECT update_thought(${id}::uuid, p_metadata_patch => ${JSON.stringify({ type: "note", topics: ["alpha"] })}::text::jsonb, p_lineage => ${LINEAGE}::text::jsonb)`;
    return id;
  };
  const move = (id: string, text: string) => sql`UPDATE thoughts SET content = ${text}, content_fingerprint = content_fingerprint_of(${text}) WHERE id = ${id}::uuid`;
  const rebuild = async (id: string) => (await sql`SELECT rebuild_derived(${id}::uuid, 'upgrade: moved') AS r`)[0].r as { enqueued: number; unqueued: number; marked: number };
  const pooled = async (id: string) => (await sql`SELECT status FROM thought_work_claims WHERE work_type = ${KEY} AND thought_id = ${id}::uuid`)[0]?.status as string | undefined;
  const requeues = async () => Boolean((await sql`SELECT bool_or(prosrc LIKE '%ob1:tags-requeued-under-retag-key%') AS s FROM pg_proc WHERE proname = 'rebuild_derived'`)[0].s);

  // At the file before: the stale tags row marked alone, though a key is recorded.
  const a = await tagged("[20cm] a note before its move");
  await move(a, "[20cm] a note after its move");
  const before = await rebuild(a);
  // Without 016's requeue_thought_work (the arm calls it): refused by name, rebuild_derived left as it was.
  await sql`ALTER FUNCTION requeue_thought_work(text, uuid) RENAME TO requeue_thought_work_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the150 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION requeue_thought_work_away(text, uuid) RENAME TO requeue_thought_work`;
  assert(before.marked >= 1 && before.unqueued >= 1 && before.enqueued === 0 && (await pooled(a)) === undefined
      && /^migration 150 needs 063 and 067 \(rebuild_derived, the mark's columns\) and 016 \(requeue_thought_work\); this schema lacks one/.test(without) && !(await requeues()),
    `at the file before, a stale tags row is marked alone though ${KEY} is recorded; without 016's requeue_thought_work the file is refused by name, rebuild_derived left as it was (${without.slice(0, 90)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the150 });
  const b = await tagged("[20cm] another note before its move");
  await move(b, "[20cm] another note after its move");
  const after = await rebuild(b);
  assert(after.enqueued >= 1 && (await pooled(b)) === "pending" && (await requeues()),
    `applied: the stale tags row is requeued under the recorded key (${JSON.stringify(after)}, ${await pooled(b)})`);

  // A re-apply is a no-op: one rebuild_derived, still requeueing.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the150 });
  await move(a, "[20cm] a note moved again");
  const again = await rebuild(a);
  const forms = Number((await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'rebuild_derived'`)[0].n);
  assert(forms === 1 && again.enqueued >= 1 && (await pooled(a)) === "pending", `a re-apply is a no-op: one rebuild_derived (${forms}), a stale tags row requeued`);

  await sql.close();
}

console.log("\n[20cn] Migration 151: onto a populated brain at the file before it — refused without each of the six functions and two tables it needs, a function by name and either table in a message naming both, the table not made and the lineage kinds as they were; then applied: the pending proposal and its lineage row as they were; a part recorded beside it on the same pair and accepted, no pointer written; the roles that decide and record proposals hold the same on parts, the recording role a delete besides, a reader of the queue nothing; a moved text stales a pending part and the proposal, the accepted part standing; ANALYZE keeps no statistics on a part's words; a re-apply with parts standing a no-op; a decision waits on the supersession lock before it takes the part's row, behind a write on that lock and behind a status written by hand on the row, and finds nothing where its statement was judged again meanwhile; a write keeps the row it answers as standing from a delete by hand; a write holds that lock to its commit and none an edit waits for: an edit under it is made at once and the edit's rebuild waits, then finds the part; a write does not wait for an edit, and its part stands at the old text until a rebuild; a write reads its texts after it has the lock; a rebuild counts a part as its row stands under its lock; a second write and a second decision each wait behind a first (SMD-4446)");
{
  const the151 = MIGRATIONS.find((f) => /^\d{3}_settled_parts\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the151.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the151 });
  const sql = new SQL({ url: URL_, max: 1 });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
  const fp = async (id: string) => String((await sql`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const O = await thought("upgrade 151: the plan is to ship the importer by Friday");
  const N = await thought("upgrade 151: the importer shipped on Thursday");
  const KEY = "consolidate:stub@p4d5";
  const pid = String((await sql`SELECT record_supersession_proposal(${O}::uuid, ${N}::uuid, 'newer_supersedes_older', 0.9, 'the plan is done', 0.8, ${KEY}, NULL, NULL, NULL, '{"deterministic": false, "model": "stub"}'::jsonb) AS id`)[0].id);
  const REVIEWER = "ob1_upgrade_151_reviewer", PASS = "ob1_upgrade_151_pass", READER = "ob1_upgrade_151_reader";
  // Two shapes no group gives: one write privilege on the proposals and no read. Neither decides or records a proposal.
  const UPD_ONLY = "ob1_upgrade_151_updonly", INS_ONLY = "ob1_upgrade_151_insonly";
  await sql.unsafe(`CREATE ROLE ${REVIEWER} NOLOGIN; CREATE ROLE ${PASS} NOLOGIN; CREATE ROLE ${READER} NOLOGIN; CREATE ROLE ${UPD_ONLY} NOLOGIN; CREATE ROLE ${INS_ONLY} NOLOGIN;
                    GRANT SELECT, UPDATE ON supersession_proposals TO ${REVIEWER}; GRANT SELECT, INSERT, UPDATE ON supersession_proposals TO ${PASS}; GRANT SELECT ON supersession_proposals TO ${READER};
                    GRANT UPDATE ON supersession_proposals TO ${UPD_ONLY}; GRANT INSERT ON supersession_proposals TO ${INS_ONLY}`);
  const kinds = async () => String((await sql`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'derivations_artifact_kind_check'`)[0].d);
  const proposal = async () => JSON.stringify((await sql`SELECT p.status, p.judge_key, p.reviewed_at,
      (SELECT count(*)::int FROM derivations d WHERE d.artifact_kind = 'proposal' AND d.artifact_id = p.id) AS lineage FROM supersession_proposals p WHERE p.id = ${pid}::uuid`)[0]);
  const made = async () => (await sql`SELECT to_regclass('settled_parts') IS NOT NULL AS m`)[0].m as boolean;
  const kindsBefore = await kinds(), proposalBefore = await proposal();

  // Without any one thing the file needs it is refused by name and makes nothing: each of the six functions its guard
  // lists, away under another name in turn, then each of the two tables. A name that cannot be put back is a failed
  // row, not a throw (a file that did not ask for a function it then defines would leave the old one standing beside it).
  const apply151 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the151 }).then(() => "applied", (e: Error) => e.message);
  const needs: [string, string, string][] = [
    ["content_fingerprint_of", "text", "016 (content_fingerprint_of)"],
    ["requeue_thought_work", "text, uuid", "016 (requeue_thought_work)"],
    ["derivation_descendants", "uuid, integer, integer", "063 (derivation_descendants)"],
    ["rebuild_derived", "uuid, text, boolean, text[], boolean, boolean", "063 (rebuild_derived)"],
    ["ob1_record_derivation", "text, uuid, uuid[], text[], text, jsonb, uuid", "061 (ob1_record_derivation)"],
    ["ob1_stamp_proposal_reviewer", "", "114 (ob1_stamp_proposal_reviewer)"],
  ];
  const unrefused: string[] = [];
  for (const [name, args, says] of needs) {
    await sql.unsafe(`ALTER FUNCTION ${name}(${args}) RENAME TO ${name}_away`);
    const got = await apply151();
    await sql.unsafe(`ALTER FUNCTION ${name}_away(${args}) RENAME TO ${name}`).catch((e: Error) => unrefused.push(`${name} could not be put back: ${e.message.slice(0, 60)}`));
    if (!got.startsWith(`migration ${NUM} needs ${says}; this schema lacks it`) || (await made())) unrefused.push(`${name}: ${got.slice(0, 80)}`);
  }
  for (const table of ["supersession_proposals", "derivations"]) {
    await sql.unsafe(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    const got = await apply151();
    await sql.unsafe(`ALTER TABLE ${table}_away RENAME TO ${table}`).catch((e: Error) => unrefused.push(`${table} could not be put back: ${e.message.slice(0, 60)}`));
    if (!got.startsWith(`migration ${NUM} needs 029 and 061 (supersession_proposals, derivations); this schema lacks one`) || (await made())) unrefused.push(`${table}: ${got.slice(0, 80)}`);
  }
  assert(unrefused.length === 0 && !(await made()) && (await kinds()) === kindsBefore && !/'part'/.test(kindsBefore) && (await proposal()) === proposalBefore,
    `without any one of the six functions or two tables it needs, the file is refused, a function by its own name and either table in the one message that names both; the table not made, the lineage kinds and the proposal as they were (${unrefused.join(" | ") || `${needs.length} functions and 2 tables tried`})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the151 });
  assert((await made()) && /'part'/.test(await kinds()) && (await proposal()) === proposalBefore,
    `applied: the table made, part among the lineage kinds, the pending proposal and its lineage row as they were (${await proposal()})`);

  // A part beside the proposal on the same pair, accepted: no pointer written, the proposal still pending.
  const RECIPE = `{"deterministic": false, "model": "stub"}`;
  const record = async (statement: string, shown: string, word: string) =>
    String(((await sql`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', ${statement}, ${shown}, ${word}, 'the later note reports it done', ${KEY}, ${await fp(O)}, ${await fp(N)}, (${RECIPE}::text)::jsonb) AS r`)[0].r as { action: string; id: string }).id);
  const part = await record("ship the importer by Friday", "the importer shipped on Thursday", "implements");
  // The reviewer says the status it read: another is refused, the row's own is not.
  const misread = (await sql`SELECT review_settled_part(${part}::uuid, 'accept', 'right', '{"name": "upgrade-151-op"}'::jsonb, false, 'stale') AS r`)[0].r as { ok: boolean; error?: string; status?: string };
  const accepted = (await sql`SELECT review_settled_part(${part}::uuid, 'accept', 'right', '{"name": "upgrade-151-op"}'::jsonb, false, 'pending') AS r`)[0].r as { ok: boolean; status: string; error?: string };
  const shape = async () => (await sql`SELECT (SELECT count(*)::int FROM thoughts WHERE supersedes IS NOT NULL) AS pointers, (SELECT status FROM supersession_proposals WHERE id = ${pid}::uuid) AS proposal,
      (SELECT status FROM settled_parts WHERE id = ${part}::uuid) AS part, (SELECT reviewed_by FROM settled_parts WHERE id = ${part}::uuid) AS by,
      (SELECT count(*)::int FROM derivations WHERE artifact_kind = 'part' AND artifact_id = ${part}::uuid) AS lineage`)[0] as { pointers: number; proposal: string; part: string; by: string | null; lineage: number };
  const after = await shape();
  assert(misread.ok === false && misread.error === "STALE_READ" && misread.status === "pending" && accepted.ok === true && after.pointers === 0 && after.proposal === "pending" && after.part === "accepted" && after.by === "upgrade-151-op" && after.lineage === 1,
    `a part recorded beside the proposal on the same pair and accepted by a reviewer who says the status it read, pending, one who says another refused: no pointer written, the proposal still pending, the reviewer and the lineage row recorded (${misread.error} on ${misread.status}, ${accepted.error ?? "accepted"}; ${JSON.stringify(after)})`);

  // The grants carried from the proposals' table.
  const may = async (role: string) => ((await sql`SELECT p, has_table_privilege(${role}, 'settled_parts', p) AS y FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p`) as unknown as { p: string; y: boolean }[]).filter((r) => r.y).map((r) => r.p).join();
  const grants = async () => `${await may(REVIEWER)} | ${await may(PASS)} | ${await may(READER)} | ${await may(UPD_ONLY)} | ${await may(INS_ONLY)}`;
  const GRANTS = "SELECT,UPDATE | SELECT,INSERT,UPDATE,DELETE |  |  | ";
  assert((await grants()) === GRANTS,
    `a role that decides proposals reads and updates parts, the pass's role also inserts and deletes, which is how an undecided part is judged again; a reader of the queue gains nothing, and nor does a role holding UPDATE or INSERT there alone (${await grants()})`);

  // The newer text moves: rebuild_derived sets a pending part stale, and the pending proposal, and leaves the accepted part.
  const pending = await record("the plan is to ship", "shipped on Thursday", "resolves");
  await sql`UPDATE thoughts SET content = 'upgrade 151: the importer shipped on Wednesday', content_fingerprint = content_fingerprint_of('upgrade 151: the importer shipped on Wednesday') WHERE id = ${N}::uuid`;
  const rb = (await sql`SELECT rebuild_derived(${N}::uuid, 'edit') AS r`)[0].r as { ok: boolean; stale_parts: number; stale_proposals: number };
  const moved = (await sql`SELECT (SELECT status FROM settled_parts WHERE id = ${pending}::uuid) AS pending, (SELECT status FROM settled_parts WHERE id = ${part}::uuid) AS accepted,
      (SELECT status FROM supersession_proposals WHERE id = ${pid}::uuid) AS proposal, (SELECT count(*)::int FROM thought_work_claims WHERE thought_id = ${N}::uuid AND work_type = ${KEY}) AS queued`)[0] as { pending: string; accepted: string; proposal: string; queued: number };
  assert(rb.ok === true && rb.stale_parts === 1 && rb.stale_proposals === 1 && moved.pending === "stale" && moved.accepted === "accepted" && moved.proposal === "stale" && moved.queued === 1,
    `a moved text sets the pending part stale beside the pending proposal, queues the newer thought once under their key, and leaves the accepted part (${JSON.stringify(rb)}; ${JSON.stringify(moved)})`);

  // ANALYZE on a real Postgres: the planner's statistics hold nothing of a part's words, where they do hold the
  // columns that are no thought's (the control: ANALYZE ran and sampled the table). A forgotten thought's quote would
  // otherwise stand in pg_statistic until the next ANALYZE.
  await sql`ANALYZE settled_parts`;
  const stats = (await sql`SELECT
      (SELECT count(*)::int FROM pg_stats WHERE tablename = 'settled_parts' AND attname IN ('statement', 'shown_by', 'reason', 'review_note')) AS words,
      (SELECT count(*)::int FROM pg_stats WHERE tablename = 'settled_parts_one_statement') AS identity,
      (SELECT count(*)::int FROM pg_stats WHERE tablename = 'settled_parts' AND attname IN ('word', 'status', 'holder')) AS others,
      (SELECT count(*)::int FROM pg_stats WHERE tablename IN ('settled_parts', 'settled_parts_one_statement')
          AND (COALESCE(most_common_vals::text, '') || COALESCE(histogram_bounds::text, '')) ~* 'importer|shipped|the plan is') AS quoting`)[0] as { words: number; identity: number; others: number; quoting: number };
  assert(stats.words === 0 && stats.identity === 0 && stats.others === 3 && stats.quoting === 0,
    `after ANALYZE the planner's statistics hold no value of a part's statement, showing words, reason or note, nor of the identity index's fingerprint, and do hold the word, the status and the holder (${JSON.stringify(stats)})`);

  // A re-apply with parts standing is a no-op: the rows, the triggers, the validated CHECK and the grants as they were.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the151 });
  const again = (await sql`SELECT (SELECT string_agg(status, ',' ORDER BY status) FROM settled_parts) AS parts,
      (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = 'settled_parts'::regclass AND NOT tgisinternal) AS triggers,
      (SELECT convalidated FROM pg_constraint WHERE conname = 'derivations_artifact_kind_check') AS valid`)[0] as { parts: string; triggers: number; valid: boolean };
  assert(again.parts === "accepted,stale" && again.triggers === 3 && again.valid === true && (await grants()) === GRANTS,
    `a re-apply with parts standing is a no-op: the rows, three triggers, the kind's CHECK validated over their lineage rows, the grants (${JSON.stringify(again)})`);

  const other = new SQL({ url: URL_, max: 1 });

  // The decision's two locks, each seen from a third session while a second holds what it waits for. Nothing here is
  // timed: each step waits until pg_stat_activity shows the decision waiting on a lock, or the decision has answered.
  const third = new SQL({ url: URL_, max: 1 });
  const thirdPid = Number((await third`SELECT pg_backend_pid() AS p`)[0].p);
  const NO_PART = "00000000-0000-4000-8000-000000000148";  // for a write that answered no id: a failed row, not a throw
  type Decided = { ok: boolean; error?: string; status?: string };
  type Written = { ok: boolean; action?: string; id?: string; replaced?: string | null; error?: string; older_edited?: boolean; newer_edited?: boolean };
  const waitOf = async (answered: Promise<unknown>): Promise<string> => {
    let done = false;
    void answered.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 600 && !done; i++) {
      const w = (await sql`SELECT wait_event_type AS t, wait_event AS e FROM pg_stat_activity WHERE pid = ${thirdPid}`)[0] as { t: string | null; e: string | null } | undefined;
      if (w?.t === "Lock") return String(w.e);
      await Bun.sleep(20);
    }
    return done ? "answered without waiting" : "never seen waiting";
  };
  // (1) The supersession lock first, then the row: while the lock is held elsewhere the decision waits on it, and the
  // part's row is free for another session to lock. Taken the other way round, the row would be held across the wait,
  // which is the order 036 took out of a proposal's review (a delete's cascade waits on that row holding the lock).
  const lockedPart = await record("a statement decided behind the lock", "words that show it", "updates");
  let waitedOn = "", rowWhileWaiting = "", decided: Promise<Decided> = Promise.resolve({ ok: false });
  await other.begin(async (held) => {
    await held`SELECT pg_advisory_xact_lock(hashtext('ob1:supersession-review'))`;
    decided = (async () => (await third`SELECT review_settled_part(${lockedPart}::uuid, 'reject', 'behind the lock', '{"name": "upgrade-151-op"}'::jsonb) AS r`)[0].r as Decided)();
    waitedOn = await waitOf(decided);
    rowWhileWaiting = await sql`SELECT 1 FROM settled_parts WHERE id = ${lockedPart}::uuid FOR UPDATE NOWAIT`.then(() => "free", (e: { errno?: string; message: string }) => `held (${e.errno ?? e.message.slice(0, 40)})`);
  });
  const afterLock = await decided;
  // (2) A write and a decision go one after the other on that lock. A stale statement is judged again in a transaction
  // not yet committed, which holds the lock; a decision on the stale row, made meanwhile by a reviewer who read it,
  // waits there, then finds the row gone: the judgement is another row, and stands undecided.
  const racedPart = await record("a statement judged again under a decision", "words that show it", "updates");
  await sql`UPDATE settled_parts SET status = 'stale' WHERE id = ${racedPart}::uuid`;
  let waitedOnRow = "", racedAgain: Written = { ok: false }, raced: Promise<Decided> = Promise.resolve({ ok: false });
  await other.begin(async (held) => {
    racedAgain = (await held`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', 'a statement judged again under a decision', 'other words', 'resolves', 'judged again', ${KEY}, ${await fp(O)}, ${await fp(N)}, (${RECIPE}::text)::jsonb) AS r`)[0].r as Written;
    raced = (async () => (await third`SELECT review_settled_part(${racedPart}::uuid, 'accept', 'on what was read', '{"name": "upgrade-151-op"}'::jsonb, true, 'stale') AS r`)[0].r as Decided)();
    waitedOnRow = await waitOf(raced);
  });
  const afterRow = await raced;
  const racedNow = (await sql`SELECT status, word, reviewed_at FROM settled_parts WHERE id = ${String(racedAgain.id ?? NO_PART)}::uuid`)[0] as { status: string; word: string; reviewed_at: Date | null } | undefined;
  // (2b) The row's own lock holds against a write that takes no advisory lock: a status written by hand. A reject made
  // by hand and not yet committed holds the row; a reject through the function waits for the row, then reads it as it
  // stands and is refused as a repeat. Without the row's lock it would read the row as it was, pending, and stamp it again.
  const handPart = await record("a statement decided by hand under a decision", "words that show it", "updates");
  let waitedOnHand = "", repeated: Promise<Decided> = Promise.resolve({ ok: true });
  await other.begin(async (held) => {
    await held`UPDATE settled_parts SET status = 'rejected', reviewed_at = clock_timestamp(), review_note = 'by hand' WHERE id = ${handPart}::uuid`;
    repeated = (async () => (await third`SELECT review_settled_part(${handPart}::uuid, 'reject', 'through the function', '{"name": "upgrade-151-op"}'::jsonb) AS r`)[0].r as Decided)();
    waitedOnHand = await waitOf(repeated);
  });
  const afterHand = await repeated;
  const handNote = String((await sql`SELECT review_note FROM settled_parts WHERE id = ${handPart}::uuid`)[0].review_note);

  // (2c) The write holds the row it meets. A statement that stands is named again in a transaction not yet committed,
  // which answers `stands`; a DELETE of that row by hand, which takes no advisory lock, waits for the write. With the
  // row left free, such a delete could land between the write's insert and its read of the row, and `stands` be
  // answered with no id (40 of 40 with that gap widened, review pass 3).
  const stoodPart = await record("a statement that stands under a delete by hand", "words that show it", "updates");
  let stoodAnswer: Written = { ok: false }, waitedOnStands = "", deleting: Promise<number> = Promise.resolve(-1);
  await other.begin(async (held) => {
    stoodAnswer = (await held`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', 'a statement that stands under a delete by hand', 'other words', 'resolves', 'judged again', ${KEY}, ${await fp(O)}, ${await fp(N)}, (${RECIPE}::text)::jsonb) AS r`)[0].r as Written;
    deleting = (async () => (await third`DELETE FROM settled_parts WHERE id = ${stoodPart}::uuid RETURNING 1 AS gone`).length)();
    waitedOnStands = await waitOf(deleting);
  });
  const deletedAfter = await deleting;

  // The write holds the supersession lock to its commit, and no lock on a thought's row that an edit waits for (its
  // foreign keys' key share is all), seen the same way. An edit here is the UPDATE of the row, which asks the weakest
  // lock an edit can (FOR NO KEY UPDATE).
  const moveTo = (id: string, content: string) => ({ id, content });
  // (3) A rebuild waits for a write, and an edit does not. The write of a part on the pair is not yet committed: both
  // thoughts' rows are free, and an edit of the older one is made at once. The rebuild that follows the edit waits on
  // the lock, so it finds the part and sets it stale. Without the lock the rebuild could end first, and the part then
  // commit pending on a text no longer there with nothing queued to have the pair judged again (8 of 400 pairs,
  // review pass 3). A lock on the two thoughts' rows added nothing to that, and made the edit wait.
  const [ofpHeld, nfpHeld] = [await fp(O), await fp(N)];
  const toO = moveTo(O, "upgrade 151: the plan was to ship the importer by Friday");
  let rowsUnderWrite = "", waitedOnWrite = "", heldPart = "", rebuildingO: Promise<{ ok: boolean; stale_parts: number }> = Promise.resolve({ ok: false, stale_parts: -1 });
  await other.begin(async (held) => {
    heldPart = String(((await held`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', 'a statement written under an edit', 'words that show it', 'updates', 'judged before the edit', ${KEY}, ${ofpHeld}, ${nfpHeld}, (${RECIPE}::text)::jsonb) AS r`)[0].r as Written).id ?? NO_PART);
    rowsUnderWrite = await sql`SELECT 1 FROM thoughts WHERE id IN (${O}::uuid, ${N}::uuid) FOR NO KEY UPDATE NOWAIT`.then(() => "free", (e: { errno?: string; message: string }) => `held (${e.errno ?? e.message.slice(0, 40)})`);
    // Made only if the rows are free: an edit that waited here would wait for this transaction, which waits for it.
    if (rowsUnderWrite === "free") await sql`UPDATE thoughts SET content = ${toO.content}, content_fingerprint = content_fingerprint_of(${toO.content}) WHERE id = ${toO.id}::uuid`;
    rebuildingO = (async () => (await third`SELECT rebuild_derived(${toO.id}::uuid, 'edit') AS r`)[0].r as { ok: boolean; stale_parts: number })();
    waitedOnWrite = await waitOf(rebuildingO);
  });
  const rebuiltO = await rebuildingO;
  const heldNow = String((await sql`SELECT status FROM settled_parts WHERE id = ${heldPart}::uuid`)[0]?.status);
  // (4) A write does not wait for an edit. The newer text is edited in a transaction not yet committed; a write of a
  // judgement of the text as it stands, which the edit is not yet, is made at once. The edit then commits, and the
  // part stands pending at the old text, as one recorded a moment before the edit would: an accept of it is refused
  // by its side, and the rebuild that follows the edit sets it stale.
  const [ofpWas, nfpWas] = [await fp(O), await fp(N)];
  const toN = moveTo(N, "upgrade 151: the importer shipped on Tuesday");
  let waitedOnEdit = "", writing: Promise<Written> = Promise.resolve({ ok: false });
  await other.begin(async (held) => {
    await held`UPDATE thoughts SET content = ${toN.content}, content_fingerprint = content_fingerprint_of(${toN.content}) WHERE id = ${toN.id}::uuid`;
    writing = (async () => (await third`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', 'a statement judged under an edit', 'words that show it', 'updates', 'judged before the edit', ${KEY}, ${ofpWas}, ${nfpWas}, (${RECIPE}::text)::jsonb) AS r`)[0].r as Written)();
    waitedOnEdit = await waitOf(writing);
  });
  const written = await writing;
  const underEdit = String(written.id ?? NO_PART);
  const acceptUnderEdit = (await sql`SELECT review_settled_part(${underEdit}::uuid, 'accept', 'on a moved text', '{"name": "upgrade-151-op"}'::jsonb) AS r`)[0].r as Decided & { newer_edited?: boolean };
  const rebuiltUnderEdit = (await sql`SELECT rebuild_derived(${N}::uuid, 'edit') AS r`)[0].r as { ok: boolean; stale_parts: number };
  const underEditNow = String((await sql`SELECT status FROM settled_parts WHERE id = ${underEdit}::uuid`)[0]?.status);
  // (6) The rebuild reads a part under its row's lock. A part is recorded and its newer text then moves; a reject of
  // it written by hand and not yet committed holds the row. The rebuild of the moved thought waits for the row, then
  // counts the part as it stands, decided: kept, not set stale. Without the lock it would count a part stale that is not.
  const rebuildPart = await record("a statement decided by hand under a rebuild", "words that show it", "updates");
  const toN3 = moveTo(N, "upgrade 151: the importer shipped on Sunday");
  await sql`UPDATE thoughts SET content = ${toN3.content}, content_fingerprint = content_fingerprint_of(${toN3.content}) WHERE id = ${toN3.id}::uuid`;
  let waitedOnPart = "", rebuilding: Promise<{ ok: boolean; stale_parts: number }> = Promise.resolve({ ok: false, stale_parts: -1 });
  await other.begin(async (held) => {
    await held`UPDATE settled_parts SET status = 'rejected', reviewed_at = clock_timestamp(), review_note = 'by hand' WHERE id = ${rebuildPart}::uuid`;
    rebuilding = (async () => (await third`SELECT rebuild_derived(${N}::uuid, 'edit') AS r`)[0].r as { ok: boolean; stale_parts: number })();
    waitedOnPart = await waitOf(rebuilding);
  });
  const rebuiltN = await rebuilding;
  const rebuildPartNow = String((await sql`SELECT status FROM settled_parts WHERE id = ${rebuildPart}::uuid`)[0].status);
  // (7) The write reads its texts after it has the lock. While another holds the supersession lock the write waits on
  // it, with both thoughts' rows free to an edit; the newer text is edited meanwhile; the lock let go, the write reads
  // the text as the edit left it and is answered by its side. Read before the wait, the text would have been the old
  // one, and the judgement of it recorded.
  const [ofpQ, nfpQ] = [await fp(O), await fp(N)];
  const toN4 = moveTo(N, "upgrade 151: the importer shipped on Saturday");
  let writeWaitedOn = "", thoughtsWhileWaiting = "", queued: Promise<Written> = Promise.resolve({ ok: true });
  await other.begin(async (held) => {
    await held`SELECT pg_advisory_xact_lock(hashtext('ob1:supersession-review'))`;
    queued = (async () => (await third`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', 'a statement written behind the lock', 'words that show it', 'updates', 'judged', ${KEY}, ${ofpQ}, ${nfpQ}, (${RECIPE}::text)::jsonb) AS r`)[0].r as Written)();
    writeWaitedOn = await waitOf(queued);
    thoughtsWhileWaiting = await sql`SELECT 1 FROM thoughts WHERE id IN (${O}::uuid, ${N}::uuid) FOR NO KEY UPDATE NOWAIT`.then(() => "free", (e: { errno?: string; message: string }) => `held (${e.errno ?? e.message.slice(0, 40)})`);
    if (thoughtsWhileWaiting === "free") await sql`UPDATE thoughts SET content = ${toN4.content}, content_fingerprint = content_fingerprint_of(${toN4.content}) WHERE id = ${toN4.id}::uuid`;
  });
  const afterQueue = await queued;
  const behindLock = Number((await sql`SELECT count(*)::int AS c FROM settled_parts WHERE statement = 'a statement written behind the lock'`)[0].c);
  // (8) One at a time: a write and a decision each take the lock whole, as every other taker does. A second write waits
  // behind a first not yet committed, and a second decision, of another part, behind a first. Taken shared, each would
  // run beside its like: nothing above would see it (a rebuild, a delete and a decision of the other kind would still
  // wait), the writes would no longer be single file, and two decisions would rest on the row's lock alone.
  const [ofpFile, nfpFile] = [await fp(O), await fp(N)];
  const fileA = await record("a statement decided first of two", "words that show it", "updates");
  const fileB = await record("a statement decided second of two", "words that show it", "updates");
  let secondWriteWaitedOn = "", secondDecisionWaitedOn = "", secondWrite: Promise<Written> = Promise.resolve({ ok: false }), secondDecision: Promise<Decided> = Promise.resolve({ ok: false });
  await other.begin(async (held) => {
    await held`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', 'a statement written first of two', 'words that show it', 'updates', 'judged', ${KEY}, ${ofpFile}, ${nfpFile}, (${RECIPE}::text)::jsonb) AS r`;
    secondWrite = (async () => (await third`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', 'a statement written second of two', 'words that show it', 'updates', 'judged', ${KEY}, ${ofpFile}, ${nfpFile}, (${RECIPE}::text)::jsonb) AS r`)[0].r as Written)();
    secondWriteWaitedOn = await waitOf(secondWrite);
  });
  const afterSecondWrite = await secondWrite;
  await other.begin(async (held) => {
    await held`SELECT review_settled_part(${fileA}::uuid, 'reject', 'the first of two', '{"name": "upgrade-151-op"}'::jsonb) AS r`;
    secondDecision = (async () => (await third`SELECT review_settled_part(${fileB}::uuid, 'reject', 'the second of two', '{"name": "upgrade-151-op"}'::jsonb) AS r`)[0].r as Decided)();
    secondDecisionWaitedOn = await waitOf(secondDecision);
  });
  const afterSecondDecision = await secondDecision;
  await third.close();
  await other.close();
  assert(waitedOn === "advisory" && rowWhileWaiting === "free" && afterLock.ok === true && afterLock.status === "rejected",
    `a decision waits on the supersession lock before it takes the part's row: held elsewhere, the decision waits on it with the row free, and is made once the lock is let go (waited on ${waitedOn}, the row ${rowWhileWaiting}, then ${afterLock.status ?? afterLock.error})`);
  assert(waitedOnRow === "advisory" && racedAgain.action === "recorded" && racedAgain.replaced === racedPart && racedAgain.id !== racedPart
      && afterRow.ok === false && afterRow.error === "NOT_FOUND" && racedNow?.status === "pending" && racedNow.word === "resolves" && racedNow.reviewed_at === null,
    `a decision made while its statement is judged again, not yet committed, waits on the lock the two share, then finds the row it read gone, forced or not: the judgement is another row and stands undecided (waited on ${waitedOnRow}; ${afterRow.error ?? "DECIDED"}; the new row ${racedNow?.status}/${racedNow?.word})`);
  assert(["transactionid", "tuple"].includes(waitedOnHand) && afterHand.ok === false && afterHand.error === "ALREADY_REJECTED" && handNote === "by hand",
    `a decision takes the part's row: behind a reject written by hand and not yet committed it waits for the row, then reads it as it stands and is refused as a repeat, the row as the hand left it (waited on ${waitedOnHand}; ${afterHand.error ?? "DECIDED"}; note ${handNote})`);
  assert(stoodAnswer.action === "stands" && stoodAnswer.id === stoodPart && ["transactionid", "tuple"].includes(waitedOnStands) && deletedAfter === 1,
    `a write holds the row it answers as standing: a DELETE of that row by hand waits for the write not yet committed, and is made after it (${stoodAnswer.action} ${stoodAnswer.id === stoodPart ? "the row" : "ANOTHER ROW"}; the delete waited on ${waitedOnStands}, then removed ${deletedAfter})`);
  assert(rowsUnderWrite === "free" && waitedOnWrite === "advisory" && rebuiltO.ok === true && rebuiltO.stale_parts >= 1 && heldNow === "stale",
    `a write holds the supersession lock to its commit and no lock an edit waits for: under a write not yet committed both thoughts' rows are free to an edit and the older is edited, and the rebuild that follows the edit waits on the lock, then finds the part and sets it stale (the rows ${rowsUnderWrite}; the rebuild waited on ${waitedOnWrite}; stale_parts ${rebuiltO.stale_parts}, the part ${heldNow})`);
  assert(waitedOnEdit === "answered without waiting" && written.ok === true && written.action === "recorded"
      && acceptUnderEdit.ok === false && acceptUnderEdit.error === "EDITED_SINCE" && acceptUnderEdit.newer_edited === true && rebuiltUnderEdit.ok === true && rebuiltUnderEdit.stale_parts >= 1 && underEditNow === "stale",
    `…and a write does not wait for an edit not yet committed: it reads the text as it stands and records its part, which the edit's commit leaves pending at the old text; an accept of it is refused by its side, and the edit's rebuild sets it stale (${waitedOnEdit}; ${written.action ?? written.error}; accept ${acceptUnderEdit.error ?? "DECIDED"}; stale_parts ${rebuiltUnderEdit.stale_parts}, the part ${underEditNow})`);
  assert(["transactionid", "tuple"].includes(waitedOnPart) && rebuiltN.ok === true && rebuiltN.stale_parts === 0 && rebuildPartNow === "rejected",
    `a rebuild reads a part under its row's lock: behind a reject written by hand and not yet committed it waits for the row, then counts the part as it stands, decided, and sets nothing stale (waited on ${waitedOnPart}; stale_parts ${rebuiltN.stale_parts}, the part ${rebuildPartNow})`);
  assert(writeWaitedOn === "advisory" && thoughtsWhileWaiting === "free" && afterQueue.ok === false && afterQueue.error === "EDITED_SINCE" && afterQueue.older_edited === false && afterQueue.newer_edited === true && behindLock === 0,
    `a write reads its texts after it has the supersession lock: held elsewhere, the write waits on it with both thoughts' rows free to an edit; the newer text edited meanwhile, the write is answered by its side once the lock is let go, and writes nothing (waited on ${writeWaitedOn}, the rows ${thoughtsWhileWaiting}, then ${afterQueue.error ?? afterQueue.action}, newer ${afterQueue.newer_edited}; ${behindLock} rows)`);
  assert(secondWriteWaitedOn === "advisory" && afterSecondWrite.ok === true && afterSecondWrite.action === "recorded" && secondDecisionWaitedOn === "advisory" && afterSecondDecision.ok === true && afterSecondDecision.status === "rejected",
    `writes go one at a time, and so do decisions: a second write waits on the supersession lock behind a first not yet committed, and a second decision, of another part, behind a first; each is made once the first commits (the write waited on ${secondWriteWaitedOn}, then ${afterSecondWrite.action ?? afterSecondWrite.error}; the decision waited on ${secondDecisionWaitedOn}, then ${afterSecondDecision.status ?? afterSecondDecision.error})`);

  for (const role of [REVIEWER, PASS, READER, UPD_ONLY, INS_ONLY]) await sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  await sql.close();
}

console.log("\n[20co] Migration 152: onto a populated brain at the file before it — refused by name without 140's ob1_work_claim_cap, nothing added; then applied: the claims standing keep NULL (uncounted) and stay so through renewals, a claim after it starts at 0 and counts each renewal by either path, a refusal counting nothing; the server's listing (143's columns, renewals read by each claim's id) carries each count; a re-apply keeps them (SMD-4540)");
{
  const the152 = MIGRATIONS.find((f) => /^\d{3}_claim_renewals\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the152 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`SELECT set_agent_kind('up-ren', 'agent')`;
  await sql`SELECT set_agent_kind('up-ren-b', 'agent')`;
  const H = JSON.stringify({ name: "up-ren" }), B = JSON.stringify({ name: "up-ren-b" });
  type Answer = { outcome: string; code: string | null; claim: { id: string; renewals?: number | null } | null; token: string | null };
  const claim = async (issue: string, actor: string, token: string | null = null) =>
    (await sql`SELECT claim_work(${issue}, NULL, NULL, 14400, ${token}, (${actor}::text)::jsonb) AS r`)[0].r as Answer;
  const renew = async (id: string, token: string, actor: string) =>
    (await sql`SELECT renew_work_claim(${id}::uuid, ${token}, 14400, (${actor}::text)::jsonb) AS r`)[0].r as Answer;
  const countOf = async (id: string) => ((await sql`SELECT renewals FROM work_claims WHERE id = ${id}::uuid`)[0] as { renewals: number | null }).renewals;
  const column = async () => Number((await sql`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'work_claims' AND column_name = 'renewals'`)[0].n);
  const apply152 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the152 });

  // A claim made before 152, renewed once there.
  const old = await claim("SMD-7301", H);
  await renew(old.claim!.id, old.token!, H);

  // Without 140's ob1_work_claim_cap (the carried claim_work calls it): refused by name, no column added.
  await sql`ALTER FUNCTION ob1_work_claim_cap() RENAME TO ob1_work_claim_cap_away`;
  const without = await apply152().then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_work_claim_cap_away() RENAME TO ob1_work_claim_cap`;
  assert(/^migration 152 needs 140 \(ob1_work_claim_cap\); this schema lacks it/.test(without) && (await column()) === 0,
    `without 140's ob1_work_claim_cap the file is refused by name, and no renewals column is added (${without.slice(0, 80)})`);

  await apply152();

  // The claim from before stays uncounted, through a renewal by either path; one after starts at 0 and counts both.
  const oldAgain = await renew(old.claim!.id, old.token!, H);
  const oldByClaim = await claim("SMD-7301", H, old.token);
  const fresh = await claim("SMD-7302", H);
  const f1 = await renew(fresh.claim!.id, fresh.token!, H);
  const f2 = await claim("SMD-7302", H, fresh.token);
  const refused = await renew(fresh.claim!.id, fresh.token!, B);
  assert((await column()) === 1 && oldAgain.claim!.renewals === null && oldByClaim.claim!.renewals === null && (await countOf(old.claim!.id)) === null
         && fresh.claim!.renewals === 0 && f1.claim!.renewals === 1 && f2.claim!.renewals === 2 && refused.code === "CLAIM_NOT_YOURS" && (await countOf(fresh.claim!.id)) === 2,
    `a claim standing at the upgrade stays uncounted through renewals by either path; one after starts at 0 and counts each, another key's refusal counting nothing (${JSON.stringify([oldAgain.claim?.renewals, oldByClaim.claim?.renewals, fresh.claim?.renewals, f1.claim?.renewals, f2.claim?.renewals, refused.code])})`);

  // The server's listing (store-sql.ts's expression): list_work_claims as 143 made it, each count read by the claim's id.
  const listed = (await sql`
    SELECT l.issue, (SELECT (to_jsonb(w) ->> 'renewals')::int FROM work_claims w WHERE w.id = l.id) AS renewals
      FROM list_work_claims(ARRAY['SMD-7301', 'SMD-7302'], NULL, true, 10) WITH ORDINALITY AS l ORDER BY l.ordinality`) as { issue: string; renewals: number | null }[];
  assert(JSON.stringify(listed.map((r) => [r.issue, r.renewals])) === JSON.stringify([["SMD-7301", null], ["SMD-7302", 2]]),
    `the server's listing carries each claim's count, NULL for the one from before (${JSON.stringify(listed)})`);

  // A re-apply keeps every count, and a new claim still starts at 0.
  await apply152();
  const later = await claim("SMD-7303", H);
  assert((await countOf(old.claim!.id)) === null && (await countOf(fresh.claim!.id)) === 2 && later.claim!.renewals === 0,
    `a re-apply keeps every count, and a new claim still starts at 0 (${await countOf(fresh.claim!.id)}, ${later.claim?.renewals})`);

  await sql.close();
}

console.log("\n[20cp] Migration 153: onto a populated brain at the file before it — refused without each function it needs and 130's index, by name, nothing made; then applied: the bare pr: and version: subjects and their thread as they were, nothing mapped until an operator names a repository; a key scoped to its repository admitted; the setting's grants carried from thought_facets' (a reader SELECT, a writer of facets and sources SELECT, INSERT and UPDATE, a writer of facets alone SELECT); an operator's setting maps the standing keys, the thread kept under the scoped key; a re-apply with a setting standing a no-op (SMD-3887)");
{
  const the153 = MIGRATIONS.find((f) => /^\d{3}_subject_repo_scope\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the153.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the153 });
  const sql = new SQL({ url: URL_, max: 1 });
  try {
    const K = "subject:upgrade-153@p1";
    const thought = async (content: string, mins: number) =>
      String((await sql`INSERT INTO thoughts (content, content_fingerprint, created_at) VALUES (${content}, content_fingerprint_of(${content}), '2027-07-01T00:00:00Z'::timestamptz + make_interval(mins => ${mins}::int)) RETURNING id`)[0].id);
    const subjects = async (id: string, keys: string[]) =>
      // An array literal: Bun's client sends a JS array as no Postgres array here (these keys hold no comma or quote).
      sql`SELECT record_thought_subjects(${id}::uuid, ${`{${keys.join(",")}}`}::text[], 'model', ${K}, NULL::uuid, (SELECT content_fingerprint_of(content) FROM thoughts WHERE id = ${id}::uuid), '{"deterministic": false}'::jsonb)`;
    const a = await thought("upgrade 153: PR 12 opened", 1), b = await thought("upgrade 153: PR 12 reviewed", 2), c = await thought("upgrade 153: v1.4 cut", 3);
    await subjects(a, ["pr:12"]);
    await subjects(b, ["pr:12"]);
    await subjects(c, ["version:v1.4"]);
    const READER = "ob1_upgrade_153_reader", WRITER = "ob1_upgrade_153_writer", FACETS = "ob1_upgrade_153_facets", NONE = "ob1_upgrade_153_none";
    await sql.unsafe(`CREATE ROLE ${READER} NOLOGIN; CREATE ROLE ${WRITER} NOLOGIN; CREATE ROLE ${NONE} NOLOGIN; CREATE ROLE ${FACETS} NOLOGIN;
                      GRANT SELECT ON thought_facets TO ${READER}; GRANT SELECT, INSERT ON thought_facets TO ${WRITER}; GRANT INSERT ON thought_sources TO ${WRITER};
                      GRANT SELECT, INSERT, UPDATE ON thought_facets TO ${FACETS}`);
    const keys = async () => ((await sql`SELECT payload->>'key' AS k FROM thought_facets WHERE kind = 'subject' AND valid_until IS NULL ORDER BY 1`) as unknown as { k: string }[]).map((r) => r.k).join(",");
    const edges = async (key: string) => ((await sql`SELECT count(*)::int AS n FROM thought_facets WHERE kind = 'relation' AND valid_until IS NULL AND payload->>'key' = ${key}`)[0] as { n: number }).n;
    const made = async () => (await sql`SELECT to_regclass('subject_repo_settings') IS NOT NULL AS m`)[0].m as boolean;
    const keysBefore = await keys(), edgesBefore = await edges("pr:12");

    // Without any one thing it needs, the file is refused by name and makes nothing.
    const apply153 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the153 }).then(() => "applied", (e: Error) => e.message);
    const needs: [string, string, string][] = [
      ["content_fingerprint_of", "text", "016 (content_fingerprint_of)"],
      ["ob1_registry_kind", "uuid, text", "046 (ob1_registry_kind)"],
      ["ob1_actor_agent_id", "", "061 (ob1_actor_agent_id)"],
      ["subject_key_valid", "text", "111 (subject_key_valid)"],
      ["ob1_record_derivation", "text, uuid, uuid[], text[], text, jsonb, uuid", "111 (ob1_record_derivation)"],
      ["ob1_filed_ticket", "jsonb", "113 (ob1_filed_ticket)"],
      ["ob1_work_claim_actor", "jsonb, text", "115 (ob1_work_claim_actor)"],
      ["ob1_thread_relink_subject", "", "120 (ob1_thread_relink_subject)"],
    ];
    const unrefused: string[] = [];
    for (const [name, args, says] of needs) {
      await sql.unsafe(`ALTER FUNCTION ${name}(${args}) RENAME TO ${name}_away`);
      const got = await apply153();
      await sql.unsafe(`ALTER FUNCTION ${name}_away(${args}) RENAME TO ${name}`).catch((e: Error) => unrefused.push(`${name} could not be put back: ${e.message.slice(0, 60)}`));
      if (!got.startsWith(`migration ${NUM} needs ${says}; this schema lacks it`) || (await made())) unrefused.push(`${name}: ${got.slice(0, 80)}`);
    }
    await sql.unsafe(`ALTER INDEX thought_facets_subject_key_uniq RENAME TO thought_facets_subject_key_uniq_away`);
    const noIndex = await apply153();
    await sql.unsafe(`ALTER INDEX thought_facets_subject_key_uniq_away RENAME TO thought_facets_subject_key_uniq`);
    if (!noIndex.startsWith(`migration ${NUM} needs 130 (thought_facets_subject_key_uniq`) || (await made())) unrefused.push(`the index: ${noIndex.slice(0, 80)}`);
    assert(unrefused.length === 0 && !(await made()) && (await keys()) === keysBefore,
      `without any one of the eight functions or 130's index it needs, the file is refused by name; nothing made, the keys as they were (${unrefused.join(" | ") || `${needs.length} functions and the index tried`})`);

    await applyMigrations(URL_, { ...OPTS, only: (f) => f === the153 });
    const scopedOk = (await sql`SELECT subject_key_valid('pr:mharris-sgymd/ob1#12') AS a, subject_key_valid('version:o/r@v1.4') AS b, subject_key_valid('pr:12') AS c`)[0] as { a: boolean; b: boolean; c: boolean };
    assert((await made()) && (await keys()) === keysBefore && keysBefore === "pr:12,pr:12,version:v1.4" && (await edges("pr:12")) === edgesBefore && edgesBefore === 1
           && scopedOk.a && scopedOk.b && scopedOk.c && (await sql`SELECT ob1_subject_repo() AS r`)[0].r === null,
      `applied: the table made, the bare keys and their thread as they were, nothing mapped, no repository; a key scoped to its repository admitted beside the bare one (${await keys()}; ${edgesBefore} edge)`);

    // The setting's grants, carried from thought_facets'.
    const may = async (role: string) => ((await sql`SELECT p, has_table_privilege(${role}, 'subject_repo_settings', p) AS y FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`) as unknown as { p: string; y: boolean }[]).filter((r) => r.y).map((r) => r.p).join();
    const grants = async () => `${await may(READER)} | ${await may(WRITER)} | ${await may(FACETS)} | ${await may(NONE)}`;
    assert((await grants()) === "SELECT | SELECT,INSERT,UPDATE | SELECT | ",
      `a reader of thought_facets reads the setting, a writer of facets and sources (the structure group's) also inserts and updates it, a writer of facets alone (the deliverables group's) reads it, a role with neither gains nothing (${await grants()})`);

    // An operator names the repository: the standing keys mapped, the thread kept under the scoped key.
    await sql`SELECT set_agent_kind('upgrade-153-op', 'operator')`;
    const op = String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'upgrade-153-op'`)[0].id);
    // Through text: Bun's client sends a string cast straight to jsonb as a jsonb string, not the object.
    const set = (await sql`SELECT set_subject_repo('o/r', (${JSON.stringify({ name: "upgrade-153-op", agent_id: op })}::text)::jsonb) AS r`)[0].r as { ok: boolean; mapped: number; keys: number };
    assert(set.ok === true && set.mapped === 3 && set.keys === 2 && (await keys()) === "pr:o/r#12,pr:o/r#12,version:o/r@v1.4" && (await edges("pr:12")) === 0 && (await edges("pr:o/r#12")) === 1,
      `an operator's setting maps the three standing keys to two scoped ones, and the thread's edge closes under the bare key and stands under the scoped one (${JSON.stringify(set)}; ${await keys()})`);

    // The sweep reads a found bare key as the scoped key standing from it, as the door writes it (review pass 5): the
    // set found again is the set kept, not a new key.
    assert(sameKeys(["pr:12"], ["pr:o/r#12"]) && sameKeys(["version:v1.4", "ticket:SMD-1"], ["ticket:SMD-1", "version:o/r@v1.4"]) && !sameKeys(["pr:13"], ["pr:o/r#12"])
           && !sameKeys(["pr:12", "pr:13"], ["pr:o/r#12"]) && sameKeys(null, []) && !sameKeys(["pr:o2/y#12"], ["pr:o/r#12"]),
      "sameKeys reads a found bare key as the scoped one standing from it, and no other key so");

    // The settings guard reads the setter's frame schema-qualified too (review pass 4): in a fresh session whose path
    // shows another function of its name first, PL/pgSQL compiles public.set_subject_repo, called by its schema, under
    // a qualified name. A session that compiled it before keeps the name it compiled, so the call needs its own.
    await sql.unsafe(`CREATE SCHEMA ob1_shadow_153; CREATE FUNCTION ob1_shadow_153.set_subject_repo(p_repo text, p_actor jsonb, p_remap_previous boolean) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$`);
    const fresh = new SQL({ url: URL_, max: 1 });
    let shadowed: string[] = [];
    try {
      await fresh.unsafe(`SET search_path = ob1_shadow_153, public`);
      for (const repo of ["o/q", "o/r"]) {
        const r = (await fresh`SELECT public.set_subject_repo(${repo}, (${JSON.stringify({ name: "upgrade-153-op", agent_id: op })}::text)::jsonb) AS r`)[0].r as { ok: boolean; changed: boolean };
        shadowed.push(`${r.ok}:${r.changed}`);
      }
    } catch (e) {
      shadowed = [`threw: ${(e as Error).message.slice(0, 120)}`];
    } finally {
      await fresh.close();
      await sql.unsafe(`DROP FUNCTION ob1_shadow_153.set_subject_repo(text, jsonb, boolean); DROP SCHEMA ob1_shadow_153`);
    }
    assert(shadowed.join(",") === "true:true,true:true" && (await sql`SELECT ob1_subject_repo() AS r`)[0].r === "o/r",
      `the setter, called by its schema in a fresh session where its name is another's on the path, writes its setting past the guard (${shadowed.join(", ")})`);

    // A re-apply with a setting standing is a no-op.
    await applyMigrations(URL_, { ...OPTS, only: (f) => f === the153 });
    assert((await keys()) === "pr:o/r#12,pr:o/r#12,version:o/r@v1.4" && (await sql`SELECT ob1_subject_repo() AS r`)[0].r === "o/r" && (await grants()) === "SELECT | SELECT,INSERT,UPDATE | SELECT | ",
      `a re-apply with a setting standing is a no-op: the keys, the repository and the grants as they were (${await keys()}; ${await grants()})`);

    for (const role of [READER, WRITER, FACETS, NONE]) await sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await sql.close();
  }
}

console.log("\n[20cq] Migration 154: onto a populated brain at the file before it — refused by name without 151's settled_parts or a table 149's read reads, no function made; then applied: the parts standing are kept as they are; an undecided one at a text that has since moved reads stale, is refused a settle that names the texts as they were and removed by one that names them as they stand, the supersession lock and the part's row held in the call's transaction and no thought's row locked, and refused above READ COMMITTED; a decided one is kept by the settle and no longer read from the apply on, where the read before the file read it stale for good; applied again a no-op (SMD-4446)");
{
  const the154 = MIGRATIONS.find((f) => /^\d{3}_stale_parts\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the154.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the154 });
  const sql = new SQL({ url: URL_, max: 1 });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
  const fp = async (id: string) => String((await sql`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const KEY = "consolidate:stub+writer@p4d6";
  const part = async (o: string, n: string, statement: string, shown: string) =>
    String(((await sql`SELECT record_settled_part(${o}::uuid, ${n}::uuid, 'older', ${statement}, ${shown}, 'updates', 'made up for the upgrade', ${KEY}, ${await fp(o)}, ${await fp(n)}, '{"deterministic": false, "model": "stub"}'::jsonb) AS r`)[0].r as { id: string }).id);
  type Settle = { ok: boolean; action?: string; error?: string; was?: string; status?: string };
  const settle = async (id: string, o: string, n: string) => (await sql`SELECT settle_stale_part(${id}::uuid, ${o}, ${n}) AS r`)[0].r as Settle;
  type V = { thoughts: { freshness: { kinds: { kind: string; state: string }[] } }[] };
  const partKind = async (id: string) => ((await sql`SELECT thought_validity(${`{${id}}`}::uuid[]) AS r`)[0].r as V).thoughts[0].freshness.kinds.find((k) => k.kind === "part")?.state ?? "absent";
  const made = async () => (await sql`SELECT to_regprocedure('settle_stale_part(uuid, text, text)') IS NOT NULL AS m`)[0].m as boolean;
  const parts = async () => JSON.stringify(await sql`SELECT id::text AS id, status, older_fingerprint, newer_fingerprint FROM settled_parts ORDER BY id`);
  const apply154 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the154 }).then(() => "applied", (e: Error) => e.message);

  // A brain at the file before it: a pair with two parts, one accepted, and the older text edited since.
  const O = await thought("upgrade 154: the count stands at 40; the review is open");
  const N = await thought("upgrade 154: the count is 52 now; the review closed");
  const undecided = await part(O, N, "the count stands at 40", "the count is 52 now");
  const decided = await part(O, N, "the review is open", "the review closed");
  await sql`SELECT review_settled_part(${decided}::uuid, 'accept')`;
  const oJudged = await fp(O);
  const movedText = "upgrade 154: the count was 40 in March; the review is open";
  await sql`UPDATE thoughts SET content = ${movedText}, content_fingerprint = content_fingerprint_of(${movedText}) WHERE id = ${O}::uuid`;
  const oNow = await fp(O), nNow = await fp(N);
  const before = await parts();
  // The read before the file has no arm for a part's row: both rows read as standing, at a moved text stale. Each
  // part's own record is read, since the kind is the worst of the two (review pass 5: `stale` before and after said
  // nothing of the accepted part's row, the undecided one's reading stale either way).
  const recordsOf = async (id: string) => ((await sql`SELECT thought_validity(${`{${id}}`}::uuid[]) AS r`)[0].r as { thoughts: { freshness: { records: { kind: string; artifact: string; state: string }[] } }[] })
    .thoughts[0].freshness.records.filter((r) => r.kind === "part").map((r) => `${r.artifact === decided ? "decided" : r.artifact === undecided ? "undecided" : "other"}=${r.state}`).sort().join();
  const kindBefore = await partKind(N);
  const recordsBefore = await recordsOf(N);

  // Without 151's settled_parts the file is refused by name, the table and each of its three columns the file
  // reads, and makes no function; and without one thing 149's read reads, by that name alone (review pass 5: the
  // message was read to its second name, so the guard without two of the columns, or without all of what 149 reads,
  // passed).
  await sql`ALTER TABLE settled_parts RENAME TO settled_parts_away`;
  const without = await apply154();
  await sql`ALTER TABLE settled_parts_away RENAME TO settled_parts`;
  await sql`ALTER TABLE ob1_superseded_by RENAME TO ob1_superseded_by_away`;
  const withoutRead = await apply154();
  await sql`ALTER TABLE ob1_superseded_by_away RENAME TO ob1_superseded_by`;
  const NEEDS = `migration ${NUM} needs 016, 029, 042, 046, 050, 061, 063, 068, 114, 134, 139, 149 and 151; this schema lacks `;
  assert(without === `${NEEDS}settled_parts, settled_parts.older_fingerprint, settled_parts.newer_fingerprint, settled_parts.status` && withoutRead === `${NEEDS}ob1_superseded_by` && !(await made()),
    `without 151's settled_parts the file is refused by name, the table and its three columns, and without a table 149's read reads, by that one; settle_stale_part is not made (${without}; ${withoutRead})`);

  const applied = await apply154();
  const kept = await parts();
  const kindAfter = await partKind(N);
  const recordsAfter = await recordsOf(N);
  // On a real Postgres, in one session ([139] runs on PGlite and reads the settle's order from its source): above
  // READ COMMITTED the settle is refused with its code; and inside its caller's transaction it holds the supersession
  // advisory lock and the part's row, has read the thoughts with no row of theirs locked, and leaves no advisory lock
  // once that transaction ends (review pass 5: no row on a real Postgres held a lock or the level).
  await sql.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ");
  const aboveLevel = await settle(undecided, oJudged, nNow).then(() => "answered", (e: Error) => `${String((e as { errno?: unknown }).errno ?? "?")}: ${e.message}`);
  await sql.unsafe("ROLLBACK");
  // The settle on the parts the brain already held: by the texts as they were judged it is refused; by the texts as
  // they stand it removes the undecided part and keeps the reviewer's.
  await sql.unsafe("BEGIN");
  const byOldRead = await settle(undecided, oJudged, nNow);
  const held = ((await sql`SELECT l.locktype || ':' || COALESCE(c.relname, '') || ':' || l.mode AS m FROM pg_locks l LEFT JOIN pg_class c ON c.oid = l.relation
                            WHERE l.pid = pg_backend_pid() AND l.granted AND (l.locktype = 'advisory' OR c.relname IN ('settled_parts', 'thoughts')) ORDER BY 1`) as { m: string }[]).map((r) => r.m).join();
  await sql.unsafe("COMMIT");
  const heldAfter = Number((await sql`SELECT count(*)::int AS c FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'`)[0].c);
  const removed = await settle(undecided, oNow, nNow);
  const onDecided = await settle(decided, oNow, nNow);
  const left = (await sql`SELECT id::text AS id, status FROM settled_parts ORDER BY id`) as { id: string; status: string }[];
  const kindSettled = await partKind(N);
  assert(applied === "applied" && (await made()) && kept === before && oNow !== oJudged && kindBefore === "stale" && kindAfter === "stale"
         && recordsBefore === "decided=stale,undecided=stale" && recordsAfter === "undecided=stale"
         && byOldRead.error === "EDITED_SINCE" && removed.action === "removed" && removed.was === "pending" && onDecided.error === "DECIDED" && onDecided.status === "accepted"
         && left.length === 1 && left[0].id === decided && left[0].status === "accepted" && kindSettled === "absent",
    `applied, the parts standing are as they were; the undecided one at a moved text reads stale, is refused a settle by the texts as judged and removed by one at the texts as they stand; the accepted one is kept and no longer read from the apply on, where the read before read it stale (${kindBefore} before, ${kindAfter} after, ${kindSettled} once settled; each part's record before the file: ${recordsBefore}; after it: ${recordsAfter}; ${byOldRead.error}, ${removed.action}, ${onDecided.error}; ${left.length} left)`);
  assert(aboveLevel === "0A000: settle_stale_part must run under READ COMMITTED; this transaction is REPEATABLE READ"
         && held === "advisory::ExclusiveLock,relation:settled_parts:RowShareLock,relation:thoughts:AccessShareLock" && heldAfter === 0,
    `on this Postgres the settle is refused above READ COMMITTED with its code; in its caller's transaction it holds the supersession advisory lock and the part's row and locks no thought's row, and no advisory lock is left once the transaction ends (${aboveLevel}; held: ${held}; advisory locks after: ${heldAfter})`);

  // A re-apply is a no-op: the part left as it is, the read and the settle answering as before.
  const again = await apply154();
  assert(again === "applied" && JSON.stringify(await sql`SELECT id::text AS id, status FROM settled_parts ORDER BY id`) === JSON.stringify(left) && (await partKind(N)) === "absent" && (await settle(decided, oNow, nNow)).error === "DECIDED",
    `applied again is a no-op: the part left as it is, the read and the settle answering as before (${again})`);

  await sql.close();
}

console.log("\n[20cr] Migration 155: onto a populated brain at the file before it — refused without each function it needs and 153's setting, by name, nothing changed; then applied: the bare pr: subjects as they were, a link changing nothing with no repository set; an operator's setting then maps a key its GitHub link names to the link's repository, the rest to the setting's; a re-apply a no-op (SMD-3887)");
{
  const the155 = MIGRATIONS.find((f) => /^\d{3}_subject_key_links\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the155.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the155 });
  const sql = new SQL({ url: URL_, max: 1 });
  try {
    const K = "subject:upgrade-155@p1";
    const thought = async (content: string, mins: number) =>
      String((await sql`INSERT INTO thoughts (content, content_fingerprint, created_at) VALUES (${content}, content_fingerprint_of(${content}), '2027-09-01T00:00:00Z'::timestamptz + make_interval(mins => ${mins}::int)) RETURNING id`)[0].id);
    const subjects = async (id: string, keys: string[]) =>
      // An array literal: Bun's client sends a JS array as no Postgres array here (these keys hold no comma or quote).
      sql`SELECT record_thought_subjects(${id}::uuid, ${`{${keys.join(",")}}`}::text[], 'model', ${K}, NULL::uuid, (SELECT content_fingerprint_of(content) FROM thoughts WHERE id = ${id}::uuid), '{"deterministic": false}'::jsonb)`;
    const a = await thought("upgrade 155: PR 12 https://github.com/siggymd/client/pull/12", 1), b = await thought("upgrade 155: PR 12 here", 2);
    await subjects(a, ["pr:12"]);
    await subjects(b, ["pr:12"]);
    const keyOf = async (id: string) => String((await sql`SELECT string_agg(payload->>'key', ',' ORDER BY 1) AS k FROM thought_facets WHERE thought_id = ${id}::uuid AND kind = 'subject' AND valid_until IS NULL`)[0].k);
    const linked = async () => (await sql`SELECT to_regprocedure('ob1_subject_linked_key(text, text)') IS NOT NULL AS m`)[0].m as boolean;
    const before = `${await keyOf(a)};${await keyOf(b)}`;

    // Without any one thing it needs, the file is refused by name and changes nothing.
    const apply155 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the155 }).then(() => "applied", (e: Error) => e.message);
    const needs: [string, string, string][] = [
      ["content_fingerprint_of", "text", "016 (content_fingerprint_of)"],
      ["ob1_registry_kind", "uuid, text", "046 (ob1_registry_kind)"],
      ["ob1_record_derivation", "text, uuid, uuid[], text[], text, jsonb, uuid", "111 (ob1_record_derivation)"],
      ["ob1_filed_ticket", "jsonb", "113 (ob1_filed_ticket)"],
      ["ob1_work_claim_actor", "jsonb, text", "115 (ob1_work_claim_actor)"],
      ["ob1_thread_lock_keys", "text[]", "130 (ob1_thread_lock_keys)"],
      ["subject_key_valid", "text", "153 (subject_key_valid)"],
      ["ob1_subject_scoped_key", "text, text", "153 (ob1_subject_scoped_key)"],
      ["ob1_subject_unscoped_key", "text", "153 (ob1_subject_unscoped_key)"],
      ["ob1_subject_repo", "", "153 (ob1_subject_repo)"],
      ["ob1_subject_repo_refusal", "text", "153 (ob1_subject_repo_refusal)"],
      ["ob1_subject_repo_map_max", "", "153 (ob1_subject_repo_map_max)"],
    ];
    const unrefused: string[] = [];
    for (const [name, args, says] of needs) {
      await sql.unsafe(`ALTER FUNCTION ${name}(${args}) RENAME TO ${name}_away`);
      const got = await apply155();
      await sql.unsafe(`ALTER FUNCTION ${name}_away(${args}) RENAME TO ${name}`).catch((e: Error) => unrefused.push(`${name} could not be put back: ${e.message.slice(0, 60)}`));
      if (!got.startsWith(`migration ${NUM} needs ${says}; this schema lacks it`) || (await linked())) unrefused.push(`${name}: ${got.slice(0, 80)}`);
    }
    await sql.unsafe(`ALTER TABLE subject_repo_settings RENAME TO subject_repo_settings_away`);
    const noTable = await apply155();
    await sql.unsafe(`ALTER TABLE subject_repo_settings_away RENAME TO subject_repo_settings`);
    if (!noTable.startsWith(`migration ${NUM} needs 153 (subject_repo_settings`) || (await linked())) unrefused.push(`the setting: ${noTable.slice(0, 80)}`);
    await sql.unsafe(`ALTER TABLE derivations RENAME TO derivations_away`);
    const noLineage = await apply155();
    await sql.unsafe(`ALTER TABLE derivations_away RENAME TO derivations`);
    if (!noLineage.startsWith(`migration ${NUM} needs 061 (derivations`) || (await linked())) unrefused.push(`the lineage: ${noLineage.slice(0, 80)}`);
    assert(unrefused.length === 0 && !(await linked()) && `${await keyOf(a)};${await keyOf(b)}` === before,
      `without any one of the twelve functions, 061's lineage or 153's setting it needs, the file is refused by name; nothing made, the keys as they were (${unrefused.join(" | ") || `${needs.length} functions and the table tried`})`);

    // Applied: nothing stored moves, and with no repository set a link changes nothing.
    await applyMigrations(URL_, { ...OPTS, only: (f) => f === the155 });
    const c = await thought("upgrade 155: github.com/siggymd/client/pull/12 again", 3);
    await subjects(c, ["pr:12"]);
    assert((await linked()) && before === "pr:12;pr:12" && `${await keyOf(a)};${await keyOf(b)}` === before && (await keyOf(c)) === "pr:12",
      `applied: the bare keys as they were, and a link changes nothing with no repository set (${await keyOf(c)})`);

    // An operator names the repository: a key its link names goes to the link's repository, the rest to the setting's.
    await sql`SELECT set_agent_kind('upgrade-155-op', 'operator')`;
    const op = String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'upgrade-155-op'`)[0].id);
    // Through text: Bun's client sends a string cast straight to jsonb as a jsonb string, not the object.
    const set = (await sql`SELECT set_subject_repo('o/r', (${JSON.stringify({ name: "upgrade-155-op", agent_id: op })}::text)::jsonb) AS r`)[0].r as { ok: boolean; mapped: number };
    assert(set.ok === true && set.mapped === 3 && (await keyOf(a)) === "pr:siggymd/client#12" && (await keyOf(c)) === "pr:siggymd/client#12" && (await keyOf(b)) === "pr:o/r#12",
      `an operator's setting maps a key its link names to the link's repository and the rest to the setting's (${JSON.stringify(set)})`);

    // A re-apply with a setting standing is a no-op.
    await applyMigrations(URL_, { ...OPTS, only: (f) => f === the155 });
    assert((await keyOf(a)) === "pr:siggymd/client#12" && (await keyOf(b)) === "pr:o/r#12" && (await sql`SELECT ob1_subject_repo() AS r`)[0].r === "o/r",
      "a re-apply with a setting standing is a no-op: the keys and the repository as they were");
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await sql.close();
  }
}

console.log("\n[20cs] Migration 156: onto a populated brain at the file before it — refused by name without 137's ten-argument agenda or 125's ob1_priority_due, nothing made; then applied: of two Highs, the one blocking a High comes before the one blocking three Mediums, which 137's count put first, its score unchanged and its row naming the item, under a nine-argument call too; a re-apply a no-op (SMD-4594)");
{
  const the156 = MIGRATIONS.find((f) => /^\d{3}_agenda_gated_key\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the156.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the156 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string, level: number, blocks: string[] = []) => {
    const content = `upgrade 156: ${issue}`;
    const meta = { source: "linear", issue, status: "Backlog", status_type: "backlog", project: "Upgrade 156", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    if (blocks.length) await sql`SELECT record_source_links(${id}::uuid, 'linear', (${JSON.stringify(blocks.map((target) => ({ relation: "blocks", target })))}::text)::jsonb)`;
    await sql`SELECT assert_priority('ticket', ${issue}, ${level}, NULL, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  };
  // Two Highs with no date: SMD-9761 blocking three Mediums, SMD-9762 blocking one High.
  for (const k of ["SMD-97611", "SMD-97612", "SMD-97613"]) await ticket(k, 2);
  await ticket("SMD-97621", 3);
  await ticket("SMD-9761", 3, ["SMD-97611", "SMD-97612", "SMD-97613"]); await ticket("SMD-9762", 3, ["SMD-97621"]);
  type A = { items: { key: string; effective: number; rank: number; score_rank?: number; moved_by?: string[]; gates?: { key: string; level: number; hops: number } | null }[] };
  const read = async (args: 9 | 10) => ((args === 9
    ? await sql`SELECT agenda('{"project": "Upgrade 156"}'::jsonb, NULL, 100, false, false, false, NULL, '2027-03-10T15:00:00Z', false) AS a`
    : await sql`SELECT agenda('{"project": "Upgrade 156"}'::jsonb, NULL, 100, false, false, false, NULL, '2027-03-10T15:00:00Z', false, 'priority') AS a`)[0] as { a: A }).a;
  const keys = (a: A) => a.items.map((i) => `${i.key}:${i.effective}`).join(" ");
  const said = (a: A) => a.items.map((i) => `${i.rank}/${i.score_rank ?? "-"}/${i.moved_by?.join("+") ?? "-"} ${i.gates ? `${i.gates.key}:${i.gates.level}:${i.gates.hops}` : i.gates === null ? "none" : "-"}`).join(" | ");
  const body = async () => String((await sql`SELECT prosrc FROM pg_proc WHERE proname = 'agenda' AND pronargs = 10`)[0]?.prosrc ?? "");
  const made = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'ob1_gated_keys'`)[0].c);
  const before = await read(10), bodyBefore = await body();
  const apply156 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the156 }).then(() => "applied", (e: Error) => e.message);
  const refused = new RegExp(`^migration ${NUM} needs 034, 068, 071, 115, 122, 123, 125, 128 and 137 \\(.*ob1_priority_due, ob1_priority_defaults, the ten-argument agenda\\); this schema lacks one`);

  // Without 137's ten-argument agenda, then without 125's ob1_priority_due: refused by name, nothing made or replaced.
  await sql`ALTER FUNCTION agenda(jsonb, jsonb, int, boolean, boolean, boolean, jsonb, timestamptz, boolean, text) RENAME TO agenda_away`;
  const noAgenda = await apply156();
  const tens = Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'agenda' AND pronargs = 10`)[0].c);
  await sql`ALTER FUNCTION agenda_away(jsonb, jsonb, int, boolean, boolean, boolean, jsonb, timestamptz, boolean, text) RENAME TO agenda`;
  await sql`ALTER FUNCTION ob1_priority_due(priority_assertions, text, text, boolean) RENAME TO ob1_priority_due_away`;
  const noDue = await apply156();
  await sql`ALTER FUNCTION ob1_priority_due_away(priority_assertions, text, text, boolean) RENAME TO ob1_priority_due`;
  assert(refused.test(noAgenda) && refused.test(noDue) && tens === 0 && await made() === 0 && await body() === bodyBefore,
    `without 137's ten-argument agenda, or 125's ob1_priority_due, the file is refused by name, nothing made or replaced (${noAgenda.slice(0, 80)} | ${noDue.slice(0, 40)} | ${tens}, ${await made()})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the156 });
  const after = await read(10), afterNine = await read(9);
  assert(keys(before) === "SMD-9761:3.2 SMD-9762:3.1" && keys(after) === "SMD-9762:3.1 SMD-9761:3.2" && keys(afterNine) === keys(after)
      && said(before) === "1/-/- - | 2/-/- -" && said(after) === "1/2/gates SMD-97621:3:1 | 2/1/ SMD-97611:2:1" && await made() === 1
      && /\(p\.gate->>'level'\)::int DESC NULLS LAST/.test(await body()) && !/ob1_gated_keys/.test(bodyBefore),
    `applied: the High blocking a High comes before the High blocking three Mediums, which the count put first; the scores stand and each row names the item read and its score's place; a nine-argument call the same (${keys(before)} → ${keys(after)} | ${said(after)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the156 });
  assert(keys(await read(10)) === keys(after) && said(await read(10)) === said(after) && await made() === 1, "a re-apply is a no-op: the same read, one ob1_gated_keys");
  await sql.close();
}

console.log("\n[20ct] Migration 157: onto a populated brain at the file before it — refused by name without 156's ob1_gated_keys or the ten-argument agenda, nothing made; then applied: a blocked Critical, which 156's agenda only counted, is named with the startable ticket behind it, and no row, total or count of the answer moves, under a nine-argument call too; a re-apply a no-op (SMD-4594)");
{
  const the157 = MIGRATIONS.find((f) => /^\d{3}_agenda_blocked_above\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the157.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the157 });
  const sql = new SQL({ url: URL_, max: 1 });
  const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
  await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
  const ticket = async (issue: string, level: number, blocks: string[] = []) => {
    const content = `upgrade 157: ${issue}`;
    const meta = { source: "linear", issue, status: "Backlog", status_type: "backlog", project: "Upgrade 157", linear_updated_at: "2027-03-01T00:00:00Z" };
    const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
    if (blocks.length) await sql`SELECT record_source_links(${id}::uuid, 'linear', (${JSON.stringify(blocks.map((target) => ({ relation: "blocks", target })))}::text)::jsonb)`;
    await sql`SELECT assert_priority('ticket', ${issue}, ${level}, NULL, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
  };
  // A High with nothing behind it; a Medium blocking a Low, which blocks a Critical.
  await ticket("SMD-9773", 5); await ticket("SMD-9772", 1, ["SMD-9773"]);
  await ticket("SMD-9771", 2, ["SMD-9772"]); await ticket("SMD-9770", 3);
  type N = { key: string; startable: { key: string; rank: number; hops: number }[]; startable_total: number; roots: number };
  type A = { items: unknown[]; total: number; left_out: { blocked: number }; blocked_above?: { floor: number | null; total: number; items: N[] } | null };
  const read = async (args: 9 | 10) => ((args === 9
    ? await sql`SELECT agenda('{"project": "Upgrade 157"}'::jsonb, NULL, 100, false, false, false, NULL, '2027-03-10T15:00:00Z', false) AS a`
    : await sql`SELECT agenda('{"project": "Upgrade 157"}'::jsonb, NULL, 100, false, false, false, NULL, '2027-03-10T15:00:00Z', false, 'priority') AS a`)[0] as { a: A }).a;
  const rest = (a: A) => JSON.stringify({ ...a, blocked_above: undefined });
  const said = (a: A) => a.blocked_above === undefined ? "-" : a.blocked_above === null ? "null"
    : `${a.blocked_above.floor}|${a.blocked_above.total}|${a.blocked_above.items.map((n) => `${n.key}[${n.startable.map((s) => `${s.key}@${s.rank}/${s.hops}`).join(",")};${n.startable_total}/${n.roots}]`).join(" ")}`;
  const body = async () => String((await sql`SELECT prosrc FROM pg_proc WHERE proname = 'agenda' AND pronargs = 10`)[0]?.prosrc ?? "");
  const made = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'ob1_blocked_roots'`)[0].c);
  const before = await read(10), bodyBefore = await body();
  const apply157 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the157 }).then(() => "applied", (e: Error) => e.message);
  const refused = new RegExp(`^migration ${NUM} needs 123 and 156 \\(ob1_item_blockers, ob1_gated_keys, the ten-argument agenda\\); this schema lacks one`);

  // Without 156's ob1_gated_keys, then without the ten-argument agenda: refused by name, nothing made or replaced.
  await sql`ALTER FUNCTION ob1_gated_keys(text[], int, boolean) RENAME TO ob1_gated_keys_away`;
  const noKeys = await apply157();
  await sql`ALTER FUNCTION ob1_gated_keys_away(text[], int, boolean) RENAME TO ob1_gated_keys`;
  await sql`ALTER FUNCTION agenda(jsonb, jsonb, int, boolean, boolean, boolean, jsonb, timestamptz, boolean, text) RENAME TO agenda_away`;
  const noAgenda = await apply157();
  const tens = Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'agenda' AND pronargs = 10`)[0].c);
  await sql`ALTER FUNCTION agenda_away(jsonb, jsonb, int, boolean, boolean, boolean, jsonb, timestamptz, boolean, text) RENAME TO agenda`;
  assert(refused.test(noKeys) && refused.test(noAgenda) && tens === 0 && await made() === 0 && await body() === bodyBefore,
    `without 156's ob1_gated_keys, or the ten-argument agenda, the file is refused by name, nothing made or replaced (${noKeys.slice(0, 80)} | ${noAgenda.slice(0, 40)} | ${tens}, ${await made()})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the157 });
  const after = await read(10), afterNine = await read(9);
  assert(said(before) === "-" && before.left_out.blocked === 2 && said(after) === "3|1|SMD-9773[SMD-9771@2/2;1/1]" && said(afterNine) === said(after)
      && rest(after) === rest(before) && await made() === 1 && /'blocked_above'/.test(await body()) && !/blocked_above/.test(bodyBefore),
    `applied: the blocked Critical, one of two the answer only counted, is named with the startable Medium two links back and its place; the Low between them is below the floor; no row, total or count moved; a nine-argument call the same (${said(before)} → ${said(after)})`);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the157 });
  assert(said(await read(10)) === said(after) && rest(await read(10)) === rest(before) && await made() === 1, "a re-apply is a no-op: the same read, one ob1_blocked_roots");
  await sql.close();
}

console.log("\n[20cu] Migration 158: onto a populated brain at the file before it — refused by name without 115's ob1_work_claim_is_holder, nothing made; then applied: the claims standing are read from their leases (a week's as waiting on the maintainer, a day's unknown) and none is stamped or moved; the claims group's grants carried from work_claims' (a reader SELECT, a writer SELECT and INSERT, never UPDATE or DELETE); the writer's role stamps through the function and can change no stamp; a re-apply keeps the stamps and the grants (SMD-4596)");
{
  const the158 = MIGRATIONS.find((f) => /^\d{3}_claim_waiting\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the158.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the158 });
  const sql = new SQL({ url: URL_, max: 1 });
  const READER = "ob1_upgrade_158_reader", WRITER = "ob1_upgrade_158_writer", NONE = "ob1_upgrade_158_none";
  try {
    await sql`SELECT set_agent_kind('up-wait', 'agent')`;
    const H = JSON.stringify({ name: "up-wait" });
    type Waiting = { state: string | null; source: string; since: string | null };
    type Answer = { outcome: string; code: string | null; claim: { id: string } | null; waiting?: Waiting | null; token: string | null };
    const claim = async (issue: string, lease: number) => (await sql`SELECT claim_work(${issue}, NULL, NULL, ${lease}, NULL, (${H}::text)::jsonb) AS r`)[0].r as Answer;
    const rows = async () => JSON.stringify(await sql`SELECT id, expires_at, renewed_at, renewals, released_at FROM work_claims ORDER BY issue`);
    const made = async () => (await sql`SELECT to_regclass('work_claim_waits') IS NOT NULL AS m, (SELECT count(*)::int FROM pg_proc WHERE proname IN ('set_work_claim_waiting', 'ob1_work_claim_waiting', 'ob1_work_claim_lease_waits', 'ob1_work_claim_waits_guard')) AS f`)[0] as { m: boolean; f: number };
    const apply158 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the158 }).then(() => "applied", (e: Error) => e.message);

    // Two claims standing at the upgrade: a pull request's week, and a day.
    const week = await claim("SMD-7401", 604800), day = await claim("SMD-7402", 86400);
    const before = await rows();
    await sql.unsafe(`CREATE ROLE ${READER} NOLOGIN; CREATE ROLE ${WRITER} NOLOGIN; CREATE ROLE ${NONE} NOLOGIN;
                      GRANT SELECT ON work_claims TO ${READER}; GRANT SELECT, INSERT, UPDATE ON work_claims TO ${WRITER}; GRANT SELECT ON ob1_agents TO ${WRITER}`);

    // Without 115's ob1_work_claim_is_holder: refused by name, nothing made.
    await sql`ALTER FUNCTION ob1_work_claim_is_holder(work_claims, text, uuid, bytea) RENAME TO ob1_work_claim_is_holder_away`;
    const without = await apply158();
    await sql`ALTER FUNCTION ob1_work_claim_is_holder_away(work_claims, text, uuid, bytea) RENAME TO ob1_work_claim_is_holder`;
    const none = await made();
    assert(new RegExp(`^migration ${NUM} needs 115 \\(ob1_work_claim_is_holder\\); this schema lacks it`).test(without) && !none.m && none.f === 0,
      `without 115's ob1_work_claim_is_holder the file is refused by name, and neither the table nor a function is made (${without.slice(0, 80)}; ${JSON.stringify(none)})`);

    await applyMigrations(URL_, { ...OPTS, only: (f) => f === the158 });

    // The claims standing: read from their leases, none stamped, no row of work_claims moved.
    const waiting = async (id: string) => (await sql`SELECT ob1_work_claim_waiting(c, clock_timestamp()) AS w FROM work_claims c WHERE c.id = ${id}::uuid`)[0].w as Waiting;
    const stamps = async () => Number((await sql`SELECT count(*)::int AS n FROM work_claim_waits`)[0].n);
    const w1 = await waiting(week.claim!.id), w2 = await waiting(day.claim!.id), after = await made();
    assert(after.m && after.f === 4 && w1.state === "maintainer" && w1.source === "lease" && w1.since === null && w2.state === null && w2.source === "unknown" && (await stamps()) === 0 && (await rows()) === before,
      `applied: a claim standing under a week's lease reads as waiting on the maintainer, from the lease, and one under a day's as unknown; none is stamped and no claim's row moved (${JSON.stringify([w1, w2])}; ${await stamps()} stamps)`);

    // The grants carried from work_claims': a reader SELECT, a writer SELECT and INSERT, a role holding nothing nothing.
    const may = async (role: string) => ((await sql`SELECT p, has_table_privilege(${role}, 'work_claim_waits', p) AS y FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`) as unknown as { p: string; y: boolean }[]).filter((r) => r.y).map((r) => r.p).join();
    const grants = async () => `${await may(READER)} | ${await may(WRITER)} | ${await may(NONE)}`;
    assert((await grants()) === "SELECT | SELECT,INSERT | ", `the claims group's grants are carried from work_claims': a reader reads the stamps, a writer reads and adds them, and no role may change or delete one (${await grants()})`);

    // As the writer's role: a stamp lands through the function, with no migrate.ts --grant; no stamp can be changed or deleted.
    const asWriter = async <T>(fn: (tx: SQL) => Promise<T>): Promise<T | string> => {
      try { return await sql.begin(async (tx) => { await tx.unsafe(`SET LOCAL ROLE ${WRITER}`); return fn(tx as unknown as SQL); }); } catch (e) { return (e as Error).message.split("\n")[0]; }
    };
    const stamped = await asWriter(async (tx) => (await tx`SELECT set_work_claim_waiting(${day.claim!.id}::uuid, 'maintainer', ${day.token}, NULL, NULL, 'the word to merge', (${H}::text)::jsonb) AS r`)[0].r as Answer);
    const edit = await asWriter(async (tx) => { await tx`UPDATE work_claim_waits SET note = 'edited'`; return "taken"; });
    const del = await asWriter(async (tx) => { await tx`DELETE FROM work_claim_waits WHERE true`; return "taken"; });
    const w3 = await waiting(day.claim!.id);
    assert(typeof stamped !== "string" && stamped.outcome === "stamped" && w3.state === "maintainer" && w3.source === "stamp" && w3.since !== null && /permission denied/.test(String(edit)) && /permission denied/.test(String(del))
        && (await stamps()) === 1 && (await rows()) === before,
      `the writer's role stamps through the function right after the upgrade, the claim then waiting by a stamp with its time, and may neither change nor delete a stamp; the claim's lease did not move (${typeof stamped === "string" ? stamped.slice(0, 80) : stamped.outcome}; ${String(edit).slice(0, 40)}; ${String(del).slice(0, 40)})`);

    // A re-apply keeps the stamp, the reads and the grants.
    await applyMigrations(URL_, { ...OPTS, only: (f) => f === the158 });
    const w4 = await waiting(day.claim!.id);
    assert((await stamps()) === 1 && w4.since === w3.since && (await waiting(week.claim!.id)).source === "lease" && (await grants()) === "SELECT | SELECT,INSERT | ",
      `a re-apply keeps the stamp and its time, the reads and the grants (${await stamps()}; ${await grants()})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    for (const role of [READER, WRITER, NONE]) await sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`).catch(() => {});
    await sql.close();
  }
}

console.log("\n[20cv] Migration 159: onto a populated brain at the file before it — refused by name without 156's ob1_gated_keys or 158's ob1_work_claim_waiting, nothing made; then applied: the claims standing are listed, the one waiting by a stamp and the one read from its week's lease ranked by their tickets' levels, the one of unknown state after them, the one in work counted; the agenda's answer is the same text before and after, claims standing, and its functions' bodies are not touched; a re-apply is a no-op (SMD-4596)");
{
  const the159 = MIGRATIONS.find((f) => /^\d{3}_review_list\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the159.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the159 });
  const sql = new SQL({ url: URL_, max: 1 });
  try {
    const W = { name: "upgrade-op", via: "open-brain", scope: "write" };
    await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator')`;
    await sql`SELECT set_agent_kind('up-list', 'agent')`;
    const H = JSON.stringify({ name: "up-list" });
    const ticket = async (issue: string, level: number, blocks: string[] = []) => {
      const content = `upgrade 159: ${issue}`;
      const meta = { source: "linear", issue, status: "Backlog", status_type: "backlog", project: "Upgrade 159", linear_updated_at: "2027-03-01T00:00:00Z" };
      const id = String((await sql`INSERT INTO thoughts (content, metadata) VALUES (${content}, (${JSON.stringify(meta)}::text)::jsonb) RETURNING id`)[0].id);
      await sql`SELECT record_thought_source(${id}::uuid, 'linear', ${issue}, ${content}, 'text/markdown')`;
      if (blocks.length) await sql`SELECT record_source_links(${id}::uuid, 'linear', (${JSON.stringify(blocks.map((target) => ({ relation: "blocks", target })))}::text)::jsonb)`;
      await sql`SELECT assert_priority('ticket', ${issue}, ${level}, NULL, NULL, NULL, NULL, NULL, false, (${JSON.stringify(W)}::text)::jsonb)`;
    };
    type Answer = { outcome: string; claim: { id: string } | null; token: string | null };
    const claim = async (issue: string, lease: number) => (await sql`SELECT claim_work(${issue}, NULL, NULL, ${lease}, NULL, (${H}::text)::jsonb) AS r`)[0].r as Answer;
    // A Critical blocked by a Low; a Medium; two Highs, one nobody claims.
    await ticket("SMD-9783", 5); await ticket("SMD-9782", 1, ["SMD-9783"]); await ticket("SMD-9781", 2); await ticket("SMD-9780", 3); await ticket("SMD-9784", 3);
    // The claims standing at the upgrade: the Low waiting by a stamp, the High under a week's lease with no stamp, the Medium in work, and a ticket the
    // brain does not hold under a day's lease with no stamp.
    const low = await claim("SMD-9782", 604800), high = await claim("SMD-9780", 604800), medium = await claim("SMD-9781", 86400), unheld = await claim("SMD-7501", 86400);
    await sql`SELECT set_work_claim_waiting(${low.claim!.id}::uuid, 'maintainer', ${low.token}, NULL, NULL, 'the word to merge', (${H}::text)::jsonb)`;
    await sql`SELECT set_work_claim_waiting(${medium.claim!.id}::uuid, 'work', ${medium.token}, NULL, NULL, NULL, (${H}::text)::jsonb)`;

    // The agenda, three ways, as text: the default, the default under its tenth argument, and everything listed in due order. One clock for every read.
    const NOW = new Date(Date.now() + 60_000).toISOString();
    const agendas = async () => {
      const a = String((await sql`SELECT agenda(NULL, NULL, 20, false, false, false, NULL, ${NOW}::timestamptz, false)::text AS a`)[0].a);
      const b = String((await sql`SELECT agenda(NULL, NULL, 20, false, false, false, NULL, ${NOW}::timestamptz, false, 'priority')::text AS a`)[0].a);
      const c = String((await sql`SELECT agenda('{"project": "Upgrade 159"}'::jsonb, NULL, 100, true, true, true, NULL, ${NOW}::timestamptz, true, 'due')::text AS a`)[0].a);
      return { a, b, c };
    };
    const bodies = async () => JSON.stringify(await sql`SELECT proname, pronargs, md5(prosrc) AS m FROM pg_proc WHERE proname IN ('agenda', 'effective_priority', 'ob1_gated_keys', 'ob1_blocked_roots', 'ob1_work_claim_waiting', 'set_work_claim_waiting') ORDER BY 1, 2`);
    const made = async () => Number((await sql`SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'review_list'`)[0].c);
    const before = await agendas(), bodiesBefore = await bodies();
    const parsed = JSON.parse(before.a) as { items: { key: string }[]; claims_live: number; left_out: { claimed: number; blocked: number } };
    assert(parsed.claims_live === 4 && parsed.left_out.claimed === 3 && parsed.left_out.blocked === 1 && parsed.items.map((i) => i.key).join() === "SMD-9784" && before.c.includes("up-list"),
      `before the file, the agenda reads the claims standing: four live, three tickets left out as claimed, one blocked, one listed (${parsed.claims_live}; ${JSON.stringify(parsed.left_out)}; ${parsed.items.map((i) => i.key).join()})`);

    // Without 156's ob1_gated_keys, then without 158's reader: refused by name, nothing made.
    const apply159 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the159 }).then(() => "applied", (e: Error) => e.message);
    await sql`ALTER FUNCTION ob1_gated_keys(text[], int, boolean) RENAME TO ob1_gated_keys_away`;
    const noKeys = await apply159();
    await sql`ALTER FUNCTION ob1_gated_keys_away(text[], int, boolean) RENAME TO ob1_gated_keys`;
    await sql`ALTER FUNCTION ob1_work_claim_waiting(work_claims, timestamptz) RENAME TO ob1_work_claim_waiting_away`;
    const noReader = await apply159();
    await sql`ALTER FUNCTION ob1_work_claim_waiting_away(work_claims, timestamptz) RENAME TO ob1_work_claim_waiting`;
    assert(new RegExp(`^migration ${NUM} needs 156 \\(ob1_gated_keys\\); this schema lacks it`).test(noKeys) && new RegExp(`^migration ${NUM} needs 158 \\(ob1_work_claim_waiting\\); this schema lacks it`).test(noReader) && (await made()) === 0,
      `without 156's ob1_gated_keys, or 158's ob1_work_claim_waiting, the file is refused by name and no function is made (${noKeys.slice(0, 70)} | ${noReader.slice(0, 70)} | ${await made()})`);

    await applyMigrations(URL_, { ...OPTS, only: (f) => f === the159 });

    // The claims standing, listed: the High read from its lease above the Low waiting by a stamp, which names the Critical it gates; then the unknown one.
    type Item = { rank: number | null; issue: string; level: number; waiting: { state: string | null; source: string }; gates: { key: string; level: number; from: string } | null };
    type List = { items: Item[]; total: number; ranked: number; unknown: number; left_out: { in_work: number; parked: number } };
    const listText = async () => String((await sql`SELECT review_list(p_now => ${NOW}::timestamptz)::text AS r`)[0].r);
    const text = await listText(), l = JSON.parse(text) as List;
    const said = l.items.map((i) => `${i.rank ?? "-"}:${i.issue} ${i.waiting.source} ${i.level}`).join(", ");
    assert((await made()) === 1 && said === "1:SMD-9780 lease 3, 2:SMD-9782 stamp 1, -:SMD-7501 unknown 2" && l.total === 3 && l.ranked === 2 && l.unknown === 1 && l.left_out.in_work === 1 && l.left_out.parked === 0
        && l.items[1].gates?.key === "SMD-9783" && l.items[1].gates.level === 5 && l.items[1].gates.from === "gated" && l.items[0].issue === "SMD-9780" && high.claim !== null && unheld.claim !== null,
      `applied: the claims standing are listed, the High read from its week's lease above the Low waiting by a stamp, which names the Critical it gates; the one of unknown state after them; the one in work counted (${said}; in work ${l.left_out.in_work})`);

    // The ticket's fourth Verify point: the agenda's answer is the same text, whole, before and after, with the claims standing.
    const after = await agendas();
    assert(after.a === before.a && after.b === before.b && after.c === before.c && (await bodies()) === bodiesBefore,
      `the agenda's answer is the same text before the file and after it, read three ways with the claims standing, and no function it reads is touched (${before.a.length}, ${before.b.length} and ${before.c.length} characters)`);

    // A re-apply is a no-op: the same list, one function, the agenda the same still.
    await applyMigrations(URL_, { ...OPTS, only: (f) => f === the159 });
    const again = await agendas();
    assert((await listText()) === text && (await made()) === 1 && again.a === before.a && again.c === before.c && (await bodies()) === bodiesBefore, `a re-apply is a no-op: the same list, one review_list, the agenda the same text still`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await sql.close();
  }
}

console.log("\n[20cw] Migration 160: onto a populated brain at the file before it — refused by name without 115's ob1_work_claim_actor, neither the table nor order_listen_streams_end made; then applied: an operator orders a name's listen streams ended, a row; an agent key refused NOT_OPERATOR and a second order on the name TOO_SOON, nothing more written; a role that read and inserted ob1_agent_keys before reads and inserts the orders, one that only read them only reads, and no grant is PUBLIC's; two orders made at once on one name are one order and one refusal; above READ COMMITTED it raises; a re-apply a no-op that keeps the rows (SMD-4493)");
{
  const the160 = MIGRATIONS.find((f) => /^\d{3}_listen_stream_orders\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the160 });
  const sql = new SQL({ url: URL_, max: 1 });
  await sql`SELECT set_agent_kind('up-op', 'operator')`;
  await sql`SELECT set_agent_kind('up-h', 'agent')`;
  const opid = String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'up-op'`)[0].id);
  const hid = String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = 'up-h'`)[0].id);
  const OP = JSON.stringify({ name: "up-op", agent_id: opid });
  const H = JSON.stringify({ name: "up-h", agent_id: hid });
  // Two roles that hold the server group's mark before 160, SELECT on ob1_agent_keys, one of them INSERT there too: to see each one's grants carried.
  await sql.unsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_server160') THEN CREATE ROLE ob1_upgrade_server160 NOLOGIN; END IF; END $$`);
  await sql.unsafe(`GRANT SELECT, INSERT ON ob1_agent_keys TO ob1_upgrade_server160`);
  await sql.unsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ob1_upgrade_reader160') THEN CREATE ROLE ob1_upgrade_reader160 NOLOGIN; END IF; END $$`);
  await sql.unsafe(`GRANT SELECT ON ob1_agent_keys TO ob1_upgrade_reader160`);
  const count = async () => Number((await sql`SELECT count(*)::int AS n FROM listen_stream_orders`)[0].n);

  // Without 115's ob1_work_claim_actor (the body calls it): refused by name, neither the table nor the function made.
  await sql`ALTER FUNCTION ob1_work_claim_actor(jsonb, text) RENAME TO ob1_work_claim_actor_away`;
  const without = await applyMigrations(URL_, { ...OPTS, only: (f) => f === the160 }).then(() => "applied", (e: Error) => e.message);
  await sql`ALTER FUNCTION ob1_work_claim_actor_away(jsonb, text) RENAME TO ob1_work_claim_actor`;
  const made = async () => (await sql`SELECT to_regprocedure('order_listen_streams_end(text,text,jsonb)') IS NOT NULL AS f, to_regclass('listen_stream_orders') IS NOT NULL AS t`)[0] as { f: boolean; t: boolean };
  const before = await made();
  assert(/^migration 160 needs 115 \(ob1_work_claim_actor\); this schema lacks it/.test(without) && !before.f && !before.t,
    `without 115's ob1_work_claim_actor the file is refused by name; neither listen_stream_orders nor order_listen_streams_end made (${without.slice(0, 80)})`);

  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the160 });

  type Out = { ok: boolean; error?: string; kind?: string | null; order?: { id: string; name: string } };
  const order = async (name: string, reason: string, actor: string) => (await sql`SELECT order_listen_streams_end(${name}, ${reason}, (${actor}::text)::jsonb) AS r`)[0].r as Out;
  const first = await order("up-laptop", "its client is gone", OP);
  const byAgent = await order("up-laptop", "nope", H);
  const tooSoon = await order("up-laptop", "again", OP);
  const carried = (await sql`SELECT has_table_privilege('ob1_upgrade_server160', 'listen_stream_orders', 'SELECT') AS r, has_table_privilege('ob1_upgrade_server160', 'listen_stream_orders', 'INSERT') AS w,
                                    has_table_privilege('ob1_upgrade_server160', 'listen_stream_orders', 'UPDATE') AS u,
                                    has_table_privilege('ob1_upgrade_reader160', 'listen_stream_orders', 'SELECT') AS rr, has_table_privilege('ob1_upgrade_reader160', 'listen_stream_orders', 'INSERT') AS rw,
                                    EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'listen_stream_orders'::regclass AND a.grantee = 0) AS pub`)[0] as { r: boolean; w: boolean; u: boolean; rr: boolean; rw: boolean; pub: boolean };
  assert(first.ok === true && first.order?.name === "up-laptop" && byAgent.ok === false && byAgent.error === "NOT_OPERATOR" && byAgent.kind === "agent" && tooSoon.error === "TOO_SOON" && (await count()) === 1
         && carried.r && carried.w && !carried.u && carried.rr && !carried.rw && !carried.pub,
    `applied: an operator's order is a row; an agent key refused NOT_OPERATOR and a second on the name TOO_SOON, one row; a role that read and inserted ob1_agent_keys reads and inserts the orders and no more, one that only read them only reads, and PUBLIC is granted nothing (${first.ok}, ${byAgent.error}:${byAgent.kind}, ${tooSoon.error}, ${await count()} row(s); ${JSON.stringify(carried)})`);

  // Two orders made at once on one name, each on a connection of its own, five names over: one order and one refusal
  // each time (160's advisory lock, taken before the latest order is read). And above READ COMMITTED the function
  // raises, since its read after the lock must see the order that held it.
  const second = new SQL({ url: URL_, max: 1 });
  const pairs: string[] = [];
  for (const n of [1, 2, 3, 4, 5]) {
    const [x, y] = await Promise.all([sql, second].map((conn) => conn`SELECT order_listen_streams_end(${`up-both-${n}`}, ${"at once"}, (${OP}::text)::jsonb) AS r`.then((rows: { r: Out }[]) => rows[0].r)));
    pairs.push([x, y].map((a) => (a.ok ? "made" : String(a.error))).sort().join("+"));
  }
  const bothRows = Number((await sql`SELECT count(*)::int AS n FROM listen_stream_orders WHERE name LIKE 'up-both-%'`)[0].n);
  await second.close();
  const isolated = await sql.begin("isolation level repeatable read", async (tx) => tx`SELECT order_listen_streams_end(${"up-isolated"}, ${"r"}, (${OP}::text)::jsonb) AS r`).then(() => "taken", (e: Error) => e.message.split("\n")[0]);
  assert(pairs.every((p) => p === "TOO_SOON+made") && bothRows === 5 && /order_listen_streams_end must run under READ COMMITTED/.test(isolated),
    `two orders made at once on one name are one order and one TOO_SOON, five names over, a row each; above READ COMMITTED the function raises (${pairs.join(", ")}; ${bothRows} rows; ${isolated.slice(0, 70)})`);

  // A re-apply is a no-op: the rows kept, the least time still held, another name's order taken.
  await applyMigrations(URL_, { ...OPTS, only: (f) => f === the160 });
  const after = await order("up-laptop", "after re-apply", OP);
  const other = await order("up-phone", "after re-apply", OP);
  assert(after.error === "TOO_SOON" && other.ok === true && (await count()) === 7,
    `a re-apply is a no-op: the rows kept and the first's least time still held, another name's order taken (${after.error}, ${other.ok}, ${await count()} rows)`);

  await sql.unsafe(`REVOKE ALL ON listen_stream_orders, ob1_agent_keys FROM ob1_upgrade_server160, ob1_upgrade_reader160`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_server160`);
  await sql.unsafe(`DROP ROLE ob1_upgrade_reader160`);
  await sql.close();
}

console.log("\n[20cx] Migration 161: onto a populated brain at the file before it — there the same stamp with its piece in another case is written again, and a park by an agent key answers NOT_OPERATOR with no kind; refused by name without 158's ob1_work_claim_lease_waits or its work_claim_waits, the writer left as it was; then applied: the stamps standing kept as they are, the two that differ in case included; the same stamp in another case unchanged; a park by an agent key by its id answers kind agent, by an operator's name alone kind NULL, and an operator parks; a re-apply a no-op (SMD-4716)");
{
  const the161 = MIGRATIONS.find((f) => /^\d{3}_claim_waiting_kind\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the161.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the161 });
  const sql = new SQL({ url: URL_, max: 1 });
  try {
    await sql`SELECT set_agent_kind('up-kind-op', 'operator')`;
    await sql`SELECT set_agent_kind('up-kind-h', 'agent')`;
    const idOf = async (label: string) => String((await sql`SELECT canonical_agent_id AS id FROM ob1_agents WHERE label = ${label}`)[0].id);
    const H = JSON.stringify({ name: "up-kind-h", agent_id: await idOf("up-kind-h") });
    const OP = JSON.stringify({ name: "up-kind-op", agent_id: await idOf("up-kind-op") }), OP_BY_NAME = JSON.stringify({ name: "up-kind-op" });
    type Answer = { outcome: string; code: string | null; message: string | null; claim: { id: string } | null; token: string | null; kind?: string | null };
    const claim = async (issue: string, piece: string) => (await sql`SELECT claim_work(${issue}, ${piece}, NULL, 604800, NULL, (${H}::text)::jsonb) AS r`)[0].r as Answer;
    const stamp = async (id: string, state: string, actor: string, token: string | null, piece: string | null = null) =>
      (await sql`SELECT set_work_claim_waiting(${id}::uuid, ${state}, ${token}, NULL, ${piece}, NULL, (${actor}::text)::jsonb) AS r`)[0].r as Answer;
    const stamps = async () => JSON.stringify(await sql`SELECT id, claim_id, state, behind_issue, behind_piece, note, stamped_at, stamped_by FROM work_claim_waits ORDER BY id`);
    const piecesOf = async (id: string) => ((await sql`SELECT behind_piece AS p FROM work_claim_waits WHERE claim_id = ${id}::uuid AND state = 'maintainer' ORDER BY id`) as unknown as { p: string | null }[]).map((r) => r.p).join("|");
    const body = async () => String((await sql`SELECT md5(prosrc) AS m FROM pg_proc WHERE proname = 'set_work_claim_waiting'`)[0].m);
    const apply161 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the161 }).then(() => "applied", (e: Error) => e.message);

    // At the file before: the same stamp in another case is a second row, and NOT_OPERATOR carries no kind.
    const c = await claim("SMD-7601", "PR 2");
    const b1 = await stamp(c.claim!.id, "maintainer", H, c.token, "pr 1"), b2 = await stamp(c.claim!.id, "maintainer", H, c.token, "PR 1");
    const bPark = await stamp(c.claim!.id, "parked", H, null);
    const before = await stamps(), body158 = await body();
    assert(b1.outcome === "stamped" && b2.outcome === "stamped" && (await piecesOf(c.claim!.id)) === "pr 1|PR 1" && bPark.code === "NOT_OPERATOR" && !("kind" in bPark),
      `at the file before, the same stamp with its piece as "pr 1" and then "PR 1" is written twice, and a park by an agent key answers NOT_OPERATOR with no kind field (${b1.outcome}, ${b2.outcome}; ${Object.keys(bPark).sort().join()})`);

    // Without 158's lease helper (the carried body calls it), and without its table: refused by name, the writer as it was.
    await sql`ALTER FUNCTION ob1_work_claim_lease_waits(work_claims, timestamptz, timestamptz) RENAME TO ob1_work_claim_lease_waits_away`;
    const noHelper = await apply161();
    await sql`ALTER FUNCTION ob1_work_claim_lease_waits_away(work_claims, timestamptz, timestamptz) RENAME TO ob1_work_claim_lease_waits`;
    await sql`ALTER TABLE work_claim_waits RENAME TO work_claim_waits_away`;
    const noTable = await apply161();
    await sql`ALTER TABLE work_claim_waits_away RENAME TO work_claim_waits`;
    assert(new RegExp(`^migration ${NUM} needs 158 \\(ob1_work_claim_lease_waits\\); this schema lacks it`).test(noHelper) && new RegExp(`^migration ${NUM} needs 158 \\(work_claim_waits\\); this schema lacks it`).test(noTable)
        && (await body()) === body158 && (await stamps()) === before,
      `without 158's ob1_work_claim_lease_waits, or its work_claim_waits, the file is refused by name, and the writer and the stamps are as they were (${noHelper.slice(0, 70)} | ${noTable.slice(0, 70)})`);

    const applied = await apply161();
    const body161 = await body();
    assert(applied === "applied" && body161 !== body158 && (await stamps()) === before,
      `applied: the writer is replaced and every stamp standing is kept as it is, the two that differ only in case included (${applied.slice(0, 80)}; ${(await piecesOf(c.claim!.id))})`);

    // The two behaviours.
    const a1 = await stamp(c.claim!.id, "maintainer", H, c.token, "pr 1"), a2 = await stamp(c.claim!.id, "maintainer", H, c.token, "Pr 1");
    const byAgent = await stamp(c.claim!.id, "parked", H, null), byName = await stamp(c.claim!.id, "parked", OP_BY_NAME, null);
    const midway = await stamps();
    const park = await stamp(c.claim!.id, "parked", OP, null), lift = await stamp(c.claim!.id, "lifted", OP, null);
    assert(a1.outcome === "unchanged" && a2.outcome === "unchanged" && midway === before,
      `after it the same stamp in another case is unchanged, whichever case, and nothing is written (${a1.outcome}, ${a2.outcome})`);
    assert(byAgent.code === "NOT_OPERATOR" && byAgent.kind === "agent" && byAgent.message === bPark.message && byName.code === "NOT_OPERATOR" && "kind" in byName && byName.kind === null
        && park.outcome === "stamped" && lift.outcome === "stamped" && !("kind" in park),
      `a park by an agent key by its agent id answers NOT_OPERATOR with kind agent, its message as before the file; by an operator's name alone, kind NULL; the operator's key by its id parks and lifts (${byAgent.kind}, ${JSON.stringify(byName.kind)}; ${park.outcome}, ${lift.outcome})`);

    // A re-apply is a no-op.
    const kept = await stamps();
    const again = await apply161();
    const r1 = await stamp(c.claim!.id, "maintainer", H, c.token, "PR 1"), r2 = await stamp(c.claim!.id, "parked", H, null);
    assert(again === "applied" && (await body()) === body161 && (await stamps()) === kept && r1.outcome === "unchanged" && r2.kind === "agent",
      `a re-apply is a no-op: the same body, every stamp kept, and the writer answers as before (${again.slice(0, 60)}; ${r1.outcome}; ${r2.kind})`);
  } catch (e) {
    assert(false, `the section ran to its end (it threw: ${(e as Error).message.slice(0, 200)})`);
  } finally {
    await sql.close();
  }
}

console.log("\n[20cy] Migration 163: onto a populated brain at the file before it — refused by name without 151's settled_parts, 046's ob1_registry_kind, or the two columns its sides and its whole read (025's supersedes, 029's review_note), no listing, helper or index made; then applied: the parts standing are kept as they are and the listing gives them, the pending one by default with both quotes in their thoughts' texts and whether each text goes on, the decided one under its status; ob1_quote_place classes letters beyond ASCII on this database; the index is there and valid; a role that reads the parts, the thoughts and the proposals lists, one without the proposals is refused by that table, the parts alone included, and one with the worker group's tables alone by thoughts; applied again a no-op; a text that has not moved since a part was judged is not judged again, whatever this database's classes say of the pass's run (SMD-4446)");
{
  const the163 = MIGRATIONS.find((f) => /^\d{3}_parts_listing\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the163.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the163 });
  const sql = new SQL({ url: URL_, max: 1 });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
  const fp = async (id: string) => String((await sql`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const KEY = "consolidate:stub+writer@p4d6";
  const part = async (o: string, n: string, statement: string, shown: string) =>
    String(((await sql`SELECT record_settled_part(${o}::uuid, ${n}::uuid, 'older', ${statement}, ${shown}, 'updates', 'made up for the upgrade', ${KEY}, ${await fp(o)}, ${await fp(n)}, '{"deterministic": false, "model": "stub"}'::jsonb) AS r`)[0].r as { id: string }).id);
  const SIG = "list_settled_parts(text, int, text, timestamptz, uuid, int)";
  const made = async () => { const [r] = await sql`SELECT to_regprocedure(${SIG}) IS NOT NULL AS f, to_regprocedure('ob1_quote_place(text, text)') IS NOT NULL AS h, to_regprocedure('ob1_part_quote_place(text, text, boolean)') IS NOT NULL AS p, to_regclass('settled_parts_listing_idx') IS NOT NULL AS i`; return `${r.f}/${r.h}/${r.p}/${r.i}`; };
  const parts = async () => JSON.stringify(await sql`SELECT id::text AS id, status, statement, shown_by, older_fingerprint, newer_fingerprint, judged_at::text AS judged_at FROM settled_parts ORDER BY id`);
  const apply163 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the163 }).then(() => "applied", (e: Error) => e.message);

  // A brain at the file before it: a pair with two parts, one of them accepted.
  const O = await thought("upgrade 163: the count stands at 40; the review is open");
  const N = await thought("upgrade 163: the count is 52 now; the review closed");
  const undecided = await part(O, N, "the count stands at 40", "the count is 52 now");
  const decided = await part(O, N, "the review is open", "the review closed");
  await sql`SELECT review_settled_part(${decided}::uuid, 'accept')`;
  const before = await parts();

  // Without 151's settled_parts the file is refused by name, the table and the six of its columns the guard names;
  // without 046's ob1_registry_kind, by that name alone. Neither makes the listing or its index.
  await sql`ALTER TABLE settled_parts RENAME TO settled_parts_away`;
  const without = await apply163();
  await sql`ALTER TABLE settled_parts_away RENAME TO settled_parts`;
  await sql`ALTER FUNCTION ob1_registry_kind(uuid, text) RENAME TO ob1_registry_kind_away`;
  const withoutKind = await apply163();
  await sql`ALTER FUNCTION ob1_registry_kind_away(uuid, text) RENAME TO ob1_registry_kind`;
  // The two columns the listing reads for a side's newest superseder and for a whole the pass settled (review pass 1).
  await sql`ALTER TABLE thoughts RENAME COLUMN supersedes TO supersedes_away`;
  await sql`ALTER TABLE supersession_proposals RENAME COLUMN review_note TO review_note_away`;
  const withoutColumns = await apply163();
  const madeWithout = await made();
  await sql`ALTER TABLE supersession_proposals RENAME COLUMN review_note_away TO review_note`;
  await sql`ALTER TABLE thoughts RENAME COLUMN supersedes_away TO supersedes`;
  const NEEDS = `migration ${NUM} needs 016, 025, 029, 046 and 151; this schema lacks `;
  assert(without === `${NEEDS}settled_parts, settled_parts.holder, settled_parts.word_group, settled_parts.older_fingerprint, settled_parts.newer_fingerprint, settled_parts.judged_at, settled_parts.reviewed_by_kind`
         && withoutKind === `${NEEDS}ob1_registry_kind(uuid, text)` && withoutColumns === `${NEEDS}supersession_proposals.review_note, thoughts.supersedes` && madeWithout === "false/false/false/false",
    `without 151's settled_parts the file is refused by name, the table and its six columns; without 046's ob1_registry_kind, by that one; without 029's review_note and 025's supersedes, by those two; none makes the listing, either helper or the index (${without}; ${withoutKind}; ${withoutColumns}; ${madeWithout})`);

  const applied = await apply163();
  type Listed = { id: string; status: string; statement_in_text: boolean; statement_before: string | null; statement_after: string | null; statement_more_before: boolean | null; statement_more_after: boolean | null;
    shown_by_in_text: boolean; shown_by_before: string | null; older_edited: boolean; newer_edited: boolean; older_trust: string | null; older_superseded_by: string | null; whole_by_pass: boolean | null; reviewed_by: string | null; remaining: string | number };
  const list = async (status: string | null) => (await sql`SELECT id::text AS id, status, statement_in_text, statement_before, statement_after, statement_more_before, statement_more_after, shown_by_in_text, shown_by_before,
                                                                    older_edited, newer_edited, older_trust, older_superseded_by::text AS older_superseded_by, whole_by_pass, reviewed_by, remaining
                                                             FROM list_settled_parts(${status}::text, 20, NULL::text, NULL::timestamptz, NULL::uuid, 12)`) as Listed[];
  const dflt = (await sql`SELECT id::text AS id FROM list_settled_parts()`) as { id: string }[];
  const pending = await list("pending"), accepted = await list("accepted"), every = await list(null);
  const index = (await sql`SELECT i.indisvalid AS valid, i.indisready AS ready, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indexrelid = to_regclass('settled_parts_listing_idx')`)[0] as { valid: boolean; ready: boolean; def: string } | undefined;
  assert(applied === "applied" && (await made()) === "true/true/true/true" && (await parts()) === before
         && dflt.length === 1 && dflt[0].id === undecided && pending.length === 1 && pending[0].id === undecided && Number(pending[0].remaining) === 1
         && pending[0].statement_in_text && pending[0].statement_before === "pgrade 163: " && pending[0].statement_after === "; the review" && pending[0].shown_by_in_text && pending[0].shown_by_before === "pgrade 163: "
         && pending[0].statement_more_before === true && pending[0].statement_more_after === true
         && !pending[0].older_edited && !pending[0].newer_edited && pending[0].older_trust === null && pending[0].older_superseded_by === null && pending[0].whole_by_pass === null
         && accepted.length === 1 && accepted[0].id === decided && accepted[0].status === "accepted" && accepted[0].reviewed_by === null && every.length === 2,
    `applied, the parts standing are as they were, and the listing gives them: the pending one by default, each quote in its thought's text with its context and the word that the text goes on, neither text moved, no trust recorded, nothing superseding the side and no proposal on the pair; the accepted one under its status, its decision naming nobody; both for NULL (${applied}; ${dflt.length}/${pending.length}/${accepted.length}/${every.length}; ${JSON.stringify([pending[0]?.statement_before, pending[0]?.statement_after])})`);
  // Where a text says a quote as whole words, on this database's locale: a letter beyond ASCII is a letter, so a
  // quote inside a longer word of such letters is not found, and one a digit follows is looked for further on.
  const [placed] = (await sql`SELECT ob1_quote_place(${"déjà vu"}, ${"jà"}) AS inside, ob1_quote_place(${"il a déjà vu"}, ${"déjà"}) AS whole,
                                     ob1_quote_place(${"число 52 и число 5"}, ${"число 5"}) AS later, ob1_quote_place(${"the count is 52"}, ${"the count is 5"}) AS digit,
                                     (SELECT datctype FROM pg_database WHERE datname = current_database()) AS ctype`) as { inside: number; whole: number; later: number; digit: number; ctype: string }[];
  assert(placed.inside === 0 && placed.whole === 6 && placed.later === 12 && placed.digit === 0,
    `ob1_quote_place classes letters beyond ASCII as letters on this database (${placed.ctype}): a quote inside a longer word is not found, a whole word is, at its place, and a quote a digit follows is found further on or not at all (${placed.inside}/${placed.whole}/${placed.later}/${placed.digit})`);
  assert(index !== undefined && index.valid === true && index.ready === true && /ON public\.settled_parts USING btree \(status, judged_at, id\)$/.test(index.def),
    `the listing's index is there, valid and ready, on (status, judged_at, id) (${index?.def})`);

  // Who reads: a role holding SELECT on the parts, the thoughts and the proposals lists; one without the proposals
  // is refused by that table (the listing joins the whole-thought proposal on a part's pair), whatever the page holds;
  // and one holding the parts and the proposals without the thoughts, which is what db/config.mjs's worker group
  // grants of the three, and its server group, is refused by thoughts (review pass 1: the file's header and the
  // README said the worker group held every table the listing reads).
  const READER = "ob1_upgrade_163_reader", NARROW = "ob1_upgrade_163_narrow", WORKER = "ob1_upgrade_163_worker", ALONE = "ob1_upgrade_163_alone";
  const { grantRows } = await import("./config.mjs");
  const holds = (group: "worker" | "server" | "capture") => ["settled_parts", "supersession_proposals", "thoughts"]
    .filter((t) => (grantRows([group]) as { name: string; privileges: string[] }[]).some((r) => r.name === t && r.privileges.includes("SELECT"))).join(",");
  // (Review pass 3: the file's header said a role granted the parts alone, by hand, was refused by thoughts. It is
  // refused by the proposals, as the role without them is.)
  await sql.unsafe(`CREATE ROLE ${READER} NOLOGIN; CREATE ROLE ${NARROW} NOLOGIN; CREATE ROLE ${WORKER} NOLOGIN; CREATE ROLE ${ALONE} NOLOGIN;
                    GRANT SELECT ON settled_parts, thoughts, supersession_proposals TO ${READER}; GRANT SELECT ON settled_parts, thoughts TO ${NARROW};
                    GRANT SELECT ON settled_parts, supersession_proposals TO ${WORKER}; GRANT SELECT ON settled_parts TO ${ALONE}`);
  const as = async (role: string, selection = "") => {
    try {
      return await sql.begin(async (tx: SQL) => { await tx.unsafe(`SET LOCAL ROLE ${role}`); return `listed ${((await tx.unsafe(`SELECT id FROM list_settled_parts(${selection})`)) as unknown[]).length}`; });
    } catch (e) { return `${String((e as { errno?: unknown }).errno ?? "?")}: ${(e as Error).message}`; }
  };
  const asReader = await as(READER), asNarrow = await as(NARROW), asWorker = await as(WORKER), asAlone = await as(ALONE);
  // Review pass 7. The reader holds no SELECT on ob1_agents, and lists the accepted part too, whose decision named
  // nobody: the registry is asked only for a row that names an agent. The pending part alone was listed under a
  // role here, so the registry asked for every decided row, one that names no agent among them, passed this leg.
  const asReaderAccepted = await as(READER, "'accepted'");
  for (const role of [READER, NARROW, WORKER, ALONE]) await sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  assert(asReader === "listed 1" && asReaderAccepted === "listed 1" && asNarrow === "42501: permission denied for table supersession_proposals" && asWorker === "42501: permission denied for table thoughts"
         && asAlone === "42501: permission denied for table supersession_proposals"
         && holds("worker") === "settled_parts,supersession_proposals" && holds("server") === "settled_parts,supersession_proposals" && holds("capture") === "thoughts",
    `a role that reads the parts, the thoughts and the proposals lists the pending part, and the accepted one, whose decision named no agent, though it may not read ob1_agents; one without the proposals is refused by that table, as is one granted the parts alone, and one with the parts and the proposals alone, which is all of the three that the worker group or the server group grants, by thoughts, the capture group's (${asReader}; accepted: ${asReaderAccepted}; ${asNarrow}; ${asAlone}; ${asWorker}; worker: ${holds("worker")}; server: ${holds("server")}; capture: ${holds("capture")})`);

  // A re-apply is a no-op: the parts, the index and the listing as they were.
  const again = await apply163();
  assert(again === "applied" && (await parts()) === before && (await made()) === "true/true/true/true" && JSON.stringify(await list(null)) === JSON.stringify(every),
    `applied again is a no-op: the parts, the index and the listing as they were (${again})`);

  // Review pass 3. A text that has not moved since a part was judged is not judged again. The helper asks this
  // database's classes what stands beside a quote, and the pass asks its own: under en_US.utf8 a vowel sign and a
  // circled letter are letters here and not to the pass, and the helper finds none of these three runs in the text
  // the pass took them from (what it says is in the message, and no part of the row: the classes are the locale's).
  // Each run is placed in its unmoved text where it stands, and a moved text gets the helper's answer. A part whose
  // statement is such a run is listed in its text with its context, and asked again once the text is edited.
  const { evidenceIn, ownWords } = await import("../server-portable/consolidate.ts");
  const SEAMS: [string, string][] = [["upgrade 163: ระบบนี้ดีมากแล้ว ใช้งานได้", "มากแล้ว"], ["upgrade 163: यह काम पूरा हो गया है", "काम पूर"], [`upgrade 163: see note ${String.fromCodePoint(0x24b6)}the count is 5`, "the count is 5"]];
  const seamed: string[] = [], helperSaid: number[] = [];
  for (const [t, typed] of SEAMS) {
    const run = evidenceIn(typed, t) ? ownWords(typed, t) : null;
    const [r] = (await sql`SELECT ob1_quote_place(${t}::text, ${run}::text) AS helper, ob1_part_quote_place(${t}::text, ${run}::text, false) AS unmoved, ob1_part_quote_place(${t}::text, ${run}::text, true) AS moved`) as { helper: number; unmoved: number; moved: number }[];
    helperSaid.push(r.helper);
    if (run !== typed || r.unmoved !== [...t.slice(0, t.indexOf(typed))].length + 1 || r.moved !== r.helper) seamed.push(`${JSON.stringify(typed)}: the pass records ${JSON.stringify(run)}, placed at ${r.unmoved} unmoved and ${r.moved} moved, the helper ${r.helper}`);
  }
  const TO = await thought(SEAMS[0][0]), TN = await thought("upgrade 163: the system was switched off in May");
  const seamPart = await part(TO, TN, SEAMS[0][1], "switched off in May"), seamAt = SEAMS[0][0].indexOf(SEAMS[0][1]);
  const seamListed = (await list("pending")).find((r) => r.id === seamPart);
  await sql`UPDATE thoughts SET content = content || ' (checked)' WHERE id = ${TO}::uuid`;
  const seamMoved = (await list("pending")).find((r) => r.id === seamPart);
  const ctype = String((await sql`SELECT datctype FROM pg_database WHERE datname = current_database()`)[0].datctype);
  assert(seamed.length === 0 && seamListed?.older_edited === false && seamListed.statement_in_text === true && seamListed.statement_before === SEAMS[0][0].slice(seamAt - 12, seamAt)
         && seamListed.statement_after === SEAMS[0][0].slice(seamAt + SEAMS[0][1].length) && seamMoved?.older_edited === true && seamMoved.statement_in_text === (helperSaid[0] > 0),
    `a text that has not moved since a part was judged is not judged again on this database (${ctype}): the ${SEAMS.length} runs the pass records beside a vowel sign or a circled letter are each placed in their own unmoved text, where the helper alone says ${helperSaid.join(", ")}; a part whose statement is such a run is listed in its text with its context, and is asked again, by the helper, once the text is edited (${seamed.join("; ") || `${seamListed?.statement_in_text} → ${seamMoved?.statement_in_text}`})`);

  await sql.close();
}

console.log("\n[20cz] Migration 164: onto a populated brain at the file before it — refused by name without 151's settled_parts, no read and no index made; then applied: the parts standing are kept as they are and the read gives the accepted one that stands on its thought, in its text's order with the other thought of its pair, and not the pending one; the index is there, valid, on the holder for accepted rows; a role that reads the parts and the thoughts reads them, and one without the parts is refused by that table; a re-apply is a no-op (SMD-4446 PR 3c)");
{
  const the164 = MIGRATIONS.find((f) => /^\d{3}_parts_on_thoughts\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the164.slice(0, 3);
  // Review pass 3: the refusal names the listing's file too, and that number was text here. Read from the tree, a
  // renumber that renames the files and misses the migration's message fails the row below.
  const NEEDS = `migration ${NUM} needs 016, 151 and ${MIGRATIONS.find((f) => /^\d{3}_parts_listing\.sql$/.test(f))!.slice(0, 3)}`;
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the164 });
  const sql = new SQL({ url: URL_, max: 1 });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
  const fp = async (id: string) => String((await sql`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const KEY = "consolidate:stub+writer@p4d6";
  const part = async (o: string, n: string, statement: string, shown: string) =>
    String(((await sql`SELECT record_settled_part(${o}::uuid, ${n}::uuid, 'older', ${statement}, ${shown}, 'updates', 'made up for the upgrade', ${KEY}, ${await fp(o)}, ${await fp(n)}, '{"deterministic": false, "model": "stub"}'::jsonb) AS r`)[0].r as { id: string }).id);
  const SIG = "settled_parts_on(uuid[], int)";
  const made = async () => { const [r] = await sql`SELECT to_regprocedure(${SIG}) IS NOT NULL AS f, to_regclass('settled_parts_accepted_holder_idx') IS NOT NULL AS i`; return `${r.f}/${r.i}`; };
  const parts = async () => JSON.stringify(await sql`SELECT id::text AS id, status, statement, shown_by, older_fingerprint, newer_fingerprint, judged_at::text AS judged_at, reviewed_at::text AS reviewed_at FROM settled_parts ORDER BY id`);
  const apply164 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the164 }).then(() => "applied", (e: Error) => e.message);

  // A brain at the file before it: a pair with three parts, two of them accepted and one pending.
  const O = await thought("upgrade 164: the count stands at 40; the review is open; the rota is Ana's");
  const N = await thought("upgrade 164: the count is 52 now; the review closed; the rota went to Cy");
  const second = await part(O, N, "the review is open", "the review closed");
  const first = await part(O, N, "the count stands at 40", "the count is 52 now");
  const undecided = await part(O, N, "the rota is Ana's", "the rota went to Cy");
  await sql`SELECT review_settled_part(${second}::uuid, 'accept')`;
  await sql`SELECT review_settled_part(${first}::uuid, 'accept')`;
  const before = await parts();

  // Without 151's settled_parts the file is refused by name: the table, and the seven of its columns the guard
  // names (half of those the read takes; none can be missing apart from its table on a schema the migrations make,
  // review pass 1). Nothing is made: no function and no index.
  await sql`ALTER TABLE settled_parts RENAME TO settled_parts_away`;
  const without = await apply164();
  const madeWithout = await made();
  await sql`ALTER TABLE settled_parts_away RENAME TO settled_parts`;
  // Without 163's ob1_quote_place, which the read asks where a text says a quote (review pass 1), by that name alone.
  await sql`ALTER FUNCTION ob1_quote_place(text, text) RENAME TO ob1_quote_place_away`;
  const withoutPlace = await apply164();
  const madeWithoutPlace = await made();
  await sql`ALTER FUNCTION ob1_quote_place_away(text, text) RENAME TO ob1_quote_place`;
  // …and without 163's ob1_part_quote_place, which places a part's quote since review pass 3, by that name.
  await sql`ALTER FUNCTION ob1_part_quote_place(text, text, boolean) RENAME TO ob1_part_quote_place_away`;
  const withoutPartPlace = await apply164();
  const madeWithoutPartPlace = await made();
  await sql`ALTER FUNCTION ob1_part_quote_place_away(text, text, boolean) RENAME TO ob1_part_quote_place`;
  assert(without === `${NEEDS}; this schema lacks settled_parts, settled_parts.holder, settled_parts.holder_id, settled_parts.word_group, settled_parts.older_fingerprint, settled_parts.newer_fingerprint, settled_parts.judged_at, settled_parts.reviewed_at`
         && madeWithout === "false/false" && withoutPlace === `${NEEDS}; this schema lacks ob1_quote_place(text, text)` && madeWithoutPlace === "false/false"
         && withoutPartPlace === `${NEEDS}; this schema lacks ob1_part_quote_place(text, text, boolean)` && madeWithoutPartPlace === "false/false",
    `without 151's settled_parts the file is refused by name, the table and its seven columns, and without either of 163's two helpers by that one's name; none makes the read or its index (${without}; ${withoutPlace}; ${withoutPartPlace}; ${madeWithout}, ${madeWithoutPlace}, ${madeWithoutPartPlace})`);
  // Review pass 7. …and without 016's content_fingerprint_of, by which the read says a text has moved, and without
  // thoughts.metadata, where it reads the other thought's trust: the guard's first name and its last. No leg took
  // either away, though [7]'s comment cites this section for 016, and a guard that asked for neither passed the four
  // sections that hold the cut (the review's two mutants). Both are taken at once, so the refusal names the two in
  // the guard's order.
  // A rename moves no row, and what the catalog ties to either (an index, a view, a default) follows it by id;
  // nothing that names one in a body is called meanwhile.
  await sql`ALTER FUNCTION content_fingerprint_of(text) RENAME TO content_fingerprint_of_away`;
  await sql`ALTER TABLE thoughts RENAME COLUMN metadata TO metadata_away`;
  const withoutRule = await apply164();
  const madeWithoutRule = await made();
  await sql`ALTER TABLE thoughts RENAME COLUMN metadata_away TO metadata`;
  await sql`ALTER FUNCTION content_fingerprint_of_away(text) RENAME TO content_fingerprint_of`;
  assert(withoutRule === `${NEEDS}; this schema lacks content_fingerprint_of(text), thoughts.metadata` && madeWithoutRule === "false/false" && (await parts()) === before,
    `without 016's content_fingerprint_of and without thoughts.metadata the file is refused naming both, the function first; the read and its index are not made, and the parts are as they were (${withoutRule}; ${madeWithoutRule})`);

  const applied = await apply164();
  type On = { holder_id: string; id: string; statement: string; other_is: string; other_id: string; other_head: string; holder_edited: boolean; shown_by_in_text: boolean; place: number; total: number };
  const on = async (ids: string[]) => (await sql`SELECT holder_id::text AS holder_id, id::text AS id, statement, other_is, other_id::text AS other_id, other_head, holder_edited, shown_by_in_text, place, total
                                                    FROM settled_parts_on(${sql.array(ids, "UUID")}::uuid[], 10)`) as On[];
  const mine = await on([O, N]);
  const index = (await sql`SELECT i.indisvalid AS valid, i.indisready AS ready, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indexrelid = to_regclass('settled_parts_accepted_holder_idx')`)[0] as { valid: boolean; ready: boolean; def: string } | undefined;
  assert(applied === "applied" && (await made()) === "true/true" && (await parts()) === before
         && mine.length === 2 && mine[0].id === first && mine[1].id === second && mine.every((r) => r.holder_id === O && r.other_is === "newer" && r.other_id === N && Number(r.total) === 2 && !r.holder_edited && r.shown_by_in_text)
         && Number(mine[0].place) === "upgrade 164: ".length + 1 && mine[0].other_head === "upgrade 164: the count is 52 now; the review closed; the rota went to Cy" && !mine.some((r) => r.id === undecided),
    `applied, the parts standing are as they were, and the read gives the two accepted ones on their thought, in the order its text says them and not the order they were accepted in, each with the other thought of its pair; the pending one is on no read (${applied}; ${mine.length} of ${mine[0]?.total}; ${mine.map((r) => r.place).join(", ")})`);
  assert(index !== undefined && index.valid === true && index.ready === true && /ON public\.settled_parts USING btree \(holder_id\) WHERE \(status = 'accepted'::text\)$/.test(index.def),
    `the read's index is there, valid and ready, on the holder for accepted rows (${index?.def})`);

  // Who reads: a role holding SELECT on the parts and the thoughts reads them; one without the parts is refused by
  // that table, and one without the thoughts by that one.
  const READER = "ob1_upgrade_164_reader", NO_PARTS = "ob1_upgrade_164_no_parts", NO_THOUGHTS = "ob1_upgrade_164_no_thoughts";
  await sql.unsafe(`CREATE ROLE ${READER} NOLOGIN; CREATE ROLE ${NO_PARTS} NOLOGIN; CREATE ROLE ${NO_THOUGHTS} NOLOGIN;
                    GRANT SELECT ON settled_parts, thoughts TO ${READER}; GRANT SELECT ON thoughts TO ${NO_PARTS}; GRANT SELECT ON settled_parts TO ${NO_THOUGHTS}`);
  const as = async (role: string) => {
    try {
      return await sql.begin(async (tx: SQL) => { await tx.unsafe(`SET LOCAL ROLE ${role}`); return `read ${((await tx.unsafe(`SELECT id FROM settled_parts_on(ARRAY['${O}']::uuid[])`)) as unknown[]).length}`; });
    } catch (e) { return `${String((e as { errno?: unknown }).errno ?? "?")}: ${(e as Error).message}`; }
  };
  const asReader = await as(READER), asNoParts = await as(NO_PARTS), asNoThoughts = await as(NO_THOUGHTS);
  for (const role of [READER, NO_PARTS, NO_THOUGHTS]) await sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  assert(asReader === "read 2" && asNoParts === "42501: permission denied for table settled_parts" && asNoThoughts === "42501: permission denied for table thoughts",
    `a role that reads the parts and the thoughts reads the two; one without the parts is refused by that table, and one without the thoughts by that one (${asReader}; ${asNoParts}; ${asNoThoughts})`);

  // A re-apply is a no-op: the parts, the index and the read as they were.
  const again = await apply164();
  assert(again === "applied" && (await parts()) === before && (await made()) === "true/true" && JSON.stringify(await on([O, N])) === JSON.stringify(mine),
    `applied again is a no-op: the parts, the index and the read as they were (${again})`);

  // Review pass 3. A text the part was judged at is not judged again. On this database a vowel sign is a letter,
  // which it is not to the pass: the helper does not find the run the pass records after one in the text it came
  // from (what it says is in the message, and no part of the row: the classes are the locale's). Accepted, the
  // part stands on its unmoved thought all the same, and is asked again, by the helper, once the text is edited.
  const { evidenceIn, ownWords } = await import("../server-portable/consolidate.ts");
  const THAI = "upgrade 164: ระบบนี้ดีมากแล้ว ใช้งานได้", TYPED = "มากแล้ว";
  const run = evidenceIn(TYPED, THAI) ? ownWords(TYPED, THAI) : null;
  const TO = await thought(THAI), TN = await thought("upgrade 164: the system was switched off in May");
  const seamPart = await part(TO, TN, run ?? TYPED, "switched off in May");
  await sql`SELECT review_settled_part(${seamPart}::uuid, 'accept')`;
  const helper = Number((await sql`SELECT ob1_quote_place(lower(${THAI}::text), lower(${run ?? TYPED}::text)) AS at`)[0].at);
  const seamOn = (await on([TO])).find((r) => r.id === seamPart);
  await sql`UPDATE thoughts SET content = content || ' (checked)' WHERE id = ${TO}::uuid`;
  const seamAfter = (await on([TO])).find((r) => r.id === seamPart);
  const ctype164 = String((await sql`SELECT datctype FROM pg_database WHERE datname = current_database()`)[0].datctype);
  assert(run === TYPED && seamOn !== undefined && seamOn.holder_edited === false && Number(seamOn.place) === [...THAI.slice(0, THAI.indexOf(TYPED))].length + 1
         && (seamAfter !== undefined) === (helper > 0) && (seamAfter === undefined || seamAfter.holder_edited === true),
    `a text the part was judged at is not judged again on this database (${ctype164}): an accepted part whose statement the pass took after a vowel sign stands on its unmoved thought, where the helper alone says ${helper}; once the text is edited the helper is asked, and the part ${seamAfter === undefined ? "is on no read" : "still stands"} (place ${seamOn?.place})`);

  const partsAfterSeam = await parts();
  // Review pass 4. A read goes to its holders by their keys, whatever the planner expects of the parts' table.
  // Asked as IN (SELECT …), the one plan the function keeps was a hash semi-join over every thought of a brain this
  // small: 600 thoughts of 1,100 characters, written in no order of their ids, five accepted parts on every other
  // one, both tables analysed (the fourth code review's fixture; it measured PostgreSQL 17, and this leg runs 16).
  // Counted as Postgres counts it: the sequential scans this transaction started on `thoughts`, none for one holder
  // and none for a page of ten. Here and not in test-schema: PGlite plans with enable_seqscan off. Rolled back.
  let planRead = "the seeded transaction did not run";
  try {
    await sql.begin(async (tx: SQL) => {
      await tx.unsafe(`INSERT INTO thoughts (id, content, content_fingerprint)
        SELECT t.id, t.c, content_fingerprint_of(t.c)
          FROM (SELECT g, ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid AS id,
                       rpad('upgrade 164, plan ' || g || ': ' || (SELECT string_agg('claim ' || g || '-' || j || ' stands for now. ', '' ORDER BY j) FROM generate_series(1, 20) j),
                            1100, 'some filler words stand here and there ') AS c
                  FROM generate_series(1, 600) g) t
         ORDER BY md5(t.g::text)`);
      await tx.unsafe(`INSERT INTO settled_parts (older_id, newer_id, holder, statement, shown_by, word, reason, older_fingerprint, newer_fingerprint, judge_key, judged_at, status, reviewed_at)
        SELECT o.id, w.id, 'older', 'claim ' || g || '-' || j || ' stands for now', 'claim ' || (g + 1) || '-1 stands for now', 'updates', 'made up for the plan',
               o.content_fingerprint, w.content_fingerprint, '${KEY}', timestamptz '2026-10-01 00:00:00+00' + make_interval(secs => g * 100 + j), 'accepted', timestamptz '2026-10-02 00:00:00+00'
          FROM generate_series(1, 599, 2) g
          JOIN thoughts o ON o.id = ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid
          JOIN thoughts w ON w.id = ('00000000-0000-4000-8000-' || lpad((g + 1)::text, 12, '0'))::uuid
         CROSS JOIN generate_series(1, 5) j
         ORDER BY md5(g::text || ':' || j::text)`);
      await tx.unsafe(`ANALYZE thoughts`);
      await tx.unsafe(`ANALYZE settled_parts`);
      const scansSoFar = async () => Number(((await tx.unsafe(`SELECT seq_scan FROM pg_stat_xact_user_tables WHERE relname = 'thoughts'`)) as { seq_scan: string | number }[])[0]?.seq_scan ?? -1);
      const holderOf = (g: number) => `'00000000-0000-4000-8000-${String(g).padStart(12, "0")}'`;
      const start = await scansSoFar();
      const one = ((await tx.unsafe(`SELECT id FROM settled_parts_on(ARRAY[${holderOf(3)}]::uuid[], 20)`)) as unknown[]).length;
      const afterOne = await scansSoFar();
      const page = ((await tx.unsafe(`SELECT id FROM settled_parts_on(ARRAY[${[1, 3, 5, 7, 9, 11, 13, 15, 17, 19].map(holderOf).join(", ")}]::uuid[], 3)`)) as unknown[]).length;
      const afterPage = await scansSoFar();
      const heap = Number(((await tx.unsafe(`SELECT relpages FROM pg_class WHERE relname = 'thoughts'`)) as { relpages: number }[])[0].relpages);
      planRead = `${one} rows and ${afterOne - start} scans for one holder; ${page} rows and ${afterPage - afterOne} scans for a page of ten; a heap of ${heap} pages`;
      throw new Error("rolled back on purpose");
    });
  } catch (e) {
    if ((e as Error).message !== "rolled back on purpose") planRead = `it threw: ${(e as Error).message.slice(0, 160)}`;
  }
  assert(/^5 rows and 0 scans for one holder; 30 rows and 0 scans for a page of ten; a heap of \d{2,} pages$/.test(planRead) && (await parts()) === partsAfterSeam,
    `a read goes to its holders by their keys: on a brain of 600 thoughts with five accepted parts on every other one, the read starts no sequential scan of thoughts for one holder or for a page of ten, and the seeding is rolled back (${planRead})`);

  await sql.close();
}

console.log("\n[20dd] Migration 172: onto a populated brain at the file before it — refused by name without 142's priority_findings or 138's ob1_priority_closed_json, nothing made; then applied: the scan finds the override an agent's statement under its source's, written at the file before, left, and a second scan none new; the agent's same statement again names it; while a transaction holds the scan's lock, an agent's set_priority lands at once and opens nothing, and once it ends the same call opens it; a scan started while a writer's step stands uncommitted waits for it, then keeps its pending finding, mooting nothing it did not read; a write while a decision holds the pending finding does not wait, leaving it to the decision, nor does a scan, and a decision landing while a scan waits to refresh its finding stands; a re-apply a no-op (SMD-5390)");
{
  const the172 = MIGRATIONS.find((f) => /^\d{3}_priority_override_findings\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the172.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the172 });
  const sql = new SQL({ url: URL_, max: 1 });
  const sqlA = new SQL({ url: URL_, max: 1 });
  const sqlC = new SQL({ url: URL_, max: 1 });
  try {
    await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator'), ('upgrade-bot', 'agent')`;
    await sql`SELECT declare_priority_source('upgrade-src')`;
    const idOf = async (label: string) => String((await sql`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = ${label}`)[0].id);
    const BOT = JSON.stringify({ name: "upgrade-bot", agent_id: await idOf("upgrade-bot"), scope: "write" });
    const SRC = JSON.stringify({ name: "upgrade-src", agent_id: await idOf("upgrade-src"), scope: "write" });
    type Over = { id: string; status: string; step: string } | null;
    type Ans = { outcome: string; override_finding?: Over };
    const note = async (content: string) => String((await sql`INSERT INTO thoughts (content) VALUES (${content}) RETURNING id`)[0].id);
    const say = async (db: SQL, key: string, level: number, actor: string) =>
      (await db`SELECT assert_priority('thought', ${key}, ${level}::int, NULL, NULL, NULL, NULL, NULL, false, (${actor}::text)::jsonb) AS r`)[0].r as Ans;
    const overrides = async (key: string) => (await sql`SELECT id::text AS id, status FROM priority_findings WHERE kind = 'override' AND item_key = ${key} ORDER BY found_at`) as { id: string; status: string }[];
    // Before 172: the source states 3 on a note, an agent 2.
    const before = await note("upgrade 172: a note an agent put below its source");
    await say(sql, before, 3, SRC);
    const old = await say(sql, before, 2, BOT);
    const apply172 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the172 }).then(() => "applied", (e: Error) => e.message);
    const made = async () => String((await sql`SELECT to_regprocedure('ob1_priority_override_step(text, text, timestamptz)') IS NOT NULL AS m`)[0].m);

    // Without 142's table, or 138's helper the carried writers call: refused by name, nothing made.
    await sql`ALTER TABLE priority_findings RENAME TO priority_findings_away`;
    const noTable = await apply172();
    const madeNoTable = await made();
    await sql`ALTER TABLE priority_findings_away RENAME TO priority_findings`;
    await sql`ALTER FUNCTION ob1_priority_closed_json(uuid[]) RENAME TO ob1_priority_closed_json_away`;
    const noHelper = await apply172();
    const madeNoHelper = await made();
    await sql`ALTER FUNCTION ob1_priority_closed_json_away(uuid[]) RENAME TO ob1_priority_closed_json`;
    assert(old.outcome === "asserted" && !("override_finding" in old)
        && noTable.startsWith(`migration ${NUM} needs 116 and 142 (priority_assertions, priority_findings); this schema lacks one`) && madeNoTable === "false"
        && noHelper.startsWith(`migration ${NUM} needs 138 (ob1_priority_closed_json); this schema lacks it`) && madeNoHelper === "false",
      `without 142's priority_findings, or 138's ob1_priority_closed_json, the file is refused by name, nothing made (${noTable.slice(0, 90)} | ${noHelper.slice(0, 90)})`);

    const applied = await apply172();
    const first = (await sql`SELECT ob1_priority_review() AS r`)[0].r as { found: number; refreshed: number; moot: number };
    const second = (await sql`SELECT ob1_priority_review() AS r`)[0].r as { found: number; refreshed: number; moot: number };
    const found = await overrides(before);
    const restated = await say(sql, before, 2, BOT);
    assert(applied === "applied" && first.found === 1 && second.found === 0 && second.refreshed === 1 && found.length === 1 && found[0].status === "pending"
        && restated.outcome === "unchanged" && restated.override_finding?.id === found[0].id && restated.override_finding.step === "unchanged",
      `applied: the scan finds the override the statements written before left, a second scan none new, and the agent's same statement again names it (${JSON.stringify(first)} ${JSON.stringify(restated.override_finding)})`);

    // A transaction holding the scan's lock (as a running scan does): the agent's write does not wait for it, and opens
    // nothing; once it ends, the same call opens the finding.
    await sql`SET statement_timeout = '5s'`;
    const heldT = await note("upgrade 172: a note stated on while the scan runs");
    await say(sql, heldT, 3, SRC);
    let during = "" as Ans | string;
    let duringMs = -1;
    await sqlA.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended('ob1:priority-review', 0))`;
      const t0 = Date.now();
      try { during = await say(sql, heldT, 1, BOT); } catch (e) { during = `raised: ${(e as Error).message}`; }
      duringMs = Date.now() - t0;
    });
    const duringRows = await overrides(heldT);
    const after = await say(sql, heldT, 1, BOT);
    assert(typeof during === "object" && during.outcome === "asserted" && during.override_finding === null && duringMs < 4000 && duringRows.length === 0
        && after.outcome === "unchanged" && after.override_finding?.step === "found",
      `while the scan's lock is held the agent's set_priority lands at once (${duringMs} ms), opening nothing; once released the same call opens the finding (${typeof during === "string" ? during : JSON.stringify(during.override_finding)} → ${JSON.stringify(after.override_finding)})`);

    // A writer's step uncommitted, a scan started meanwhile: the scan waits for the writer's commit, then reads its
    // pending finding and keeps it (refreshed, not moot).
    const raceT = await note("upgrade 172: a note stated on as a scan starts");
    await say(sql, raceT, 3, SRC);
    const pidA = Number((await sqlA`SELECT pg_backend_pid() AS p`)[0].p);
    let scan: Promise<{ moot: number; found: number }> | null = null;
    let raced: Ans | null = null;
    let waited = false;
    await sql.begin(async (tx) => {
      raced = (await tx`SELECT assert_priority('thought', ${raceT}, 2, NULL, NULL, NULL, NULL, NULL, false, (${BOT}::text)::jsonb) AS r`)[0].r as Ans;
      scan = sqlA`SELECT ob1_priority_review() AS r`.then((r) => r[0].r as { moot: number; found: number });
      for (let i = 0; i < 100 && !waited; i++) {
        waited = Number((await sqlC`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND pid = ${pidA}`)[0].n) === 1;
        if (!waited) await Bun.sleep(50);
      }
    });
    const scanned = await scan!;
    const raceRows = await overrides(raceT);
    const racedAns = raced as Ans | null;
    assert(waited && racedAns?.override_finding?.step === "found" && raceRows.length === 1 && raceRows[0].id === racedAns.override_finding.id && raceRows[0].status === "pending" && scanned.found === 0,
      `a scan started while a writer's step stands uncommitted waits on the lock, then finds that pending finding and keeps it: nothing moot it did not read (waited ${waited}; ${JSON.stringify(scanned)}; ${raceRows.map((r) => r.status).join(", ")})`);

    // A decision in flight holding the pending finding (review_priority_finding locks it FOR UPDATE, then its writer takes
    // the pool's lock): an agent's write on the item does not wait for it, and leaves the finding to the decision.
    const heldId = (await overrides(heldT)).find((r) => r.status === "pending")!.id;
    let inFlight = "" as Ans | string;
    // Review pass 1: a scan meanwhile reads the held finding unlocked, as 142's did, and touches it only had its
    // statements moved: it finishes without waiting on the decision.
    let scanHeld = "";
    await sqlA.begin(async (tx) => {
      await tx`SELECT id FROM priority_findings WHERE id = ${heldId}::uuid FOR UPDATE`;
      try { scanHeld = JSON.stringify((await sql`SELECT ob1_priority_review() AS r`)[0].r); } catch (e) { scanHeld = `raised: ${(e as Error).message}`; }
      try { inFlight = await say(sql, heldT, 2, BOT); } catch (e) { inFlight = `raised: ${(e as Error).message}`; }
    });
    const heldRow = (await sql`SELECT status, assertion_ids::text[] AS ids FROM priority_findings WHERE id = ${heldId}::uuid`)[0] as { status: string; ids: string[] };
    assert(typeof inFlight === "object" && inFlight.outcome === "asserted" && inFlight.override_finding === null && heldRow.status === "pending",
      `a pending finding a decision holds: the agent's write lands without waiting, its step leaving the finding to the decision (${typeof inFlight === "string" ? inFlight : JSON.stringify(inFlight.override_finding)}; ${heldRow.status})`);
    assert(/"ok":true/.test(scanHeld) && /"found":0/.test(scanHeld) && /"moot":0/.test(scanHeld),
      `a scan while a decision holds a pending finding whose statements have not moved finishes without waiting on it (${scanHeld.slice(0, 120)})`);

    // Review pass 1: a decision that lands while a scan waits to refresh the same finding stands. The held finding's
    // statements moved above (the agent's 2), so the scan reads it pending, unlocked, and its refresh waits on the
    // decision's row lock; once the decision commits, the refresh re-checks the status and writes nothing on it.
    const decidedBefore = JSON.stringify((await sql`SELECT assertion_ids, evidence FROM priority_findings WHERE id = ${heldId}::uuid`)[0]);
    const opId = await idOf("upgrade-op");
    const pidScan = Number((await sql`SELECT pg_backend_pid() AS p`)[0].p);
    let lateScan = null as Promise<unknown> | null;
    let scanWaited = false;
    await sqlA.begin(async (tx) => {
      await tx`UPDATE priority_findings SET status = 'rejected', decided_at = now(), decided_by = 'upgrade-op', decided_by_agent_id = ${opId}::uuid,
                 suppressed_until = now() + interval '60 days' WHERE id = ${heldId}::uuid`;
      lateScan = sql`SELECT ob1_priority_review() AS r`.then((r) => r, (e: Error) => e);
      for (let i = 0; i < 100 && !scanWaited; i++) {
        scanWaited = Number((await sqlC`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted AND pid = ${pidScan}`)[0].n) === 1;
        if (!scanWaited) await Bun.sleep(50);
      }
    });
    const lateOut: unknown = await lateScan;
    const decidedRow = (await sql`SELECT status, assertion_ids, evidence FROM priority_findings WHERE id = ${heldId}::uuid`)[0] as { status: string; assertion_ids: unknown; evidence: unknown };
    assert(scanWaited && !(lateOut instanceof Error) && decidedRow.status === "rejected"
        && JSON.stringify({ assertion_ids: decidedRow.assertion_ids, evidence: decidedRow.evidence }) === decidedBefore,
      `a decision landing while the scan waits to refresh its finding stands: the refresh re-checks the status and leaves the decided statements as they were (waited ${scanWaited}; ${decidedRow.status})`);

    // A re-apply is a no-op: the findings stand. The scan after it finds one new, and only one: the held note's, whose
    // agent's level (2) is not the one the decision above was on (1), which raises it again.
    const findingsNow = async () => JSON.stringify(await sql`SELECT id, kind, status, assertion_ids, evidence FROM priority_findings ORDER BY id`);
    const snap = await findingsNow();
    const again = await apply172();
    const kept = (await findingsNow()) === snap;
    const rescan = (await sql`SELECT ob1_priority_review() AS r`)[0].r as { found: number; moot: number };
    const raisedAgain = (await overrides(heldT)).filter((r) => r.status === "pending").length;
    assert(again === "applied" && kept && rescan.found === 1 && raisedAgain === 1 && rescan.moot === 0,
      `a re-apply is a no-op: the findings as they were; the scan after it raises only the held note's again, its agent's level moved since the decision, and moots nothing (${JSON.stringify(rescan)})`);
  } catch (e) {
    assert(false, `[20dd] ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    await sql.close();
    await sqlA.close();
    await sqlC.close();
  }
}

console.log("\n[20da] Migration 165: onto a populated brain at the file before it — refused by name without 164's settled_parts_on or a table the read reads, the read left as it was; then applied: the parts standing are kept as they are, and every thought answers as it did with one key more, the accepted parts standing on it in its text's order beside a state that has not moved, superseded or unchallenged, a pending part in none and an empty list for a thought with none; a role that may not read the parts gets null and part in unread under a custom plan and a generic one, never a permission error, and one that may reads the mark; a re-apply is a no-op (SMD-4446 PR 3c-3)");
{
  const the165 = MIGRATIONS.find((f) => /^\d{3}_partly_settled\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the165.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the165 });
  const sql = new SQL({ url: URL_, max: 1 });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
  const fp = async (id: string) => String((await sql`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const KEY = "consolidate:stub+writer@p4d6";
  const part = async (o: string, n: string, statement: string, shown: string) =>
    String(((await sql`SELECT record_settled_part(${o}::uuid, ${n}::uuid, 'older', ${statement}, ${shown}, 'updates', 'made up for the upgrade', ${KEY}, ${await fp(o)}, ${await fp(n)}, '{"deterministic": false, "model": "stub"}'::jsonb) AS r`)[0].r as { id: string }).id);
  type Mark = { total: number; parts: { part: string; other: string; other_is: string; group: string; word: string; edited: boolean; shown_by_in_text: boolean }[] };
  type T = { id: string; found: boolean; validity: { state: string; found: string; settled?: Mark | null }; unread: string[] };
  const read = async (ids: string[]) => ((await sql`SELECT thought_validity(${sql.array(ids, "UUID")}::uuid[]) AS r`)[0].r as { thoughts: T[] }).thoughts;
  // The answer less the mark: what the read said before the file.
  const lessMark = (ts: T[]) => JSON.stringify(ts.map((t) => { const { settled: _mark, ...rest } = t.validity; return { ...t, validity: rest }; }));
  const marked = async () => String((await sql`SELECT obj_description('thought_validity(uuid[])'::regprocedure, 'pg_proc') AS c`)[0].c).includes(`Since migration ${NUM} (SMD-4446) validity carries settled beside its state`);
  const parts = async () => JSON.stringify(await sql`SELECT id::text AS id, status, statement, shown_by, older_fingerprint, newer_fingerprint, judged_at::text AS judged_at, reviewed_at::text AS reviewed_at FROM settled_parts ORDER BY id`);
  const apply165 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the165 }).then(() => "applied", (e: Error) => e.message);

  // A brain at the file before it: a pair with three parts, two of them accepted and one pending; a superseded
  // thought with an accepted part; and a thought no part names.
  const O = await thought("upgrade 165: the count stands at 40; the review is open; the rota is Ana's");
  const N = await thought("upgrade 165: the count is 52 now; the review closed; the rota went to Cy");
  const SO = await thought("upgrade 165: the gate opens at nine"), SN = await thought("upgrade 165: the gate opens at ten now");
  const BARE = await thought("upgrade 165: a thought no part names");
  const second = await part(O, N, "the review is open", "the review closed");
  const first = await part(O, N, "the count stands at 40", "the count is 52 now");
  const undecided = await part(O, N, "the rota is Ana's", "the rota went to Cy");
  const gate = await part(SO, SN, "the gate opens at nine", "the gate opens at ten now");
  await sql`SELECT review_settled_part(${second}::uuid, 'accept')`;
  await sql`SELECT review_settled_part(${first}::uuid, 'accept')`;
  await sql`SELECT review_settled_part(${gate}::uuid, 'accept')`;
  await sql`UPDATE thoughts SET supersedes = ${SO}::uuid WHERE id = ${SN}::uuid`;
  const ALL = [O, N, SO, SN, BARE];
  const before = await read(ALL);
  const partsBefore = await parts();

  // Without 164's read the file is refused by name, and without a table the read reads, by that one. The read
  // stays the one the brain had: no mark, and every answer as it was.
  await sql`ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_away`;
  const without = await apply165();
  await sql`ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on`;
  await sql`ALTER TABLE ob1_superseded_by RENAME TO ob1_superseded_by_away`;
  const withoutRead = await apply165();
  await sql`ALTER TABLE ob1_superseded_by_away RENAME TO ob1_superseded_by`;
  // Review pass 3: the last number is the read's file's, from the tree. It was text here, so a renumber that moved
  // this file's own number and left that one passed.
  const NEEDS = `migration ${NUM} needs 016, 029, 042, 046, 050, 061, 063, 068, 114, 134, 139, 149, 151 and ${MIGRATIONS.find((f) => /^\d{3}_parts_on_thoughts\.sql$/.test(f))!.slice(0, 3)}; this schema lacks `;
  assert(without === `${NEEDS}settled_parts_on(uuid[], int)` && withoutRead === `${NEEDS}ob1_superseded_by` && !(await marked())
         && JSON.stringify(await read(ALL)) === JSON.stringify(before) && before.every((t) => !("settled" in t.validity)),
    `without 164's settled_parts_on the file is refused by name, and without a table the read reads, by that one; the read stays the brain's own, with no mark and every answer as it was (${without}; ${withoutRead})`);

  const applied = await apply165();
  const after = await read(ALL);
  const by = (id: string) => after.find((t) => t.id === id)!;
  const said = (id: string) => `${by(id).validity.state}/${by(id).validity.settled?.total}/${(by(id).validity.settled?.parts ?? []).map((p) => (p.part === first ? "first" : p.part === second ? "second" : p.part === gate ? "gate" : "other")).join("+")}`;
  assert(applied === "applied" && (await marked()) && (await parts()) === partsBefore && lessMark(after) === JSON.stringify(before) && JSON.stringify(after) !== JSON.stringify(before),
    `applied, the parts standing are as they were, and every thought answers as it did before the file with the one key more: no state, record or other key moved (${applied}; the same less the mark: ${lessMark(after) === JSON.stringify(before)})`);
  assert(said(O) === "unchallenged/2/first+second" && said(SO) === "superseded/1/gate" && said(N) === "unchallenged/0/" && said(SN) === "unchallenged/0/" && said(BARE) === "unchallenged/0/"
         && by(O).validity.settled!.parts.every((p) => p.other === N && p.other_is === "newer" && p.group === "done_or_settled" && p.word === "updates" && !p.edited && p.shown_by_in_text)
         && !JSON.stringify(by(O).validity.settled).includes(undecided),
    `the mark is the accepted parts standing on the thought, in the order its text says them and not the order they were accepted in, each with the other thought of its pair, beside a state that stands: unchallenged with two, superseded with one; the pending part is in none, and a thought with none says so (${[O, SO, N, SN, BARE].map(said).join(" ")})`);

  // Who reads, on a real Postgres and under both plans: a role that reads everything the read reads but the parts
  // gets null for the mark and part in unread, its states as the owner's, and is never refused by the table: the
  // read is behind an IF of its own, so no plan of it is made for such a role. One that reads the parts reads the mark.
  const NO_PARTS = "ob1_upgrade_165_no_parts", READER = "ob1_upgrade_165_reader";
  const TABLES = "thoughts, ob1_superseded_by, supersession_proposals, deliverable_events, thought_facets, derivations, thought_chunks, thought_entities, ob1_entity_edges, thought_audit, thought_forgotten";
  await sql.unsafe(`CREATE ROLE ${NO_PARTS} NOLOGIN; CREATE ROLE ${READER} NOLOGIN; GRANT SELECT ON ${TABLES} TO ${NO_PARTS}; GRANT SELECT ON ${TABLES}, settled_parts TO ${READER}`);
  const as = async (role: string, plan: string) => {
    try {
      return await sql.begin(async (tx: SQL) => {
        await tx.unsafe(`SET LOCAL ROLE ${role}`);
        await tx.unsafe(`SET LOCAL plan_cache_mode = ${plan}`);
        const ts = ((await tx.unsafe(`SELECT thought_validity(ARRAY['${O}', '${SO}', '${BARE}']::uuid[]) AS r`))[0].r as { thoughts: T[] }).thoughts;
        return ts.map((t) => `${t.validity.state}|${"settled" in t.validity ? (t.validity.settled === null ? "null" : t.validity.settled!.total) : "no key"}|${t.unread.join()}`).join(" ");
      });
    } catch (e) { return `${String((e as { errno?: unknown }).errno ?? "?")}: ${(e as Error).message}`; }
  };
  const noPartsCustom = await as(NO_PARTS, "force_custom_plan"), noPartsGeneric = await as(NO_PARTS, "force_generic_plan");
  const readerCustom = await as(READER, "force_custom_plan"), readerGeneric = await as(READER, "force_generic_plan");
  for (const role of [NO_PARTS, READER]) await sql.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  const UNREAD = "unchallenged|null|part superseded|null|part unchallenged|null|part", READ = "unchallenged|2| superseded|1| unchallenged|0|";
  assert(noPartsCustom === UNREAD && noPartsGeneric === UNREAD && readerCustom === READ && readerGeneric === READ,
    `a role that may not read settled_parts gets null for the mark and part in unread, its states as the owner reads them, under a custom plan and a generic one and with no permission error; a role that may reads the mark (${noPartsCustom} ; ${noPartsGeneric} ; ${readerCustom} ; ${readerGeneric})`);

  // Review pass 3, on a real Postgres: the read is behind an IF of its own, held by counting its calls. Since review
  // pass 2's block answers a refused read, the role's row above passes with the read moved out of the IF. 164's read
  // is replaced by a copy that counts its calls and answers as the shipped one does: a role that reads the parts
  // makes one call for three thoughts, and a role that may not makes none.
  const COUNTED = "ob1_upgrade_165_counted", COUNTED_READS = "ob1_upgrade_165_counted_reads";
  await sql.unsafe(`CREATE SEQUENCE calls_165; ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_shipped;
    CREATE FUNCTION settled_parts_on(p_ids uuid[], p_per int DEFAULT 3) RETURNS TABLE (holder_id uuid, id uuid, statement text, shown_by text, word text, word_group text, other_is text, other_id uuid, other_created_at timestamptz, other_trust text, other_head text, judged_at timestamptz, accepted_at timestamptz, holder_edited boolean, shown_by_in_text boolean, place int, total int)
      LANGUAGE plpgsql STABLE AS $f$ BEGIN PERFORM nextval('calls_165'); RETURN QUERY SELECT * FROM settled_parts_on_shipped(p_ids, p_per); END $f$;
    CREATE ROLE ${COUNTED} NOLOGIN; CREATE ROLE ${COUNTED_READS} NOLOGIN; GRANT SELECT ON ${TABLES} TO ${COUNTED}; GRANT SELECT ON ${TABLES}, settled_parts TO ${COUNTED_READS};
    GRANT USAGE ON SEQUENCE calls_165 TO ${COUNTED}, ${COUNTED_READS}`);
  let countedSaid = "threw";
  try {
    const calls = async () => Number((await sql`SELECT (CASE WHEN is_called THEN last_value ELSE 0 END)::text AS n FROM calls_165`)[0].n);
    const readsSaid = await as(COUNTED_READS, "force_generic_plan"), afterReads = await calls();
    const noPartsSaid = await as(COUNTED, "force_generic_plan");
    countedSaid = `${readsSaid} in ${afterReads} call(s); ${noPartsSaid} in ${(await calls()) - afterReads}`;
  } catch (e) { countedSaid = `threw: ${(e as Error).message.slice(0, 120)}`; } finally {
    await sql.unsafe(`DROP FUNCTION settled_parts_on(uuid[], int); ALTER FUNCTION settled_parts_on_shipped(uuid[], int) RENAME TO settled_parts_on;
      DROP OWNED BY ${COUNTED}; DROP ROLE ${COUNTED}; DROP OWNED BY ${COUNTED_READS}; DROP ROLE ${COUNTED_READS}; DROP SEQUENCE calls_165`);
  }
  assert(countedSaid === `${READ} in 1 call(s); ${UNREAD} in 0`,
    `the mark's read is behind an IF of its own, on Postgres: a role that reads the parts makes one call of 164's read for three thoughts, and a role that may not makes none (${countedSaid})`);

  // Review pass 4, on a real Postgres: the states the mark's handler answers, each made as a deployment meets it. No
  // Postgres-backed suite called the read while 164's read or a helper was away or closed, so both arms of the
  // handler were held on PGlite alone, which is PostgreSQL 17 and one session. And since PR 3c-1's fourth pass that
  // read gives up on a lock after 200 ms, which the handler did not name: the whole call would have failed. Each
  // time the call answers, the mark null with `part` read, and the envelope names the state.
  type Envelope = { thoughts: T[]; settled_unread?: { state?: string; message?: string } };
  const envelope = async (run: (q: string) => Promise<unknown>, ids: string[] = [O, SO, BARE]) => {
    try {
      const r = ((await run(`SELECT thought_validity(ARRAY[${ids.map((i) => `'${i}'`).join(", ")}]::uuid[]) AS r`)) as { r: Envelope }[])[0].r;
      const marks = r.thoughts.map((t) => (!t.found ? "no thought" : "settled" in t.validity ? (t.validity.settled === null ? "null" : String(t.validity.settled!.total)) : "no key")).join();
      return `${marks} [${r.thoughts.map((t) => t.unread.join("+")).join()}] ${r.settled_unread ? `${r.settled_unread.state}: ${r.settled_unread.message}` : "no key"}`;
    } catch (e) { return `raised ${String((e as { errno?: unknown }).errno ?? "?")}: ${(e as Error).message}`; }
  };
  const own = (q: string) => sql.unsafe(q);
  const readWhole = await envelope(own);
  await sql`ALTER FUNCTION settled_parts_on(uuid[], int) RENAME TO settled_parts_on_away`;
  const readAway = await envelope(own);
  await sql`ALTER FUNCTION settled_parts_on_away(uuid[], int) RENAME TO settled_parts_on`;
  await sql`ALTER FUNCTION ob1_part_quote_place(text, text, boolean) RENAME TO ob1_part_quote_place_away`;
  const helperAway = await envelope(own);
  await sql`ALTER FUNCTION ob1_part_quote_place_away(text, text, boolean) RENAME TO ob1_part_quote_place`;
  const CLOSED = "ob1_upgrade_165_closed";
  await sql.unsafe(`CREATE ROLE ${CLOSED} NOLOGIN; GRANT SELECT ON ${TABLES}, settled_parts TO ${CLOSED}; REVOKE EXECUTE ON FUNCTION settled_parts_on(uuid[], int) FROM PUBLIC`);
  let readClosed = "threw";
  try { readClosed = String(await sql.begin(async (tx: SQL) => { await tx.unsafe(`SET LOCAL ROLE ${CLOSED}`); return envelope((q) => tx.unsafe(q)); })); }
  catch (e) { readClosed = `threw: ${(e as Error).message.slice(0, 100)}`; }
  finally { await sql.unsafe(`GRANT EXECUTE ON FUNCTION settled_parts_on(uuid[], int) TO PUBLIC; DROP OWNED BY ${CLOSED}; DROP ROLE ${CLOSED}`); }
  const NOT_RUN = "null,null,null [,,]";
  assert(readWhole === "2,1,0 [,,] no key" && readAway === `${NOT_RUN} 42883: function settled_parts_on(uuid[], integer) does not exist`
         && helperAway === `${NOT_RUN} 42883: function ob1_part_quote_place(text, text, boolean) does not exist` && readClosed === `${NOT_RUN} 42501: permission denied for function settled_parts_on`
         && (await envelope(own)) === readWhole,
    `on Postgres, where the read of the parts cannot be run, the call answers with the mark null and part read, and the envelope names the state and what Postgres said: the read away, the helper under it away, EXECUTE closed to the role that asks; a mark that is read has no such key, and put back it is read again (${readAway.slice(20, 70)} ; ${helperAway.slice(20, 76)} ; ${readClosed.slice(20, 80)})`);
  // The lock, which one session cannot make: another session holds ACCESS EXCLUSIVE on a table the call reads.
  // Review pass 5: the mark's read is made after the loop. Made first, it gave up on the lock after its 200 ms and
  // the loop then waited for the same lock with no bound, so a call that waited out the whole hold still answered
  // without its mark (the row watched such a call block and dropped its answer). Three cells:
  // - the parts' table held, a thought no part's lineage row names: answered within the read's bound, its mark not
  //   read for a lock, since the mark's read is the call's only read of that table;
  // - the parts' table held, a thought whose lineage holds a part's row: it waits at the stale parts' arm, as it
  //   did before the mark, and then answers whole;
  // - thoughts held, which every call reads first: it waits, and then answers whole.
  // Each wait is raced, so a call that hangs fails the row and cannot hang the leg; the holder's own wait is capped.
  // Review pass 6, a fourth cell: the parts' table held, and an id that is no thought. The mark's read was made for
  // it too, so it waited that read's 200 ms and its envelope named a lock's timeout beside no thought to mark,
  // where the stale parts' body answered at once. It is asked first and alone, so its time is its own.
  const NO_THOUGHT = "00000000-0000-4000-8000-000000000163";
  const underLockOn = async (table: string, quick: string[] | null, waits: string[], none: string[] | null = null) => {
    const holderPool = new SQL({ url: URL_, max: 1 });
    const held = await holderPool.reserve();
    const first = new SQL({ url: URL_, max: 1 }), second = new SQL({ url: URL_, max: 1 }), third = new SQL({ url: URL_, max: 1 });
    try {
      await first`SELECT 1`; await second`SELECT 1`; await third`SELECT 1`;
      await held`BEGIN`;
      await held`SET LOCAL lock_timeout = '15s'`;
      await held.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      const tNone = performance.now();
      const noneSaid = none ? await Promise.race([envelope((q) => third.unsafe(q), none), Bun.sleep(3000).then(() => "still waiting after 3 s")]) : "not asked";
      const noneMs = Math.round(performance.now() - tNone);
      const t0 = performance.now();
      const quickCall = quick ? envelope((q) => first.unsafe(q), quick) : null, waiting = envelope((q) => second.unsafe(q), waits);
      const quickSaid = quickCall ? await Promise.race([quickCall, Bun.sleep(3000).then(() => "still waiting after 3 s")]) : "not asked";
      const quickMs = Math.round(performance.now() - t0);
      const whileHeld = await Promise.race([waiting, Bun.sleep(600).then(() => "waiting")]);
      await held`ROLLBACK`;
      const afterHold = await Promise.race([waiting, Bun.sleep(10_000).then(() => "still waiting 10 s after the lock went")]);
      return { quickSaid, quickMs, whileHeld, afterHold, noneSaid, noneMs };
    } finally { await held`ROLLBACK`.catch(() => {}); held.release(); await holderPool.close(); await first.close(); await second.close(); await third.close(); }
  };
  let onParts = { quickSaid: "the lock was not taken", quickMs: 0, whileHeld: "not asked", afterHold: "not asked", noneSaid: "not asked", noneMs: 0 }, onThoughts = onParts;
  try { onParts = await underLockOn("settled_parts", [BARE], [O], [NO_THOUGHT]); onThoughts = await underLockOn("thoughts", null, [BARE]); }
  catch (e) { onParts = { ...onParts, afterHold: `threw: ${(e as Error).message.slice(0, 100)}` }; }
  assert(onParts.quickSaid === "null [] 55P03: canceling statement due to lock timeout" && onParts.whileHeld === "waiting" && onParts.afterHold === "2 [] no key"
         && onParts.noneSaid === "no thought [] no key"
         && onThoughts.whileHeld === "waiting" && onThoughts.afterHold === "0 [] no key" && (await envelope(own)) === readWhole,
    `on Postgres, with ACCESS EXCLUSIVE held by another session: on the parts' table, the validity call for a thought no part names answers within the read's bound, its mark not read and the envelope saying a lock's timeout, one for a thought with a part's lineage row waits for the lock, as before the mark, and then answers whole, its mark read, and one for an id that is no thought answers while the lock is held with no reason in its envelope, the mark's read not made for it; on thoughts, a call waits and then answers whole; the lock gone, the mark is read (${onParts.quickSaid}, ${onParts.quickMs} ms; ${onParts.whileHeld} then ${onParts.afterHold}; ${onParts.noneSaid}, ${onParts.noneMs} ms; ${onThoughts.whileHeld} then ${onThoughts.afterHold})`);

  // A re-apply is a no-op: the parts and every answer as they were.
  const again = await apply165();
  assert(again === "applied" && (await parts()) === partsBefore && JSON.stringify(await read(ALL)) === JSON.stringify(after) && (await marked()),
    `applied again is a no-op: the parts and every answer as they were (${again})`);

  await sql.close();
}

console.log("\n[20db] Migration 167: onto a populated brain at the file before it — refused by name without 152's renewals column, no place column added; then applied: the claims standing keep their place NULL, their count and their label, and answer it so through a renewal; their holder's fill records it, the latest place winning; claim_work and renew_work_claim keep 152's one form each; the server's listing (143's columns, the place read by each claim's id) carries it; a re-apply keeps every value (SMD-5193)");
{
  const the167 = MIGRATIONS.find((f) => /^\d{3}_claim_place\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the167 });
  const sql = new SQL({ url: URL_, max: 1 });
  try {
    await sql`SELECT set_agent_kind('up-place', 'agent')`;
    const H = JSON.stringify({ name: "up-place" });
    type Claim = { id: string; renewals: number | null; label: string | null; worktree?: string | null; branch?: string | null; session?: string | null };
    type Answer = { outcome: string; code: string | null; claim: Claim | null; token: string | null };
    const claim = async (issue: string, token: string | null = null) =>
      (await sql`SELECT claim_work(${issue}, NULL, 'up-place label', 14400, ${token}, (${H}::text)::jsonb) AS r`)[0].r as Answer;
    const renew = async (id: string, token: string) =>
      (await sql`SELECT renew_work_claim(${id}::uuid, ${token}, 14400, (${H}::text)::jsonb) AS r`)[0].r as Answer;
    const fill = async (id: string, token: string, place: Record<string, string>) =>
      (await sql`SELECT fill_work_claim_place(${id}::uuid, ${token}, (${JSON.stringify(place)}::text)::jsonb, (${H}::text)::jsonb) AS r`)[0].r as Answer;
    const columns = async () => Number((await sql`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'work_claims' AND column_name IN ('worktree', 'branch', 'session')`)[0].n);
    const forms = async () => (await sql`SELECT count(*) FILTER (WHERE proname = 'claim_work')::int AS c, count(*) FILTER (WHERE proname = 'renew_work_claim')::int AS r FROM pg_proc WHERE pronamespace = 'public'::regnamespace`)[0] as { c: number; r: number };
    const apply167 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the167 });

    // A claim made before 167, renewed once there.
    const old = await claim("SMD-7351");
    await renew(old.claim!.id, old.token!);

    // Without 152's renewals column (167 carries 152's ob1_work_claim_json, which reads it): refused by name, nothing added.
    await sql`ALTER TABLE work_claims RENAME COLUMN renewals TO renewals_away`;
    const without = await apply167().then(() => "applied", (e: Error) => e.message);
    await sql`ALTER TABLE work_claims RENAME COLUMN renewals_away TO renewals`;
    assert(/^migration 167 needs 152 \(work_claims\.renewals\); this schema lacks it/.test(without) && (await columns()) === 0,
      `without 152's renewals column the file is refused by name, and no place column is added (${without.slice(0, 80)})`);
    // Without 115's work_claims (review pass 5: the named refusal was held by no row; without it the next check's
    // regclass cast raised "relation does not exist").
    await sql`ALTER TABLE work_claims RENAME TO work_claims_away_up`;
    const noTable = await apply167().then(() => "applied", (e: Error) => e.message);
    await sql`ALTER TABLE work_claims_away_up RENAME TO work_claims`;
    assert(/^migration 167 needs 115 \(work_claims\); this schema lacks it/.test(noTable) && (await columns()) === 0,
      `without 115's work_claims the file is refused by name, and nothing is added (${noTable.slice(0, 80)})`);

    await apply167();

    // The claim from before: its place NULL, its count and label kept, answered so through a renewal; its holder fills it.
    const again = await renew(old.claim!.id, old.token!);
    const filled = await fill(old.claim!.id, old.token!, { worktree: "up-tree", branch: "smd-7351" });
    const refill = await fill(old.claim!.id, old.token!, { worktree: "moved-tree", session: "s-1" });
    const f = await forms();
    assert((await columns()) === 3 && again.outcome === "renewed" && again.claim!.worktree === null && again.claim!.branch === null && again.claim!.session === null
           && again.claim!.renewals === 2 && again.claim!.label === "up-place label"
           && filled.outcome === "filled" && filled.claim!.worktree === "up-tree" && filled.claim!.branch === "smd-7351"
           && refill.claim!.worktree === "moved-tree" && refill.claim!.branch === "smd-7351" && refill.claim!.session === "s-1" && f.c === 1 && f.r === 1,
      `a claim standing at the upgrade keeps its count and label, its place NULL through a renewal; its holder's fill records the place, the latest winning and a field left out kept; claim_work and renew_work_claim keep one form each (${JSON.stringify([again.claim?.worktree, again.claim?.renewals, filled.claim?.worktree, refill.claim?.worktree, refill.claim?.session, f])})`);

    // The server's listing (store-sql.ts's listClaims, its join as written there): list_work_claims as 143 made it.
    const fresh = await claim("SMD-7352");
    const listed = (await sql`
      SELECT l.issue, wj.j ->> 'worktree' AS worktree, wj.j ->> 'session' AS session
        FROM list_work_claims(ARRAY['SMD-7351', 'SMD-7352'], NULL, true, 10) WITH ORDINALITY AS l
        LEFT JOIN LATERAL (SELECT to_jsonb(w) AS j FROM work_claims w WHERE w.id = l.id) wj ON true
       ORDER BY l.ordinality`) as { issue: string; worktree: string | null; session: string | null }[];
    assert(JSON.stringify(listed.map((r) => [r.issue, r.worktree, r.session])) === JSON.stringify([["SMD-7351", "moved-tree", "s-1"], ["SMD-7352", null, null]]),
      `the server's listing carries each claim's place, NULL for the one never filled (${JSON.stringify(listed)})`);

    // A re-apply keeps every value.
    await apply167();
    const kept = (await sql`SELECT concat_ws('|', worktree, branch, session) AS p FROM work_claims WHERE id = ${old.claim!.id}::uuid`)[0] as { p: string };
    const later = await renew(fresh.claim!.id, fresh.token!);
    assert(kept.p === "moved-tree|smd-7351|s-1" && later.outcome === "renewed" && later.claim!.worktree === null,
      `a re-apply keeps every place, and a claim never filled still answers NULL (${kept.p}, ${later.claim?.worktree})`);
  } finally {
    await sql.close();
  }
}

console.log("\n[20dc] Migration 171: onto a populated brain at the file before it — refused by name without 166's helpers, 151's table or a column of it, nothing made; then applied: every part as it was and none holding an accept's record, the six-argument decision gone and the seven-argument one holding its grants, on Postgres; a decision with no actor refused where the file before made one; a part decided before the file, its time in microseconds, decided by the reader of that decision as the client holds it; a decision that waits behind two others, which leave the status it read, a stale read once they commit; a re-apply is a no-op (SMD-4446 PR 3b-1)");
{
  const the171 = MIGRATIONS.find((f) => /^\d{3}_part_decisions\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the171.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the171 });
  const sql = new SQL({ url: URL_, max: 1 });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
  const fp = async (id: string) => String((await sql`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
  const KEY = "consolidate:stub+writer@p4d6";
  const O = await thought("upgrade 171: the count stands at 40; the review is open; the rota is Ana's; the gate opens at nine; the door is red");
  const N = await thought("upgrade 171: the count is 52 now; the review closed; the rota went to Cy; the gate opens at ten now; the door is blue");
  const part = async (statement: string, shown: string) =>
    String(((await sql`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', ${statement}, ${shown}, 'updates', 'made up for the upgrade', ${KEY}, ${await fp(O)}, ${await fp(N)}, '{"deterministic": false, "model": "stub"}'::jsonb) AS r`)[0].r as { id: string }).id);
  const OLD = "review_settled_part(uuid, text, text, jsonb, boolean, text)", SIG = "review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz)";
  const WHO = `{"name": "upgrade-171-op"}`;
  type Decided = { ok: boolean; error?: string; status?: string; was?: string; was_at?: string | null; reviewed_at?: string | null; forced?: boolean };

  // A brain at the file before it: a part accepted with no actor, as that file's decision allowed; one accepted and
  // one rejected by a named reviewer; two left pending. A role granted the decision, and PUBLIC's EXECUTE revoked.
  const unnamed = await part("the count stands at 40", "the count is 52 now");
  const accepted = await part("the review is open", "the review closed");
  const rejected = await part("the rota is Ana's", "the rota went to Cy");
  const pending = await part("the gate opens at nine", "the gate opens at ten now");
  const raced = await part("the door is red", "the door is blue");
  const unnamedSaid = (await sql`SELECT review_settled_part(${unnamed}::uuid, 'accept') AS r`)[0].r as Decided;
  await sql`SELECT review_settled_part(${accepted}::uuid, 'accept', 'right', (${WHO}::text)::jsonb)`;
  await sql`SELECT review_settled_part(${rejected}::uuid, 'reject', 'not so', (${WHO}::text)::jsonb)`;
  await sql`SELECT review_settled_part(${raced}::uuid, 'accept', 'right', (${WHO}::text)::jsonb)`;
  // A time with microseconds, which the file before wrote (now()) and a client's Date does not hold.
  await sql`UPDATE settled_parts SET reviewed_at = date_trunc('milliseconds', reviewed_at) + interval '456 microseconds' WHERE id IN (${accepted}::uuid, ${raced}::uuid)`;
  const DECIDER = "ob1_upgrade_171_decider", OTHER = "ob1_upgrade_171_other";
  await sql.unsafe(`DROP ROLE IF EXISTS ${DECIDER}; DROP ROLE IF EXISTS ${OTHER}; CREATE ROLE ${DECIDER} NOLOGIN; CREATE ROLE ${OTHER} NOLOGIN; REVOKE ALL ON FUNCTION ${OLD} FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${OLD} TO ${DECIDER}`);
  const parts = async () => JSON.stringify(await sql`SELECT id::text AS id, status, statement, shown_by, older_fingerprint, newer_fingerprint, judged_at::text AS judged_at, reviewed_at::text AS reviewed_at, reviewed_by, review_note FROM settled_parts ORDER BY id`);
  const forms = async () => (await sql`SELECT pg_get_function_identity_arguments(oid) AS a FROM pg_proc WHERE proname = 'review_settled_part' ORDER BY 1`).map((r: { a: string }) => r.a.split(", ").length).join();
  const columns = async () => Number((await sql`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('settled_parts', 'settled_parts_away') AND column_name LIKE 'accepted\_%'`)[0].n);
  const checks = async () => Number((await sql`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'settled_parts_accept_record'`)[0].n)
    + 10 * Number((await sql`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'settled_parts_clear_accept_record'`)[0].n);  // 11: the CHECK and the trigger
  const apply171 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the171 }).then(() => "applied", (e: Error) => e.message);
  const partsBefore = await parts();
  assert(unnamedSaid.ok === true && unnamedSaid.status === "accepted" && (await forms()) === "6" && (await columns()) === 0,
    `at the file before it the decision is the six-argument one, an accept with no actor is made, and no part holds an accept's record (${JSON.stringify(unnamedSaid)}; ${await forms()} arguments; ${await columns()} columns)`);

  // Refused by name without either of 166's helpers, 151's table, or a column of it the decision reads: nothing made,
  // the decision the brain had left standing with its grants.
  const NEEDS = `migration ${NUM} needs 016, 151 and 166; this schema lacks `;
  const unrefused: string[] = [];
  const tryWithout = async (away: string, back: string, lacks: string) => {
    await sql.unsafe(away);
    const got = await apply171();
    await sql.unsafe(back).catch((e: Error) => unrefused.push(`${lacks} could not be put back: ${e.message.slice(0, 60)}`));
    if (got !== `${NEEDS}${lacks}` || (await columns()) !== 0 || (await checks()) !== 0 || (await forms()) !== "6") unrefused.push(`${lacks}: ${got.slice(0, 90)}`);
  };
  await tryWithout(`ALTER FUNCTION ob1_capture_function_acl(integer, text, text[]) RENAME TO ob1_capture_function_acl_away`, `ALTER FUNCTION ob1_capture_function_acl_away(integer, text, text[]) RENAME TO ob1_capture_function_acl`, "ob1_capture_function_acl");
  await tryWithout(`ALTER FUNCTION ob1_replay_function_acl(regprocedure, text) RENAME TO ob1_replay_function_acl_away`, `ALTER FUNCTION ob1_replay_function_acl_away(regprocedure, text) RENAME TO ob1_replay_function_acl`, "ob1_replay_function_acl");
  await tryWithout(`ALTER TABLE settled_parts RENAME TO settled_parts_away`, `ALTER TABLE settled_parts_away RENAME TO settled_parts`, "settled_parts, settled_parts.status, settled_parts.reviewed_at, settled_parts.review_note, settled_parts.older_fingerprint, settled_parts.newer_fingerprint");
  await tryWithout(`ALTER TABLE settled_parts RENAME COLUMN review_note TO review_note_away`, `ALTER TABLE settled_parts RENAME COLUMN review_note_away TO review_note`, "settled_parts.review_note");
  const can = async (role: string, sig: string) => Boolean((await sql`SELECT has_function_privilege(${role}, ${sig}, 'EXECUTE') AS y`)[0].y);
  assert(unrefused.length === 0 && (await parts()) === partsBefore && (await can(DECIDER, OLD)) && !(await can(OTHER, OLD)),
    `without either of 166's helpers, 151's table or a column the decision reads, the file is refused and names what is missing; no column and no CHECK made, the six-argument decision standing with its grants, every part as it was (${unrefused.join(" | ") || "4 tried"})`);

  const applied = await apply171();
  const record = await sql`SELECT count(*)::int AS n, count(*) FILTER (WHERE accepted_forced IS NULL AND accepted_older_fingerprint IS NULL AND accepted_newer_fingerprint IS NULL)::int AS none, count(*) FILTER (WHERE status = 'accepted')::int AS accepted FROM settled_parts`;
  const formRow = await sql`SELECT migration, arg_types FROM ob1_function_forms WHERE function_name = 'review_settled_part'`;
  assert(applied === "applied" && (await parts()) === partsBefore && (await columns()) === 3 && (await checks()) === 11 && Number(record[0].n) === 5 && Number(record[0].none) === 5 && Number(record[0].accepted) === 3,
    `applied: every part as it was, the three accepted ones among them holding no accept's record, which that accept did not make; three columns, one CHECK and the trigger that clears the record made (${applied}; ${record[0].none} of ${record[0].n} with none, ${record[0].accepted} accepted)`);
  assert((await forms()) === "7" && (await can(DECIDER, SIG)) && !(await can(OTHER, SIG)) && formRow.length === 1 && Number(formRow[0].migration) === Number(NUM),
    `the six-argument decision is gone and the seven-argument one holds its grants: the role granted before the file may run it, and a role that was not may not, PUBLIC's EXECUTE revoked as it was; the form is recorded as ${NUM}'s (${await forms()} arguments; ${await can(DECIDER, SIG)}/${await can(OTHER, SIG)}; ${formRow.map((r: { migration: number }) => r.migration).join()})`);

  // A decision with no actor is refused now, by position as a caller of the old form gave it, and the part stays pending.
  const noActor = (await sql`SELECT review_settled_part(${pending}::uuid, 'accept') AS r`)[0].r as Decided;
  const nullActor = (await sql`SELECT review_settled_part(${pending}::uuid, 'accept', 'right', NULL, false, 'pending') AS r`)[0].r as Decided;
  const pendingStill = String((await sql`SELECT status FROM settled_parts WHERE id = ${pending}::uuid`)[0].status);
  assert(noActor.ok === false && noActor.error === "ACTOR_REQUIRED" && nullActor.ok === false && nullActor.error === "ACTOR_REQUIRED" && pendingStill === "pending",
    `a decision with no actor, which the file before made, is refused ACTOR_REQUIRED, called with two arguments and with the old form's six, and the part is left pending (${noActor.error}; ${nullActor.error}; ${pendingStill})`);

  // Review pass 2: the name rule on Postgres, whose pattern engine reads white space by the database's ctype and
  // takes the class's eight-digit escapes: a name of one character the listing reads as nothing is no actor, U+1680
  // and the supplementary planes' among them, and the character after is a name (the id of no part: NOT_FOUND).
  const nameSaid = async (cp: number) => String(((await sql`SELECT review_settled_part('00000000-0000-4000-8000-0000000020dc'::uuid, 'reject', 'a note', (${JSON.stringify({ name: String.fromCodePoint(cp) })}::text)::jsonb) AS r`)[0].r as Decided).error);
  const unseenNames = [0x9, 0xa0, 0x200b, 0x600, 0x1680, 0xe000, 0xfff9, 0x110bd, 0x1d173, 0xe0061, 0xf0000, 0x10fffd], seenNames = [0x606, 0x1681, 0xf900, 0xfffc, 0x110be, 0xe0100];
  const unseenSaid: string[] = [], seenSaid: string[] = [];
  // Review pass 3: and the class's whole extent on this engine, as test-schema [155] asks it of PGlite's.
  const NAME_RUNS = "1-20 7f-a0 ad 600-605 61c 6dd 70f 890-891 8e2 1680 180e 2000-200f 2028-202f 205f-206f 3000 e000-f8ff feff fff9-fffb 110bd 110cd 13430-1343f 1bca0-1bca3 1d173-1d17a e0001 e0020-e007f f0000-ffffd 100000-10fffd";
  const nameClass = /regexp_replace\(p_actor->>'name', '(\[[^']+\])', '', 'g'\)/.exec(String((await sql`SELECT prosrc FROM pg_proc WHERE proname = 'review_settled_part' AND pronargs = 7`)[0].prosrc))?.[1] ?? "";
  const pgRuns = (await sql`WITH hit AS (SELECT cp FROM generate_series(1, 1114111) cp WHERE cp NOT BETWEEN 55296 AND 57343 AND regexp_replace(chr(cp), ${nameClass}, '', 'g') = ''),
           grp AS (SELECT cp, cp - row_number() OVER (ORDER BY cp) AS g FROM hit)
      SELECT min(cp)::int AS lo, max(cp)::int AS hi FROM grp GROUP BY g ORDER BY 1`).map((r: { lo: number; hi: number }) => (r.lo === r.hi ? r.lo.toString(16) : `${r.lo.toString(16)}-${r.hi.toString(16)}`)).join(" ");
  for (const cp of unseenNames) unseenSaid.push(await nameSaid(cp));
  for (const cp of seenNames) seenSaid.push(await nameSaid(cp));
  assert(unseenSaid.every((e) => e === "ACTOR_REQUIRED") && seenSaid.every((e) => e === "NOT_FOUND") && nameClass.startsWith("[") && pgRuns === NAME_RUNS,
    `on Postgres, a name of one character a reader does not see is no actor, ${unseenNames.length} of them, a format, a private-use and a supplementary one among them, and the character after is a name, ${seenNames.length} of them; the class asked of every code point strips the runs PGlite's does and no other (${pgRuns === NAME_RUNS ? "the runs as written" : pgRuns.slice(0, 160)}; ${[...new Set(unseenSaid)].join()}; ${[...new Set(seenSaid)].join()})`);

  // A part decided before the file keeps its time in microseconds. Its reader holds the time as the client gives it,
  // a Date of milliseconds: that reader is on the row as read, and one that gives no time for a decided row is not let
  // through on the status alone. The decision made then records what an accept records.
  const before = (await sql`SELECT reviewed_at, to_char(reviewed_at AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS at FROM settled_parts WHERE id = ${accepted}::uuid`)[0] as { reviewed_at: Date; at: string };
  const noTime = await sql`SELECT review_settled_part(${accepted}::uuid, 'reject', 'no time', (${WHO}::text)::jsonb, false, 'accepted') AS r`.then(() => "made", (e: { errno?: string; message: string }) => `${e.errno ?? "?"}: ${e.message}`);
  const undone = (await sql`SELECT review_settled_part(${accepted}::uuid, 'reject', 'on a second look', (${WHO}::text)::jsonb, false, 'accepted', ${before.reviewed_at.toISOString()}::timestamptz) AS r`)[0].r as Decided;
  const after = (await sql`SELECT reviewed_at, to_char(reviewed_at AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS at FROM settled_parts WHERE id = ${accepted}::uuid`)[0] as { reviewed_at: Date; at: string };
  const redone = (await sql`SELECT review_settled_part(${accepted}::uuid, 'accept', 'right after all', (${WHO}::text)::jsonb, false, 'rejected', ${after.reviewed_at.toISOString()}::timestamptz) AS r`)[0].r as Decided;
  const redoneRow = (await sql`SELECT accepted_forced AS forced, accepted_older_fingerprint = older_fingerprint AS o, accepted_newer_fingerprint = newer_fingerprint AS n FROM settled_parts WHERE id = ${accepted}::uuid`)[0] as { forced: boolean | null; o: boolean | null; n: boolean | null };
  assert(/\.\d{3}456$/.test(before.at) && /^22023: review_settled_part: a p_was of accepted or rejected needs p_was_at/.test(noTime)
         && undone.ok === true && undone.was === "accepted" && /\.\d{3}000$/.test(after.at) && after.reviewed_at.getTime() > before.reviewed_at.getTime()
         && redone.ok === true && redone.forced === false && redoneRow.forced === false && redoneRow.o === true && redoneRow.n === true,
    `a part accepted before the file, its time in microseconds, is decided by the reader that gives that time as a Date holds it, and not on its status with no time; the decision's own time is in milliseconds and later, and an accept after it records that it was not forced and both fingerprints (${before.at} -> ${after.at}; ${noTime.slice(0, 50)}; forced ${redoneRow.forced})`);

  // Two sessions read one decision, an accept. The second makes two decisions in a transaction not yet committed, a
  // reject and an accept, which leave the status as both read it. The first's reject waits behind them on the lock;
  // when they commit it is a stale read, told the row's status and time, and the row is as the second left it. Under
  // the file before, which compared the status alone, the first's reject landed.
  const other = new SQL({ url: URL_, max: 1 }), third = new SQL({ url: URL_, max: 1 });
  const thirdPid = Number((await third`SELECT pg_backend_pid() AS p`)[0].p);
  const waitOf = async (answered: Promise<unknown>): Promise<string> => {
    let done = false;
    void answered.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 600 && !done; i++) {
      const w = (await sql`SELECT wait_event_type AS t, wait_event AS e FROM pg_stat_activity WHERE pid = ${thirdPid}`)[0] as { t: string | null; e: string | null } | undefined;
      if (w?.t === "Lock") return String(w.e);
      await Bun.sleep(20);
    }
    return done ? "answered without waiting" : "never seen waiting";
  };
  const read = ((await sql`SELECT reviewed_at FROM settled_parts WHERE id = ${raced}::uuid`)[0].reviewed_at as Date).toISOString();
  let waitedOn = "", late: Promise<Decided> = Promise.resolve({ ok: true }), between: Decided[] = [];
  let noActorWaited = "not asked", noActorCall: Promise<Decided> = Promise.resolve({ ok: true });
  try {
    await other.begin(async (held) => {
      between.push((await held`SELECT review_settled_part(${raced}::uuid, 'reject', 'the second, first', '{"name": "upgrade-171-second"}'::jsonb, false, 'accepted', ${read}::timestamptz) AS r`)[0].r as Decided);
      between.push((await held`SELECT review_settled_part(${raced}::uuid, 'accept', 'the second, again', '{"name": "upgrade-171-second"}'::jsonb, false, 'rejected', ${String(between[0].reviewed_at)}::timestamptz) AS r`)[0].r as Decided);
      // Review pass 1: a decision with no actor is refused before anything is locked. Sent now, while this
      // transaction holds the lock every decision waits on, it answers without waiting. (The row for it asked a part
      // that is not there, which no lock keeps a caller from: with the check moved after the lock every row passed.)
      // Its answer is awaited after this transaction ends: a call that does wait here waits on this very lock, and
      // awaiting it inside would hold the row up for good, where it should fail (it did, under the mutant).
      noActorCall = (async () => (await third`SELECT review_settled_part(${raced}::uuid, 'reject') AS r`)[0].r as Decided)();
      noActorWaited = await waitOf(noActorCall);
      late = (async () => (await third`SELECT review_settled_part(${raced}::uuid, 'reject', 'the first, late', (${WHO}::text)::jsonb, false, 'accepted', ${read}::timestamptz) AS r`)[0].r as Decided)();
      waitedOn = await waitOf(late);
    });
  } catch (e) { between = [{ ok: false, error: `threw: ${(e as Error).message.slice(0, 100)}` }]; }
  const noActorSaid = await Promise.race([noActorCall, Bun.sleep(10_000).then(() => ({ ok: true, error: "still waiting 10 s after the commit" }) as Decided)]).catch((e: Error) => ({ ok: true, error: `threw: ${e.message.slice(0, 100)}` }) as Decided);
  const lateSaid = await Promise.race([late, Bun.sleep(10_000).then(() => ({ ok: true, error: "still waiting 10 s after the commit" }) as Decided)]).catch((e: Error) => ({ ok: true, error: `threw: ${e.message.slice(0, 100)}` }) as Decided);
  const racedRow = (await sql`SELECT status, reviewed_by, review_note, reviewed_at FROM settled_parts WHERE id = ${raced}::uuid`)[0] as { status: string; reviewed_by: string | null; review_note: string | null; reviewed_at: Date };
  await other.close(); await third.close();
  assert(noActorWaited === "answered without waiting" && noActorSaid.ok === false && noActorSaid.error === "ACTOR_REQUIRED",
    `on Postgres, a decision with no actor answers ACTOR_REQUIRED while another session holds the lock a decision waits on: it is refused before anything is locked (${noActorWaited}; ${noActorSaid.error ?? "made"})`);
  assert(between.length === 2 && between.every((b) => b.ok === true) && new Date(String(between[1].reviewed_at)).getTime() > new Date(String(between[0].reviewed_at)).getTime() && waitedOn !== "answered without waiting" && waitedOn !== "never seen waiting"
         && lateSaid.ok === false && lateSaid.error === "STALE_READ" && lateSaid.status === "accepted" && new Date(String(lateSaid.reviewed_at)).getTime() === racedRow.reviewed_at.getTime() && racedRow.reviewed_at.toISOString() !== read
         && racedRow.status === "accepted" && racedRow.reviewed_by === "upgrade-171-second" && racedRow.review_note === "the second, again",
    `on Postgres, a reject by the reader of an accept waits on the lock behind another session's reject and accept of that part, each at its own time; once they commit it is STALE_READ, told the row's status, the one it read, and the row's time, which is not; the row is as the other session left it (waited on ${waitedOn}; ${lateSaid.error ?? "made"} ${lateSaid.status}; ${racedRow.reviewed_by}: ${racedRow.review_note})`);

  // Review pass 1: a part whose last decision is ahead of the clock, at a time with microseconds, is decided one
  // millisecond after that time's millisecond: a whole millisecond, as every time this function writes. (On PGlite
  // the clock has no microseconds, and the cut of this branch could be dropped with no row failing.)
  await sql`UPDATE settled_parts SET reviewed_at = date_trunc('milliseconds', now()) + interval '1 hour 456 microseconds' WHERE id = ${rejected}::uuid`;
  const aheadSaid = (await sql`SELECT review_settled_part(${rejected}::uuid, 'accept', 'ahead of the clock', (${WHO}::text)::jsonb) AS r`)[0].r as Decided;
  const aheadRow = (await sql`SELECT to_char(reviewed_at AT TIME ZONE 'UTC', 'HH24:MI:SS.US') AS at, reviewed_at > now() + interval '59 minutes' AS ahead FROM settled_parts WHERE id = ${rejected}::uuid`)[0] as { at: string; ahead: boolean };
  assert(aheadSaid.ok === true && /\.\d{3}000$/.test(aheadRow.at) && aheadRow.ahead === true && new Date(String(aheadSaid.reviewed_at)).getTime() - new Date(String(aheadSaid.was_at)).getTime() === 1,
    `on Postgres, a part whose last decision is an hour ahead of the clock at a time with microseconds is decided at the next whole millisecond after it (${aheadSaid.was_at} then ${aheadRow.at})`);

  // A re-apply is a no-op: the parts and what each accept recorded, the one form and its grants.
  const whole = async () => `${await parts()} ${JSON.stringify(await sql`SELECT id::text AS id, accepted_forced, accepted_older_fingerprint, accepted_newer_fingerprint FROM settled_parts ORDER BY id`)}`;
  const wholeBefore = await whole();
  const again = await apply171();
  assert(again === "applied" && (await whole()) === wholeBefore && (await forms()) === "7" && (await checks()) === 11 && (await can(DECIDER, SIG)) && !(await can(OTHER, SIG)),
    `applied again is a no-op: every part and what its accept recorded as they were, one decision of seven arguments, one CHECK and one trigger, the grants kept (${again}; ${await forms()} arguments; ${await can(DECIDER, SIG)}/${await can(OTHER, SIG)})`);

  await sql.unsafe(`DROP OWNED BY ${DECIDER}; DROP ROLE ${DECIDER}; DROP ROLE ${OTHER}`);
  await sql.close();
}

console.log("\n[20de] Migration 174: onto a populated brain at the file before it — refused by name without 053's thought_sources or 115's ob1_work_claim_issue, nothing made; then applied: a ticket board-sync copied before the file is approved, its hashes sha256 of the copy's title and description, the copy's time before the approval's and the issue's updatedAt kept; a role granted the claims group before the file approves after it, board-sync's kind of role, SELECT and UPDATE on work_claims alone, gets nothing, and a PUBLIC grant of INSERT on work_claims is not carried; two approvals by one decider at once, the second waits for the first's lock and replaces it, one open; a role holding the capture, server and claims groups approves, withdraws and reads on Postgres's own privileges and cannot name a decider, one without the claims group refused naming the table; a re-apply keeps every row (SMD-5000)");
{
  const the174 = MIGRATIONS.find((f) => /^\d{3}_ticket_approvals\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the174.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the174 });
  const sql = new SQL({ url: URL_, max: 1 });
  const sqlA = new SQL({ url: URL_, max: 1 });
  const ROLES = ["ob1_upgrade_174_claims", "ob1_upgrade_174_noclaims", "ob1_upgrade_174_before", "ob1_upgrade_174_closed"];
  try {
    const hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
    await sql`INSERT INTO ob1_agents (label, kind) VALUES ('upgrade-op', 'operator'), ('upgrade-bot', 'agent')`;
    const idOf = async (label: string) => String((await sql`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = ${label}`)[0].id);
    await sql`INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id) VALUES (${hex("upgrade-op key")}, ${await idOf("upgrade-op")}::uuid)`;
    const OP = JSON.stringify({ name: "upgrade-op", agent_id: await idOf("upgrade-op"), scope: "write" });
    // Before 174: board-sync's copy of a ticket, as Linear's API gave it.
    const issue = { identifier: "SMD-9301", title: "Approve me — once", description: "## Problem\n\nThe café's line.\n", updatedAt: "2026-12-17T09:00:00.000Z" };
    const t = String((await sql`INSERT INTO thoughts (content) VALUES ('SMD-9301 — upgrade 174: a ticket') RETURNING id`)[0].id);
    await sql`SELECT record_thought_source(${t}::uuid, 'linear', 'SMD-9301', ${JSON.stringify(issue)}, 'application/vnd.linear.issue+json')`;
    type Ans = { outcome: string; replaced?: string | null; approval?: { title_sha256: string; description_sha256: string; text_copied_at: string; approved_at: string; linear_updated_at: string | null } };
    const approve = async (db: SQL, reasons: string, actor = OP) => (await db`SELECT approve_ticket('SMD-9301', NULL, ${reasons}, NULL, NULL, (${actor}::text)::jsonb) AS r`)[0].r as Ans;
    const apply174 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the174 }).then(() => "applied", (e: Error) => e.message);
    // Before 174: a role granted the capture, server and claims groups as a brain at the file before holds them (an
    // object a later file adds is skipped, as migrate.ts --grant skips it), and one holding what board-sync's
    // closedclaims group holds on work_claims, SELECT and UPDATE.
    for (const r of ROLES) await sql.unsafe(`CREATE ROLE ${r} NOLOGIN; GRANT USAGE ON SCHEMA public TO ${r}`);
    const presentBefore = new Set(((await sql.unsafe(grantPresenceSql(grantedObjects(["capture", "server", "claims"])))) as { name: string; present: boolean }[])
      .filter((r) => r.present).map((r) => r.name));
    for (const st of grantStatements(ROLES[2], { groups: ["capture", "server", "claims"], present: presentBefore })) await sql.unsafe(st);
    await sql.unsafe(`GRANT SELECT, UPDATE ON work_claims TO ${ROLES[3]}`);
    // A PUBLIC grant of INSERT on work_claims, a misconfiguration the carry must not copy onto the approvals.
    await sql.unsafe(`GRANT INSERT ON work_claims TO PUBLIC`);
    const made = async () => String((await sql`SELECT to_regclass('ticket_approvals') IS NOT NULL AS m`)[0].m);

    // Without 053's table, or 115's ticket reader: refused by name, nothing made.
    await sql`ALTER TABLE thought_sources RENAME TO thought_sources_away`;
    const noTable = await apply174();
    const madeNoTable = await made();
    await sql`ALTER TABLE thought_sources_away RENAME TO thought_sources`;
    await sql`ALTER FUNCTION ob1_work_claim_issue(text) RENAME TO ob1_work_claim_issue_away`;
    const noFn = await apply174();
    const madeNoFn = await made();
    await sql`ALTER FUNCTION ob1_work_claim_issue_away(text) RENAME TO ob1_work_claim_issue`;
    assert(noTable.startsWith(`migration ${NUM} needs 053 (thought_sources); this schema lacks it`) && madeNoTable === "false"
        && noFn.startsWith(`migration ${NUM} needs 115 (ob1_work_claim_issue); this schema lacks it`) && madeNoFn === "false",
      `without 053's thought_sources, or 115's ob1_work_claim_issue, the file is refused by name, nothing made (${noTable.slice(0, 80)} | ${noFn.slice(0, 80)})`);

    const applied = await apply174();
    const first = await approve(sql, "read it whole");
    assert(applied === "applied" && first.outcome === "approved" && first.approval?.title_sha256 === hex(issue.title) && first.approval.description_sha256 === hex(issue.description)
        && Date.parse(first.approval.text_copied_at) < Date.parse(first.approval.approved_at) && first.approval.linear_updated_at === issue.updatedAt,
      `applied: the ticket board-sync copied before the file is approved, its hashes sha256 of the copy's title and description, the copy's time before the approval's and the issue's updatedAt kept (${first.outcome}, ${first.approval?.text_copied_at} < ${first.approval?.approved_at})`);

    // The grant carried: the role granted the claims group before 174 holds the new tables' grants and approves; the
    // role holding SELECT and UPDATE on work_claims alone holds nothing on them, and PUBLIC's INSERT is not carried.
    const held = async (role: string) => (await sql`SELECT has_table_privilege(${role}, 'ticket_approvals', 'SELECT') AS s, has_table_privilege(${role}, 'ticket_approvals', 'INSERT') AS i,
        has_table_privilege(${role}, 'ticket_approvals', 'UPDATE') AS u, has_table_privilege(${role}, 'approval_deciders', 'SELECT') AS d, has_table_privilege(${role}, 'approval_deciders', 'INSERT') AS di`)[0] as Record<string, boolean>;
    const heldBefore = await held(ROLES[2]), heldClosed = await held(ROLES[3]);
    const publicHeld = Number((await sql`SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a WHERE c.relname IN ('ticket_approvals', 'approval_deciders') AND a.grantee = 0`)[0].n);
    await sql.unsafe(`REVOKE INSERT ON work_claims FROM PUBLIC`);
    let carried = "";
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${ROLES[2]}`);
        carried = String(((await tx`SELECT approve_ticket('SMD-9301', NULL, 'granted before', NULL, NULL, (${OP}::text)::jsonb) AS r`)[0] as { r: Ans }).r.outcome);
      });
    } catch (e) { carried = `raised: ${(e as Error).message.split("\n")[0]}`; }
    assert(heldBefore.s && heldBefore.i && heldBefore.u && heldBefore.d && !heldBefore.di && !heldClosed.s && !heldClosed.i && !heldClosed.u && !heldClosed.d && carried === "approved" && publicHeld === 0,
      `a role granted the claims group before the file holds SELECT, INSERT and UPDATE on ticket_approvals and SELECT alone on approval_deciders after it, and approves; a role holding SELECT and UPDATE on work_claims alone holds nothing there, and a PUBLIC grant of INSERT on work_claims is not carried (${JSON.stringify(heldBefore)} ${JSON.stringify(heldClosed)} ${carried} ${publicHeld})`);

    // Two approvals by one decider at once: the second waits for the first's lock, then replaces it; one stays open.
    await sql`SET statement_timeout = '10s'`;
    let waitedMs = -1;
    let second = null as Ans | null;
    await sqlA.begin(async (tx) => {
      const held = (await tx`SELECT approve_ticket('SMD-9301', NULL, 'from A', NULL, NULL, (${OP}::text)::jsonb) AS r`)[0].r as Ans;
      const t0 = Date.now();
      const pending = approve(sql, "from B");
      await Bun.sleep(400);
      if (held.outcome !== "approved") throw new Error(`A's approval: ${held.outcome}`);
      // A commits as the callback returns; B's call is still waiting on the ticket's lock here.
      void pending.then((r) => { second = r; waitedMs = Date.now() - t0; });
    });
    for (let i = 0; i < 100 && second === null; i++) await Bun.sleep(50);
    const rows = (await sql`SELECT reasons, closed_at IS NULL AS open, close_reason, closed_by::text AS closed_by, id::text AS id FROM ticket_approvals WHERE issue = 'SMD-9301' ORDER BY seq`) as { reasons: string; open: boolean; close_reason: string | null; closed_by: string | null; id: string }[];
    const ans = second as Ans | null;
    assert(ans?.outcome === "approved" && waitedMs >= 350 && rows.length === 4 && rows.filter((r) => r.open).length === 1 && rows[3].reasons === "from B" && rows[3].open
        && rows[2].reasons === "from A" && rows[2].close_reason === "replaced" && rows[2].closed_by === rows[3].id && ans.replaced === rows[2].id,
      `two approvals by one decider at once: the second waits for the first (${waitedMs} ms), then replaces it; one open (${JSON.stringify(rows.map((r) => [r.reasons, r.open, r.close_reason]))})`);

    // A role holding the capture, server and claims groups approves, withdraws and reads on Postgres's own privileges, but
    // cannot name a decider; one without the claims group is refused naming the table.
    // Granted as the brain stands at the file: an object a later file adds (176's ticket_text_provenance) is skipped,
    // as migrate.ts --grant skips it.
    const presentNow = new Set(((await sql.unsafe(grantPresenceSql(grantedObjects(["capture", "server", "claims"])))) as { name: string; present: boolean }[])
      .filter((r) => r.present).map((r) => r.name));
    for (const st of grantStatements(ROLES[0], { groups: ["capture", "server", "claims"], present: presentNow })) await sql.unsafe(st);
    for (const st of grantStatements(ROLES[1], { groups: ["capture", "server"], present: presentNow })) await sql.unsafe(st);
    const asRole = async (role: string, call: string) => {
      try {
        let out = "";
        await sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          out = JSON.stringify((await tx.unsafe(call, [OP]))[0].r);
        });
        return out;
      } catch (e) { return `raised: ${(e as Error).message.split("\n")[0]}`; }
    };
    const roleApprove = await asRole(ROLES[0], `SELECT approve_ticket('SMD-9301', NULL, 'by the role', NULL, NULL, ($1::text)::jsonb) AS r`);
    const roleRead = await asRole(ROLES[0], `SELECT ticket_approvals('SMD-9301') AS r, $1::text AS x`);
    const roleWithdraw = await asRole(ROLES[0], `SELECT withdraw_ticket_approval('SMD-9301', ($1::text)::jsonb) AS r`);
    const roleDeclare = await asRole(ROLES[0], `SELECT declare_approval_decider('upgrade-bot') AS r, $1::text AS x`);
    const noClaims = await asRole(ROLES[1], `SELECT approve_ticket('SMD-9301', NULL, 'refused', NULL, NULL, ($1::text)::jsonb) AS r`);
    assert(/"outcome":"approved"/.test(roleApprove) && /"live":true/.test(roleRead) && /"outcome":"withdrawn"/.test(roleWithdraw)
        && /^raised: permission denied for table approval_deciders/.test(roleDeclare) && /^raised: permission denied for table approval_deciders/.test(noClaims),
      `a role holding the capture, server and claims groups approves, reads and withdraws; it cannot name a decider, and a role without the claims group is refused at the first of its tables the call reads, approval_deciders (${roleDeclare.slice(0, 70)} | ${noClaims.slice(0, 70)})`);

    // A re-apply keeps every row.
    const snap = async () => JSON.stringify(await sql`SELECT * FROM ticket_approvals ORDER BY seq`);
    const before = await snap();
    const again = await apply174();
    assert(again === "applied" && (await snap()) === before, `a re-apply keeps every approval as it was (${again.slice(0, 80)})`);
  } catch (e) {
    assert(false, `[20de] ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    for (const r of ROLES) await sql.unsafe(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN EXECUTE 'DROP OWNED BY ${r}'; EXECUTE 'DROP ROLE ${r}'; END IF; END $$`);
    await sql.close();
    await sqlA.close();
  }
}

console.log("\n[20df] Migration 175: onto a populated brain at the file before it — refused by name without the proposals' table or 063's stale status, nothing made; then applied: every proposal as it was, the function standing and the status column's comment naming it once; a pending proposal set stale on request, a decided one refused; a request sent while a reviewer's decision on the same proposal is uncommitted waits on the supersession lock, then answers by the status that decision left; one sent while the pass's replacement of the row is uncommitted waits on the row, is told the pair was judged and leaves the replaced row pending, and so is one that found the row pending and waited on the advisory lock while it was set stale and replaced; a re-apply is a no-op (SMD-4446 PR 4)");
{
  const theRejudge = MIGRATIONS.find((f) => /^\d{3}_rejudge_proposal\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = theRejudge.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < theRejudge });
  const sql = new SQL({ url: URL_, max: 1 });
  const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
  const V5 = "consolidate:stub+writer@p4d5";
  const WHO = `{"name": "upgrade-rejudge-op"}`;
  const SIG = "rejudge_supersession_proposal(uuid)";
  type Ans = { ok: boolean; error?: string; action?: string; id?: string; was?: string; status?: string; newer_id?: string };
  // An answer by its keys in order: jsonb hands them back in its own.
  const canon = (v: object) => JSON.stringify(Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))));

  // A brain at the file before it: four pairs, each with a proposal an earlier pass wrote. Two are left pending, one
  // is rejected by a reviewer, and one is left for a reviewer to decide while a request waits.
  const pairs: { older: string; newer: string; id: string }[] = [];
  for (const [o, n] of [["the count stands at 40", "the count is 52 now"], ["the review is open", "the review closed"], ["the rota is Ana's", "the rota went to Cy"], ["the gate opens at nine", "the gate opens at ten now"]]) {
    const older = await thought(`upgrade 175: ${o}`), newer = await thought(`upgrade 175: ${n}`);
    const id = String((await sql`SELECT record_supersession_proposal(${older}::uuid, ${newer}::uuid, 'newer_supersedes_older', 0.9, 'made up for the upgrade', 0.8, ${V5}, NULL, NULL, NULL, '{"deterministic": false, "model": "stub"}'::jsonb) AS id`)[0].id);
    pairs.push({ older, newer, id });
  }
  const [asked, second, rejected, raced] = pairs;
  await sql`SELECT review_supersession_proposal(${rejected.id}::uuid, 'reject', 'both stand', NULL, (${WHO}::text)::jsonb, false)`;
  const proposals = async () => JSON.stringify(await sql`SELECT id::text AS id, status, verdict, confidence::text AS confidence, reason, judge_key, judged_at::text AS judged_at, older_fingerprint, newer_fingerprint, reviewed_at::text AS reviewed_at, review_note FROM supersession_proposals ORDER BY id`);
  const lineage = async () => JSON.stringify(await sql`SELECT artifact_id::text AS a, produced_by, input_fingerprints, stale_since::text AS since FROM derivations WHERE artifact_kind = 'proposal' ORDER BY 1, 2`);
  const forms = async () => Number((await sql`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'rejudge_supersession_proposal'`)[0].n);
  const statusComment = async () => String((await sql`SELECT col_description('supersession_proposals'::regclass, (SELECT attnum::int FROM pg_attribute WHERE attrelid = 'supersession_proposals'::regclass AND attname = 'status')) AS c`)[0].c ?? "");
  const statusOf = async (id: string) => String((await sql`SELECT status FROM supersession_proposals WHERE id = ${id}::uuid`)[0].status);
  const applyRejudge = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === theRejudge }).then(() => "applied", (e: Error) => e.message);
  const rejudge = async (id: string, on: SQL = sql) => (await on`SELECT rejudge_supersession_proposal(${id}::uuid) AS r`)[0].r as Ans;
  const claims = async () => JSON.stringify(await sql`SELECT thought_id::text AS t, work_type, status FROM thought_work_claims ORDER BY 1, 2`);
  const [before, lineageBefore, commentBefore] = [await proposals(), await lineage(), await statusComment()];
  const claimsBefore = await claims();
  assert((await forms()) === 0 && !commentBefore.includes("rejudge_supersession_proposal") && /067/.test(commentBefore) && JSON.parse(before).length === 4,
    `at the file before it there is no request: no such function, the status column's comment 067's, four proposals standing (${await forms()} form(s); ${JSON.parse(before).length} proposals)`);

  // Refused by name without the table, in the file's own words: nothing made. (The table moved aside, not dropped.)
  await sql.unsafe(`ALTER TABLE supersession_proposals RENAME TO supersession_proposals_away`);
  const tablelessSaid = await applyRejudge();
  const formsTableless = await forms();
  await sql.unsafe(`ALTER TABLE supersession_proposals_away RENAME TO supersession_proposals`);
  assert(new RegExp(`migration ${NUM} needs 029 \\(supersession_proposals\\) and 063 \\(the stale proposal status\\); this schema lacks them`).test(tablelessSaid) && formsTableless === 0 && (await proposals()) === before,
    `without the proposals' table the file is refused by name, in its own words, and makes nothing (${tablelessSaid.slice(0, 110)}; ${formsTableless} form(s))`);
  // Refused by name without 063's stale status, nothing made: under 029's own CHECK, which admits three statuses,
  // beside 063's other CHECK, which names stale and is not the one asked for. With 063's CHECK back, applied.
  const check = String((await sql`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'supersession_proposals'::regclass AND conname = 'supersession_proposals_status_check'`)[0].d);
  await sql.unsafe(`ALTER TABLE supersession_proposals DROP CONSTRAINT supersession_proposals_status_check;
    ALTER TABLE supersession_proposals ADD CONSTRAINT supersession_proposals_status_check CHECK (status IN ('pending', 'accepted', 'rejected'))`);
  const otherNamesStale = Number((await sql`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'supersession_proposals'::regclass AND conname <> 'supersession_proposals_status_check' AND pg_get_constraintdef(oid) LIKE '%''stale''%'`)[0].n);
  const refusedSaid = await applyRejudge();
  const formsRefused = await forms();
  await sql.unsafe(`ALTER TABLE supersession_proposals DROP CONSTRAINT supersession_proposals_status_check;
    ALTER TABLE supersession_proposals ADD CONSTRAINT supersession_proposals_status_check ${check}`);
  assert(new RegExp(`migration ${NUM} needs 029 \\(supersession_proposals\\) and 063 \\(the stale proposal status\\); this schema lacks them`).test(refusedSaid) && formsRefused === 0 && (await statusComment()) === commentBefore && otherNamesStale >= 1 && /stale/.test(check),
    `under a status CHECK that admits no stale the file is refused by name and makes nothing, though another CHECK of the table names stale (${refusedSaid.slice(0, 110)}; ${formsRefused} form(s); ${otherNamesStale} other CHECK(s) naming stale)`);
  const applied = await applyRejudge();
  const commentAfter = await statusComment();
  assert(applied === "applied" && (await proposals()) === before && (await lineage()) === lineageBefore && (await forms()) === 1
      && commentAfter.startsWith(commentBefore) && commentAfter.split("rejudge_supersession_proposal").length === 2 && new RegExp(`migration ${NUM}\\)\\.$`).test(commentAfter)
      && new RegExp(`Migration ${NUM} / SMD-4446`).test(String((await sql`SELECT obj_description(${SIG}::regprocedure, 'pg_proc') AS c`)[0].c)),
    `applied: every proposal and its lineage row as they were, the one function standing, its comment naming ${NUM}, and the status column's comment 067's with one sentence more that names it (${applied}; ${await forms()} form(s))`);

  // The request on Postgres: a pending row stale, a second request standing, a reviewer's rejection refused.
  const first = await rejudge(asked.id), again = await rejudge(asked.id), ofRejected = await rejudge(rejected.id);
  const moved = JSON.parse(await proposals()) as { id: string; status: string }[];
  const but = (rows: string, id: string) => JSON.stringify((JSON.parse(rows) as { id: string; status: string }[]).map((r) => (r.id === id ? { ...r, status: "pending" } : r)));
  assert(canon(first) === canon({ ok: true, action: "requested", id: asked.id, was: "pending", newer_id: asked.newer })
      && canon(again) === canon({ ok: true, action: "stands", id: asked.id, was: "stale", newer_id: asked.newer })
      && canon(ofRejected) === canon({ ok: false, error: "NOT_PENDING", id: rejected.id, status: "rejected" })
      && moved.find((r) => r.id === asked.id)?.status === "stale" && but(await proposals(), asked.id) === before && (await lineage()) === lineageBefore
      && (await claims()) === claimsBefore,
    `a pending proposal is set stale and nothing else of any proposal moves, no lineage row and no claim written; asked again the request stands; a reviewer's rejection is refused NOT_PENDING (${JSON.stringify(first)}; ${JSON.stringify(again)}; ${JSON.stringify(ofRejected)})`);

  // The lock. A reviewer's rejection of a pending proposal is held uncommitted, and a request for that proposal is
  // sent on another connection: it waits on the supersession advisory lock, which the decision holds, and once the
  // decision commits it answers by the status the decision left. Without the lock the request would wait on the row
  // alone; without the row's lock either it would read the row pending and set a rejected proposal stale.
  const other = new SQL({ url: URL_, max: 1 }), third = new SQL({ url: URL_, max: 1 });
  const thirdPid = Number((await third`SELECT pg_backend_pid() AS p`)[0].p);
  const waitOf = async (answered: Promise<unknown>): Promise<string> => {
    let done = false;
    void answered.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 600 && !done; i++) {
      const w = (await sql`SELECT wait_event_type AS t, wait_event AS e FROM pg_stat_activity WHERE pid = ${thirdPid}`)[0] as { t: string | null; e: string | null } | undefined;
      if (w?.t === "Lock") return String(w.e);
      await Bun.sleep(20);
    }
    return done ? "answered without waiting" : "never seen waiting";
  };
  let waitedOn = "not asked", late: Promise<Ans> = Promise.resolve({ ok: true });
  let lockOnly = "not asked", lateFree: Promise<Ans> = Promise.resolve({ ok: true });
  try {
    await other.begin(async (held) => {
      await held`SELECT review_supersession_proposal(${raced.id}::uuid, 'reject', 'decided while a request waits', NULL, (${WHO}::text)::jsonb, false)`;
      // Awaited after this transaction ends: a call that waits here waits on this transaction's own lock, and
      // awaiting it inside would hold the row up for good (SMD-4446 PR 3b's lesson).
      late = rejudge(raced.id, third);
      waitedOn = await waitOf(late);
    });
    // The advisory lock alone, no row of the proposal's touched: a request for another proposal waits all the same.
    await other.begin(async (held) => {
      await held`SELECT pg_advisory_xact_lock(hashtext('ob1:supersession-review'))`;
      lateFree = rejudge(second.id, third);
      lockOnly = await waitOf(lateFree);
    });
  } catch (e) { waitedOn = `threw: ${(e as Error).message.slice(0, 100)}`; }
  // Each answer within ten seconds of its lock's release, or the row says it still waits (a suite that hangs says nothing).
  const within = (p: Promise<Ans>) => Promise.race([p, Bun.sleep(10_000).then(() => ({ ok: false, error: "still waiting 10 s after the commit" }) as Ans)]).catch((e: Error) => ({ ok: false, error: `threw: ${e.message.slice(0, 80)}` } as Ans));
  const [lateSaid, lateFreeSaid] = [await within(late), await within(lateFree)];
  await other.close();
  await third.close();
  assert(waitedOn === "advisory" && canon(lateSaid) === canon({ ok: false, error: "NOT_PENDING", id: raced.id, status: "rejected" }) && (await statusOf(raced.id)) === "rejected",
    `a request sent while a reviewer's rejection of the proposal is uncommitted waits on the advisory lock, then is refused by the status the decision left, the rejection standing (waited on ${waitedOn}; ${JSON.stringify(lateSaid)})`);
  assert(lockOnly === "advisory" && lateFreeSaid.ok === true && lateFreeSaid.action === "requested" && (await statusOf(second.id)) === "stale",
    `…and a request for a proposal nothing else touches waits while another transaction holds that lock alone, then is made (waited on ${lockOnly}; ${JSON.stringify(lateFreeSaid)})`);

  // The row's own lock (review pass 2). The pass's replacement of a stale row takes the row alone, no advisory lock
  // (063's record_supersession_proposal). Held uncommitted, it makes a request for that proposal wait on the row,
  // and once it commits the request reads the row as replaced: pending. Read without the row's lock, the request
  // saw the row still stale and answered at once that the request stands.
  // Review pass 4: the row was stale when the request was made and the pass has judged its pair since, which is
  // what a request asks. So it is told so and writes nothing: the replaced row stays pending, under the pass's
  // key. (Pass 2 had it set the fresh row stale in its turn: that judgement thrown away, and the pair judged a
  // third time.)
  const V6 = "consolidate:stub+writer@p4d6";
  const fourth = new SQL({ url: URL_, max: 1 }), fifth = new SQL({ url: URL_, max: 1 });
  const fifthPid = Number((await fifth`SELECT pg_backend_pid() AS p`)[0].p);
  let replacedWait = "not asked", afterReplace: Promise<Ans> = Promise.resolve({ ok: true });
  try {
    await fourth.begin(async (held) => {
      await held`SELECT record_supersession_proposal(${asked.older}::uuid, ${asked.newer}::uuid, 'newer_supersedes_older', 0.9, 'found again', 0.8, ${V6}, NULL, NULL, NULL, '{"deterministic": false, "model": "stub"}'::jsonb)`;
      afterReplace = rejudge(asked.id, fifth);
      let done = false;
      void afterReplace.then(() => { done = true; }, () => { done = true; });
      replacedWait = "never seen waiting";
      for (let i = 0; i < 600 && !done; i++) {
        const w = (await sql`SELECT wait_event_type AS t, wait_event AS e FROM pg_stat_activity WHERE pid = ${fifthPid}`)[0] as { t: string | null; e: string | null } | undefined;
        if (w?.t === "Lock") { replacedWait = String(w.e); break; }
        await Bun.sleep(20);
      }
      if (done) replacedWait = "answered without waiting";
    });
  } catch (e) { replacedWait = `threw: ${(e as Error).message.slice(0, 100)}`; }
  const afterReplaceSaid = await within(afterReplace);
  const replacedRow = (await sql`SELECT status, judge_key FROM supersession_proposals WHERE id = ${asked.id}::uuid`)[0] as { status: string; judge_key: string };
  await fourth.close();
  await fifth.close();
  assert(/^(transactionid|tuple)$/.test(replacedWait) && canon(afterReplaceSaid) === canon({ ok: true, action: "judged", id: asked.id, was: "stale", newer_id: asked.newer })
      && replacedRow.status === "pending" && replacedRow.judge_key === V6,
    `a request sent while the pass's replacement of the row is uncommitted waits on the row, which the replacement locks alone, then is told the pair was judged while it waited and writes nothing: the replaced row stays pending under the pass's key (waited on ${replacedWait}; ${JSON.stringify(afterReplaceSaid)}; ${JSON.stringify(replacedRow)})`);
  // …and asked again now, of the row as it stands, pending: an ordinary request.
  const ofReplaced = await rejudge(asked.id);
  assert(canon(ofReplaced) === canon({ ok: true, action: "requested", id: asked.id, was: "pending", newer_id: asked.newer }) && (await statusOf(asked.id)) === "stale",
    `…and a request made once the replacement has committed finds the row pending and sets it stale (${JSON.stringify(ofReplaced)})`);

  // Review pass 5: judged again while the request waited on the ADVISORY lock, which a replacement does not take.
  // The request finds the row pending and waits behind another transaction's hold of the lock. Meanwhile the row
  // is set stale (by hand here; a rebuild takes the lock) and the pass's replacement makes it pending again,
  // another judgement by its time. Pending both times: read by the status alone, the request set the fresh
  // proposal stale. It is told the pair was judged, and writes nothing.
  const flipOlder = await thought("upgrade 175: the lamp is out"), flipNewer = await thought("upgrade 175: the lamp was relit");
  const flip = String((await sql`SELECT record_supersession_proposal(${flipOlder}::uuid, ${flipNewer}::uuid, 'newer_supersedes_older', 0.9, 'made up for the upgrade', 0.8, ${V5}, NULL, NULL, NULL, '{"deterministic": false, "model": "stub"}'::jsonb) AS id`)[0].id);
  const flipJudged = String((await sql`SELECT judged_at::text AS t FROM supersession_proposals WHERE id = ${flip}::uuid`)[0].t);
  const sixth = new SQL({ url: URL_, max: 1 }), seventh = new SQL({ url: URL_, max: 1 });
  const seventhPid = Number((await seventh`SELECT pg_backend_pid() AS p`)[0].p);
  let flipWait = "not asked", flipAsked: Promise<Ans> = Promise.resolve({ ok: true });
  try {
    await sixth.begin(async (held) => {
      await held`SELECT pg_advisory_xact_lock(hashtext('ob1:supersession-review'))`;
      flipAsked = rejudge(flip, seventh);
      let done = false;
      void flipAsked.then(() => { done = true; }, () => { done = true; });
      flipWait = "never seen waiting";
      for (let i = 0; i < 600 && !done; i++) {
        const w = (await sql`SELECT wait_event_type AS t, wait_event AS e FROM pg_stat_activity WHERE pid = ${seventhPid}`)[0] as { t: string | null; e: string | null } | undefined;
        if (w?.t === "Lock") { flipWait = String(w.e); break; }
        await Bun.sleep(20);
      }
      if (done) flipWait = "answered without waiting";
      await sql`UPDATE supersession_proposals SET status = 'stale' WHERE id = ${flip}::uuid`;
      await sql`SELECT record_supersession_proposal(${flipOlder}::uuid, ${flipNewer}::uuid, 'newer_supersedes_older', 0.9, 'found again', 0.8, ${V6}, NULL, NULL, NULL, '{"deterministic": false, "model": "stub"}'::jsonb)`;
    });
  } catch (e) { flipWait = `threw: ${(e as Error).message.slice(0, 100)}`; }
  const flipSaid = await within(flipAsked);
  const flipRow = (await sql`SELECT status, judge_key, judged_at::text AS t FROM supersession_proposals WHERE id = ${flip}::uuid`)[0] as { status: string; judge_key: string; t: string };
  await sixth.close();
  await seventh.close();
  assert(flipWait === "advisory" && canon(flipSaid) === canon({ ok: true, action: "judged", id: flip, was: "pending", newer_id: flipNewer })
      && flipRow.status === "pending" && flipRow.judge_key === V6 && flipRow.t !== flipJudged,
    `a request that finds the row pending and waits on the advisory lock while the row is set stale and replaced is told the pair was judged, by the row's judged time, and leaves the fresh proposal pending (waited on ${flipWait}; ${JSON.stringify(flipSaid)}; ${JSON.stringify(flipRow)}; judged first at ${flipJudged})`);

  // A re-apply is a no-op: the rows, the one form, the comment's one sentence.
  const [rowsNow, commentNow] = [await proposals(), await statusComment()];
  const reapplied = await applyRejudge();
  assert(reapplied === "applied" && (await proposals()) === rowsNow && (await forms()) === 1 && (await statusComment()) === commentNow,
    `a re-apply is a no-op: every proposal as it was, one form, the comment unchanged (${reapplied})`);
  await sql.close();
}

console.log("\n[20dg] Migration 176: onto a populated brain at the file before it — refused by name without 174's ob1_approval_copy or its table, nothing made; then applied: an operator's approval given before the file stays live, and a declared agent's, given before the file on text no record speaks for, reads not live (untrusted_text) until the text is recorded; a role granted the claims group before the file holds the new table's grants after it and records, board-sync's kind of role gets nothing; an agent's approval sent while a record of the same ticket is uncommitted waits for its lock, then approves the text the record made trusted; a role holding the capture, server and claims groups records, reads a thought's trust and withdraws on Postgres's own privileges, one without the claims group refused at its first table; a re-apply keeps every row (SMD-5001)");
{
  const the176 = MIGRATIONS.find((f) => /^\d{3}_ticket_text_provenance\.sql$/.test(f))!;  // by name: renumbered when main takes its number
  const NUM = the176.slice(0, 3);
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < the176 });
  const sql = new SQL({ url: URL_, max: 1 });
  const sqlA = new SQL({ url: URL_, max: 1 });
  const ROLES = ["ob1_upgrade_provenance_claims", "ob1_upgrade_provenance_noclaims", "ob1_upgrade_provenance_before", "ob1_upgrade_provenance_closed"];
  try {
    const hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
    await sql`INSERT INTO ob1_agents (label, kind) VALUES ('provenance-op', 'operator'), ('provenance-bot', 'agent')`;
    const idOf = async (label: string) => String((await sql`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = ${label}`)[0].id);
    for (const l of ["provenance-op", "provenance-bot"]) await sql`INSERT INTO ob1_agent_keys (key_hash, canonical_agent_id) VALUES (${hex(`${l} key`)}, ${await idOf(l)}::uuid)`;
    const OP = JSON.stringify({ name: "provenance-op", agent_id: await idOf("provenance-op"), scope: "write" });
    const BOT = JSON.stringify({ name: "provenance-bot", agent_id: await idOf("provenance-bot"), scope: "write" });
    await sql`SELECT declare_approval_decider('provenance-bot')`;
    // Before the file: board-sync's copies of two tickets, an operator's note, and both keys' approvals of the first.
    const copy = async (key: string, title: string) => {
      const t = String((await sql`INSERT INTO thoughts (content) VALUES (${`${key} — upgrade provenance: a ticket`}) RETURNING id`)[0].id);
      await sql`SELECT record_thought_source(${t}::uuid, 'linear', ${key}, ${JSON.stringify({ identifier: key, title, description: "Body.", updatedAt: "2026-12-19T09:00:00.000Z" })}, 'application/vnd.linear.issue+json')`;
    };
    await copy("SMD-9401", "Approved before the file");
    await copy("SMD-9402", "Approved after the file");
    let note = "";
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('ob1.actor', ${OP}, true)`;
      note = String((await tx`INSERT INTO thoughts (content) VALUES ('upgrade provenance: the maintainer''s note') RETURNING id`)[0].id);
    });
    type Ans = { outcome: string; code?: string; class?: { class: string }; provenance?: { class: string }; record?: { id: string } };
    const approve = async (db: SQL, actor: string, issue: string) => (await db`SELECT approve_ticket(${issue}, p_actor => (${actor}::text)::jsonb) AS r`)[0].r as Ans;
    const opBefore = await approve(sql, OP, "SMD-9401"), botBefore = await approve(sql, BOT, "SMD-9401");
    const apply176 = () => applyMigrations(URL_, { ...OPTS, only: (f) => f === the176 }).then(() => "applied", (e: Error) => e.message);
    for (const r of ROLES) await sql.unsafe(`CREATE ROLE ${r} NOLOGIN; GRANT USAGE ON SCHEMA public TO ${r}`);
    const presentBefore = new Set(((await sql.unsafe(grantPresenceSql(grantedObjects(["capture", "server", "claims"])))) as { name: string; present: boolean }[])
      .filter((r) => r.present).map((r) => r.name));
    for (const st of grantStatements(ROLES[2], { groups: ["capture", "server", "claims"], present: presentBefore })) await sql.unsafe(st);
    await sql.unsafe(`GRANT SELECT, UPDATE ON work_claims TO ${ROLES[3]}`);
    const made = async () => String((await sql`SELECT to_regclass('ticket_text_provenance') IS NOT NULL AS m`)[0].m);

    // Without 174's copy reader, or its table: refused by name, nothing made.
    await sql`ALTER FUNCTION ob1_approval_copy(text) RENAME TO ob1_approval_copy_away`;
    const noFn = await apply176();
    const madeNoFn = await made();
    await sql`ALTER FUNCTION ob1_approval_copy_away(text) RENAME TO ob1_approval_copy`;
    await sql`ALTER TABLE ticket_approvals RENAME TO ticket_approvals_away`;
    const noTable = await apply176();
    const madeNoTable = await made();
    await sql`ALTER TABLE ticket_approvals_away RENAME TO ticket_approvals`;
    assert(opBefore.outcome === "approved" && botBefore.outcome === "approved"
        && noFn.startsWith(`migration ${NUM} needs 174 (ob1_approval_copy); this schema lacks it`) && madeNoFn === "false"
        && noTable.startsWith(`migration ${NUM} needs 174 (ticket_approvals); this schema lacks it`) && madeNoTable === "false",
      `before the file an operator and a declared agent approve; without 174's ob1_approval_copy, or its table, the file is refused by name, nothing made (${noFn.slice(0, 80)} | ${noTable.slice(0, 80)})`);

    // Applied: the operator's approval stays live; the agent's, on text no record speaks for, is not live until the text is recorded.
    const applied = await apply176();
    type Row = { decider: { name: string }; live: boolean; not_live: string[] | null; text_class: string | null };
    const approvals = async () => ((await sql`SELECT ticket_approvals('SMD-9401') AS r`)[0].r as { approvals: Row[] }).approvals;
    const after = await approvals();
    const recorded = (await sql`SELECT record_ticket_text('SMD-9401', (${JSON.stringify([{ kind: "thought", ref: note }])}::text)::jsonb, p_actor => (${BOT}::text)::jsonb) AS r`)[0].r as Ans;
    const afterRecord = await approvals();
    const op = (rows: Row[]) => rows.find((a) => a.decider.name === "provenance-op")!, bot = (rows: Row[]) => rows.find((a) => a.decider.name === "provenance-bot")!;
    assert(applied === "applied" && op(after).live === true && op(after).text_class === null
        && bot(after).live === false && JSON.stringify(bot(after).not_live) === JSON.stringify(["untrusted_text"])
        && recorded.outcome === "recorded" && recorded.class?.class === "trusted" && bot(afterRecord).live === true,
      `applied: the operator's approval given before stays live, reading no class; the agent's reads not live (untrusted_text) until the text is recorded from the operator's note, then live (${JSON.stringify(bot(after).not_live)}, ${recorded.class?.class}, ${bot(afterRecord).live})`);

    // The grant carried: the role granted the claims group before the file holds the table's grants and records; board-sync's kind of role nothing.
    const held = async (role: string) => (await sql`SELECT has_table_privilege(${role}, 'ticket_text_provenance', 'SELECT') AS s, has_table_privilege(${role}, 'ticket_text_provenance', 'INSERT') AS i,
        has_table_privilege(${role}, 'ticket_text_provenance', 'UPDATE') AS u, has_table_privilege(${role}, 'ticket_text_provenance', 'DELETE') AS d`)[0] as Record<string, boolean>;
    const heldBefore = await held(ROLES[2]), heldClosed = await held(ROLES[3]);
    let carried = "";
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${ROLES[2]}`);
        carried = String(((await tx`SELECT record_ticket_text('SMD-9402', (${JSON.stringify([{ kind: "pr", ref: "1" }])}::text)::jsonb, p_actor => (${OP}::text)::jsonb) AS r`)[0] as { r: Ans }).r.outcome);
      });
    } catch (e) { carried = `raised: ${(e as Error).message.split("\n")[0]}`; }
    assert(heldBefore.s && heldBefore.i && heldBefore.u && !heldBefore.d && !heldClosed.s && !heldClosed.i && !heldClosed.u && carried === "recorded",
      `a role granted the claims group before the file holds SELECT, INSERT and UPDATE on ticket_text_provenance after it, not DELETE, and records; a role holding SELECT and UPDATE on work_claims alone holds nothing there (${JSON.stringify(heldBefore)} ${JSON.stringify(heldClosed)} ${carried})`);

    // An agent's approval sent while a record of the same ticket is uncommitted waits on the ticket's lock, then
    // approves: the record it waited for made the text trusted.
    await sql`SET statement_timeout = '10s'`;
    await sql`SELECT withdraw_ticket_text((SELECT id FROM ticket_text_provenance WHERE issue = 'SMD-9402' AND closed_at IS NULL), (${OP}::text)::jsonb)`;
    let waitedMs = -1;
    let late = null as Ans | null;
    await sqlA.begin(async (tx) => {
      const rec = (await tx`SELECT record_ticket_text('SMD-9402', (${JSON.stringify([{ kind: "thought", ref: note }])}::text)::jsonb, p_actor => (${BOT}::text)::jsonb) AS r`)[0].r as Ans;
      const t0 = Date.now();
      void approve(sql, BOT, "SMD-9402").then((r) => { late = r; waitedMs = Date.now() - t0; });
      await Bun.sleep(400);
      if (rec.outcome !== "recorded") throw new Error(`A's record: ${rec.outcome}`);
      // A commits as the callback returns; B's approval must still be waiting on the ticket's lock here.
      if (late !== null) throw new Error("the approval answered while the record's lock was held");
    });
    for (let i = 0; i < 100 && late === null; i++) await Bun.sleep(50);
    const lateAns = late as Ans | null;
    assert(lateAns?.outcome === "approved" && lateAns.provenance?.class === "trusted" && waitedMs >= 350,
      `an agent's approval sent while a record of the ticket is uncommitted waits for its lock (${waitedMs} ms), then approves the text the record made trusted (${lateAns?.outcome}, ${lateAns?.provenance?.class})`);

    // A role holding the capture, server and claims groups records (reading a thought's trust), reads and withdraws on
    // Postgres's own privileges; one without the claims group is refused naming the table.
    // Granted as the brain stands at the file: an object a later file adds to a group is skipped, as --grant skips it.
    const presentNow = new Set(((await sql.unsafe(grantPresenceSql(grantedObjects(["capture", "server", "claims"])))) as { name: string; present: boolean }[])
      .filter((r) => r.present).map((r) => r.name));
    for (const st of grantStatements(ROLES[0], { groups: ["capture", "server", "claims"], present: presentNow })) await sql.unsafe(st);
    for (const st of grantStatements(ROLES[1], { groups: ["capture", "server"], present: presentNow })) await sql.unsafe(st);
    const asRole = async (role: string, call: string, params: unknown[]) => {
      try {
        let out = "";
        await sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          out = JSON.stringify((await tx.unsafe(call, params))[0].r);
        });
        return out;
      } catch (e) { return `raised: ${(e as Error).message.split("\n")[0]}`; }
    };
    const src = JSON.stringify([{ kind: "thought", ref: note }]);
    const roleRecord = await asRole(ROLES[0], `SELECT record_ticket_text('SMD-9402', ($1::text)::jsonb, 'by the role', p_actor => ($2::text)::jsonb) AS r`, [src, OP]);
    const roleRead = await asRole(ROLES[0], `SELECT ticket_text_provenance('SMD-9402') AS r, $1::text AS x`, ["-"]);
    const rid = String((await sql`SELECT id::text FROM ticket_text_provenance WHERE issue = 'SMD-9402' AND writer_name = 'provenance-op' AND closed_at IS NULL`)[0]?.id ?? "");
    const roleWithdraw = await asRole(ROLES[0], `SELECT withdraw_ticket_text($1::uuid, ($2::text)::jsonb) AS r`, [rid, OP]);
    const noClaims = await asRole(ROLES[1], `SELECT record_ticket_text('SMD-9402', ($1::text)::jsonb, p_actor => ($2::text)::jsonb) AS r`, [src, OP]);
    assert(/"outcome":"recorded"/.test(roleRecord) && /"class":\{[^}]*"class":"trusted"/.test(roleRead) && /"outcome":"withdrawn"/.test(roleWithdraw)
        && /^raised: permission denied for table approval_deciders/.test(noClaims),
      `a role holding the capture, server and claims groups records, reads the class and withdraws; one without the claims group is refused at the first of the group's tables the call reads, 174's approval_deciders (${roleRecord.slice(0, 60)} | ${roleRead.slice(0, 60)} | ${noClaims.slice(0, 70)})`);

    // A re-apply keeps every row.
    const snap = async () => JSON.stringify(await sql`SELECT * FROM ticket_text_provenance ORDER BY seq`);
    const before = await snap();
    const again = await apply176();
    assert(again === "applied" && (await snap()) === before, `a re-apply keeps every record as it was (${again.slice(0, 80)})`);
  } catch (e) {
    assert(false, `[20dg] ran to its end (it threw: ${(e as Error).message.slice(0, 300)})`);
  } finally {
    for (const r of ROLES) await sql.unsafe(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN EXECUTE 'DROP OWNED BY ${r}'; EXECUTE 'DROP ROLE ${r}'; END IF; END $$`);
    await sql.close();
    await sqlA.close();
  }
}

console.log("\n[21] test-support's schema reset leaves nothing of Daemonic Brain's in public — every table, function and type a migration creates is on its drop lists (SMD-1749)");
{
  // The reset drops a hand-kept list, and a name a migration added without a
  // line there survives every section boundary: 034's table did until [20]
  // built a schema "without 034" and found it standing, and three functions
  // (024, 025, 026) did until SMD-1749's second review pass listed the
  // survivors on a fully applied brain. So the catalog is asked here, after a
  // reset of a full brain, and the next omission fails in this section rather
  // than in whichever section happens to need the object gone. Members of an
  // extension (pgvector and pg_trgm install into public) are excepted — by
  // pg_depend's (classid, objid), the pair that names an object, not objid
  // alone (third review pass).
  //
  // The sweep is asked of itself first: five objects of the kinds the drop
  // lists do not cover — a standalone composite type, a partitioned table, an
  // enum, a domain, a function — are planted beside Daemonic Brain's, and after
  // the reset each must be seen. A third pass found the first sweep blind to
  // exactly those: relkind 'c', 'p' and 'f' were outside its relation query,
  // and its type query excluded every composite, a table's row type and a
  // CREATE TYPE … AS alike. Then they are dropped by hand and the sweep must
  // come back empty. The brain is the full one [20] leaves.
  const sql = new SQL({ url: URL_, max: 1 });
  for (const ddl of [
    `CREATE TYPE ob1_probe_rowtype AS (a int)`,
    `CREATE TYPE ob1_probe_enum AS ENUM ('x')`,
    `CREATE DOMAIN ob1_probe_domain AS int`,
    `CREATE TABLE ob1_probe_part (k int) PARTITION BY RANGE (k)`,
    `CREATE FUNCTION ob1_probe_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
  ]) await sql.unsafe(ddl);
  await dropSchema(URL_);
  const notExt = (catalog: string, oid: string) => `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;
  // An extension's composite type records its membership on the TYPE, not on
  // the relation behind it, and a sequence behind an extension table's serial
  // or identity column records only an 'a' or 'i' dependency on that column —
  // so a relation is an extension's when it, its row type, or the table that
  // owns it is (fourth and fifth review passes; pgvector and pg_trgm ship
  // neither today, so this is for the next extension the test image gains).
  const notExtRel = `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.deptype = 'e' AND (
      (d.classid = 'pg_class'::regclass AND d.objid = c.oid)
      OR (d.classid = 'pg_type'::regclass AND d.objid = c.reltype)
      OR (d.classid = 'pg_class'::regclass AND d.objid = (SELECT a.refobjid FROM pg_depend a WHERE a.classid = 'pg_class'::regclass AND a.objid = c.oid AND a.deptype IN ('a','i') LIMIT 1))))`;
  const sweep = async () => ({
    // Every relation kind: tables, partitioned and foreign tables, views,
    // materialized views, sequences, and the relation a standalone composite
    // type is backed by.
    rels: ((await sql.unsafe(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p','f','v','m','S','c') AND ${notExtRel} ORDER BY 1`)) as { relname: string }[]).map((r) => r.relname),
    fns: ((await sql.unsafe(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND ${notExt("pg_proc", "p.oid")} ORDER BY 1`)) as { sig: string }[]).map((r) => r.sig),
    // The type kinds no relation backs: enums, domains, ranges, multiranges.
    types: ((await sql.unsafe(`SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype IN ('e','d','r','m') AND ${notExt("pg_type", "t.oid")} ORDER BY 1`)) as { typname: string }[]).map((r) => r.typname),
  });
  const planted = await sweep();
  assert(planted.rels.includes("ob1_probe_rowtype") && planted.rels.includes("ob1_probe_part") && planted.fns.includes("ob1_probe_fn()") && planted.types.includes("ob1_probe_enum") && planted.types.includes("ob1_probe_domain"),
    `the sweep sees what the reset does not drop — a composite type, a partitioned table, a function, an enum and a domain planted beside Daemonic Brain's objects (${[...planted.rels, ...planted.fns, ...planted.types].join(", ")})`);
  for (const ddl of [`DROP TABLE ob1_probe_part`, `DROP FUNCTION ob1_probe_fn()`, `DROP TYPE ob1_probe_rowtype`, `DROP TYPE ob1_probe_enum`, `DROP DOMAIN ob1_probe_domain`]) await sql.unsafe(ddl);
  // A survivor is Daemonic Brain's when some migration names it — then a line
  // is missing from test-support's lists and this section fails. One no
  // migration names is another suite's: a run against a kept database meets
  // whatever the last suite left there (CI's data-layer job gives this suite a
  // fresh database of its own, SMD-2219). Those are reported in the label and
  // do not fail the section, which is about the drop lists, not about the
  // neighbours (fifth review pass).
  const texts = await Promise.all(MIGRATIONS.map((f) => Bun.file(join(HERE, "migrations", f)).text()));
  const named = (name: string) => texts.some((t) => new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t));
  const split = (all: string[], base: (x: string) => string) => {
    const ours = all.filter((x) => named(base(x))), foreign = all.filter((x) => !named(base(x)));
    return { ours, note: foreign.length ? `; present but named by no migration, so another suite's: ${foreign.join(", ")}` : "" };
  };
  const left = await sweep();
  const rels = split(left.rels, (x) => x), fns = split(left.fns, (x) => x.slice(0, x.indexOf("("))), types = split(left.types, (x) => x);
  assert(rels.ours.length === 0, `no relation of Daemonic Brain's survives the reset (${rels.ours.join(", ") || "none"}${rels.note})`);
  assert(fns.ours.length === 0, `no function of Daemonic Brain's survives the reset (${fns.ours.join(", ") || "none"}${fns.note})`);
  assert(types.ours.length === 0, `no type of Daemonic Brain's survives the reset (${types.ours.join(", ") || "none"}${types.note})`);
  await sql.close();
  await applyMigrations(URL_, OPTS);
}

console.log("\n[22] --baseline and --force are retired: each is refused by name, on an empty database and over a schema with no ledger alike, changing nothing; a plain run and its dry run are refused over that schema too (SMD-3425), and --reapply brings it under the ledger, refusing first from a shell unlike the brain (SMD-3325)");
{
  await dropSchema(URL_);
  // One probe for the section: the ledger's names, or null with no ledger table (test-support's ledgerNames).
  const probe = new SQL({ url: URL_, max: 1 });
  const ledger = () => ledgerNames(probe);
  const retiredBaseline = /--baseline was retired \(SMD-3325\): it recorded every migration as applied without running one/;
  const retiredForce = /--force was retired with --baseline \(SMD-3325\)/;
  // An empty database: before SMD-3325 --baseline refused here and --force
  // recorded the ledger over nothing anyway (SMD-2237). Now each is refused by
  // name before the run reads anything, so no ledger is created.
  const empty = await migrate("--baseline");
  assert(empty.code === 2 && retiredBaseline.test(empty.out) && /On an empty database run the migrations plainly; to bring a schema with no ledger under the migrator, re-apply them with --reapply/.test(empty.out) && /Nothing was changed\./.test(empty.out) && !retiredForce.test(empty.out),
         `--baseline on an empty database is refused as retired, naming the plain run there and --reapply over a schema (exit ${empty.code})`);
  assert((await ledger()) === null, "…and creates no schema_migrations table");
  const forceAlone = await migrate("--force");
  assert(forceAlone.code === 2 && retiredForce.test(forceAlone.out) && !retiredBaseline.test(forceAlone.out) && (await ledger()) === null,
         `--force alone is refused as retired, not run as a plain run (exit ${forceAlone.code})`);
  const both = await migrate("--baseline", "--force");
  assert(both.code === 2 && retiredBaseline.test(both.out) && retiredForce.test(both.out) && (await ledger()) === null,
         `--baseline --force, which recorded every migration over an empty database, is refused naming both (exit ${both.code})`);

  // The schema --baseline was for: applied without the migrator, no ledger.
  // Still refused, still nothing written, whatever it is beside.
  await applyMigrations(URL_, OPTS);
  // ([7] refuses it beside --reapply.)
  const beside = [["--baseline", "--dry-run"], ["--baseline", "--grant", "tu_nobody"]] as const;
  for (const flags of beside) {
    const r = await migrate(...flags);
    assert(r.code === 2 && retiredBaseline.test(r.out) && (await ledger()) === null,
           `${flags.join(" ")} over a schema with no ledger is refused as retired, no ledger written (exit ${r.code})`);
  }
  // A plain run over that schema is refused too, its dry run with it (SMD-3425):
  // it would give each file its own transaction and check nothing first.
  // Nothing written, --reapply named; and over an empty ledger beside it, as a
  // --dry-run on an empty database leaves one (SMD-2291).
  for (const flags of [[], ["--dry-run"]] as const) {
    const r = await migrate(...flags);
    assert(r.code === 2 && /refused: public\.thoughts is here and the migration ledger records no migration \(no schema_migrations table\)/.test(r.out)
      && /cd db && bun migrate\.ts --url … --reapply/.test(r.out) && /Nothing was changed\./.test(r.out) && (await ledger()) === null,
      `${flags.length ? "--dry-run" : "a plain run"} over a schema with no ledger is refused naming --reapply, no ledger written (exit ${r.code})${r.code === 2 ? "" : `:\n${r.out}`}`);
  }
  await probe.unsafe("CREATE TABLE public.schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
  const overEmpty = await migrate();
  assert(overEmpty.code === 2 && /refused: public\.thoughts is here and the migration ledger records no migration \(schema_migrations holds none\)/.test(overEmpty.out) && (await ledger())?.length === 0,
    `a plain run over the schema beside an empty ledger is refused the same way, nothing recorded (exit ${overEmpty.code})`);
  await probe.unsafe("DROP TABLE public.schema_migrations");
  // The remedy the refusal and preflight name, over that schema with a thought
  // in it: --reapply. From a shell whose model is not the one ob1_config
  // records it refuses first and writes nothing — not even the ledger table,
  // which a live --reapply makes inside its transaction: an empty one left
  // behind reads to preflight as a ledger recording none (review pass 3). 006
  // would re-record the model, which a plain run does unasked (review pass 2).
  // Another tool's schema_migrations (Rails': a version, no sha256) on the
  // path is not this ledger: the run still makes public's inside its
  // transaction, so the refusal leaves none there either (review pass 4).
  await probe`INSERT INTO thoughts (content, metadata) VALUES ('written with no ledger', '{}'::jsonb)`;
  await probe.unsafe("DROP SCHEMA IF EXISTS tu_rails_22 CASCADE; CREATE SCHEMA tu_rails_22; CREATE TABLE tu_rails_22.schema_migrations (version text PRIMARY KEY)");
  let otherShell: { code: number; out: string };
  try {
    otherShell = await runMigrator(`${URL_}${URL_.includes("?") ? "&" : "?"}options=-csearch_path%3Dtu_rails_22%2Cpublic`, { ...MIGRATOR_ENV, OB1_EMBEDDING_MODEL: "other-embed" }, "--reapply");
  } finally {
    await probe.unsafe("DROP SCHEMA IF EXISTS tu_rails_22 CASCADE");
  }
  assert(otherShell.code === 2 && /this shell would re-record it as other-embed/.test(otherShell.out) && /Nothing was written\./.test(otherShell.out) && (await ledger()) === null,
         `--reapply over a schema with no ledger from a shell of another model, another tool's schema_migrations on the path, refuses up front, and no ledger table is left in public (exit ${otherShell.code})`);
  // From the brain's shell, with public off the connection's path (the brain
  // preflight reads off-path is told the same): every file again, in one
  // transaction, each recorded — in public, which the migrator puts first.
  const offPath = await runMigrator(`${URL_}${URL_.includes("?") ? "&" : "?"}options=-csearch_path%3Dnowhere`, MIGRATOR_ENV, "--reapply");
  const recorded = await ledger();
  assert(offPath.code === 0 && new RegExp(`applied ${MIGRATIONS.length}, skipped 0`).test(offPath.out) && /search_path: public put first for this run only \(it was nowhere\)/.test(offPath.out) && recorded?.length === MIGRATIONS.length,
         `--reapply over a schema with no ledger, public off the path, runs every file again in one transaction and records each in public (exit ${offPath.code}, ${recorded?.length ?? "no"} rows)${offPath.code === 0 ? "" : `:\n${offPath.out}`}`);
  assert(Number(((await probe`SELECT count(*)::int AS c FROM thoughts WHERE content = 'written with no ledger'`) as { c: number }[])[0].c) === 1, "…and the thought written before it is there once");
  const again = await migrate();
  assert(again.code === 0 && new RegExp(`applied 0, skipped ${MIGRATIONS.length}`).test(again.out), `…and the next plain run finds every file recorded (exit ${again.code})`);
  // The schema the guide built, older: the files through 007 applied bare, a
  // thought in it, no ledger. The same --reapply runs every file in order over
  // it, the first seven again, and the thought comes through (review pass 1:
  // only the whole-schema case was driven).
  await dropSchema(URL_);
  await applyMigrations(URL_, { ...OPTS, only: (f) => f < "008" });
  await probe`INSERT INTO thoughts (content, metadata) VALUES ('written before any ledger', '{}'::jsonb)`;
  const plainOlder = await migrate();
  assert(plainOlder.code === 2 && /refused: public\.thoughts is here/.test(plainOlder.out) && (await ledger()) === null,
    `a plain run over the schema through 007 with no ledger is refused, nothing written (exit ${plainOlder.code})`);
  const fromOlder = await migrate("--reapply");
  assert(fromOlder.code === 0 && new RegExp(`applied ${MIGRATIONS.length}, skipped 0`).test(fromOlder.out) && (await ledger())?.length === MIGRATIONS.length,
         `--reapply over the schema through 007 with no ledger applies every file and records each (exit ${fromOlder.code})${fromOlder.code === 0 ? "" : `:\n${fromOlder.out}`}`);
  const [{ c }] = (await probe`SELECT count(*)::int AS c FROM thoughts WHERE content = 'written before any ledger'`) as { c: number }[];
  assert(c === 1, `…and the thought written before it is there once (${c})`);
  await probe.close();

  // Leave the database clean and migrated, as the blocks before this one do.
  await dropSchema(URL_);
  await applyMigrations(URL_, OPTS);
}

console.log("\n[23] The migrator builds in public whatever the session's search_path puts first, and refuses, changing nothing, where the path reaches another brain or public cannot come first (SMD-2247)");
{
  // Every migration and the ledger are unqualified: they land in the path's
  // first schema and find the first table of a name. The migrator puts
  // public first on its own session, the rest of the path after it.
  const sep = URL_.includes("?") ? "&" : "?";
  const withPath = (path: string) => `${URL_}${sep}options=-csearch_path%3D${encodeURIComponent(path)}`;
  const admin = new SQL({ url: URL_, max: 1 });
  /** The schemas holding a relation of this name, in order. */
  const schemasOf = async (rel: string) =>
    ((await admin`SELECT n.nspname AS s FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = ${rel} ORDER BY 1`) as { s: string }[]).map((r) => r.s).join(", ");
  const current = new RegExp(`applied 0, skipped ${MIGRATIONS.length}`);
  try {
    // A path naming no schema: the ledger's CREATE failed with 3F000.
    await dropSchema(URL_);
    const nowhere = await runMigrator(withPath("nowhere"), MIGRATOR_ENV);
    assert(nowhere.code === 0 && /search_path: public put first for this run only \(it was nowhere\); the server's connection keeps its own path/.test(nowhere.out) && new RegExp(`applied ${MIGRATIONS.length}, skipped 0`).test(nowhere.out),
           `a path naming no schema: public is put first for the run, the run says so and that the server keeps its own path, and every migration applies (exit ${nowhere.code})`);
    assert((await schemasOf("schema_migrations")) === "public" && (await schemasOf("thoughts")) === "public",
           "…with the ledger and thoughts in public");
    const plain = await migrate();
    assert(plain.code === 0 && !/search_path: public put first/.test(plain.out),
           `…and a run whose path has public first changes nothing and says nothing of it (exit ${plain.code})`);

    // A schema ahead of public — the default path's "$user" when a schema is
    // named for the role, or a connection string's — holding another tool's
    // thoughts: 001's CREATE TABLE IF NOT EXISTS thoughts found that table and
    // the build failed on it; with the schema empty, the build went there.
    await dropSchema(URL_);
    await admin.unsafe("DROP SCHEMA IF EXISTS tu_ahead CASCADE; CREATE SCHEMA tu_ahead; CREATE TABLE tu_ahead.thoughts (id int)");
    const ahead = await runMigrator(withPath("tu_ahead,public"), MIGRATOR_ENV);
    const [{ embedding, aheadRels }] = (await admin`
      SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.thoughts') AND attname = 'embedding') AS embedding,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'tu_ahead') AS "aheadRels"`) as { embedding: boolean; aheadRels: number }[];
    assert(ahead.code === 0 && /public put first for this run only \(it was tu_ahead,public\)/.test(ahead.out) && embedding && aheadRels === 1,
           `another schema's thoughts first on the path: the brain is built in public, and that schema keeps its one table (exit ${ahead.code}, ${aheadRels} relation(s) in tu_ahead)`);
    // --grant's statements are unqualified too: under that path they named
    // tu_ahead's thoughts, and the check after them failed the grant.
    await admin.unsafe("DROP ROLE IF EXISTS tu_granted; CREATE ROLE tu_granted");
    let granted: { code: number; out: string };
    let held = false;
    try {
      granted = await runMigrator(withPath("tu_ahead,public"), MIGRATOR_ENV, "--grant", "tu_granted");
      held = ((await admin`SELECT has_table_privilege('tu_granted', 'public.thoughts', 'SELECT') AS held`) as { held: boolean }[])[0].held;
    } finally {
      await admin.unsafe("DROP OWNED BY tu_granted; DROP ROLE IF EXISTS tu_granted");
    }
    assert(granted.code === 0 && held,
           `…and --grant under that path grants on public's objects (exit ${granted.code}: ${granted.out.split("\n").find((l) => /failed|not granted/.test(l))?.trim() ?? "granted"})`);

    // An extension in a schema of its own, reached through the path alone —
    // Supabase's `extensions`: the path after public is kept, so 011 finds
    // pg_trgm's functions and operator class there.
    await dropSchema(URL_);
    await admin.unsafe("DROP SCHEMA IF EXISTS tu_ahead CASCADE; DROP EXTENSION IF EXISTS pg_trgm CASCADE; DROP SCHEMA IF EXISTS tu_ext CASCADE; CREATE SCHEMA tu_ext; CREATE EXTENSION pg_trgm SCHEMA tu_ext");
    let extRun: { code: number; out: string };
    try {
      extRun = await runMigrator(withPath("tu_ext"), MIGRATOR_ENV);
    } finally {
      await admin.unsafe("DROP EXTENSION IF EXISTS pg_trgm CASCADE; DROP SCHEMA IF EXISTS tu_ext CASCADE; CREATE EXTENSION IF NOT EXISTS pg_trgm");
    }
    assert(extRun.code === 0 && /public put first for this run only \(it was tu_ext\)/.test(extRun.out) && new RegExp(`applied ${MIGRATIONS.length}, skipped 0`).test(extRun.out),
           `an extension's schema first on the path: public goes ahead of it and it stays on, so every migration applies (exit ${extRun.code}: ${extRun.out.split("\n").find((l) => /FAILED/.test(l))?.trim() ?? "no failure"})`);

    // A brain in another schema, public empty — as the old migrator left one
    // under a path that put another schema first; here, the brain built in
    // public and the schema renamed. Building on would start a second brain.
    // Built as a first run often goes: a --dry-run, whose empty ledger in
    // public is no brain in another schema, then the plain run.
    await dropSchema(URL_);
    const dryFirst = await migrate("--dry-run");
    const built = await migrate();
    assert(dryFirst.code === 0 && built.code === 0 && new RegExp(`applied ${MIGRATIONS.length}, skipped 0`).test(built.out),
           `a --dry-run then a plain run on a fresh database builds the brain in public (exit ${dryFirst.code}, ${built.code})`);
    // With the brain in public, another schema's ledger of this shape on the
    // path is not a brain to refuse over: the run goes on in public.
    await admin.unsafe("DROP SCHEMA IF EXISTS tu_copy CASCADE; CREATE SCHEMA tu_copy; CREATE TABLE tu_copy.schema_migrations (name text PRIMARY KEY, sha256 text)");
    const alongside = await runMigrator(withPath("tu_copy,public"), MIGRATOR_ENV);
    await admin.unsafe("DROP SCHEMA tu_copy CASCADE");
    assert(alongside.code === 0 && current.test(alongside.out),
           `…while with the brain in public, another schema's ledger of this shape on the path refuses nothing (exit ${alongside.code})`);
    await admin.unsafe("DROP SCHEMA IF EXISTS tu_brain CASCADE; DROP SCHEMA IF EXISTS tu_rails CASCADE; ALTER SCHEMA public RENAME TO tu_brain; CREATE SCHEMA public");
    try {
      const second = await runMigrator(withPath("tu_brain,public"), MIGRATOR_ENV);
      assert(second.code === 2 && /Refused: this connection's search_path reaches a brain in schema "tu_brain" — this migrator's ledger — and public holds no brain of its own \(a ledger beside thoughts\)/.test(second.out)
               && /take "tu_brain" off this connection's search_path/.test(second.out) && /a move by hand, as the owner of both schemas, minding whatever else public holds\. Nothing was changed\./.test(second.out)
               && !/ALTER SCHEMA/.test(second.out) && (await schemasOf("schema_migrations")) === "tu_brain",
             `a brain in another schema on the path, none in public: refused in words — take it off the path, or move it by hand — no statement printed, and nothing created in public (exit ${second.code})`);
      // A thoughts in public with no ledger of this migrator's is no brain
      // there: refused alike.
      await admin.unsafe("CREATE TABLE public.thoughts (id int)");
      const halfPublic = await runMigrator(withPath("tu_brain,public"), MIGRATOR_ENV);
      await admin.unsafe("DROP TABLE public.thoughts");
      assert(halfPublic.code === 2 && /reaches a brain in schema "tu_brain"/.test(halfPublic.out),
             `…and refused alike where public holds a thoughts but no ledger of this migrator's (exit ${halfPublic.code})`);
      // Behind another tool's ledger earlier on the path (Rails': a version
      // column, no sha256), and behind an empty public first: every schema
      // on the path is read, not the first ledger a name resolves to.
      await admin.unsafe("CREATE SCHEMA tu_rails; CREATE TABLE tu_rails.schema_migrations (version varchar PRIMARY KEY)");
      const hidden = await runMigrator(withPath("tu_rails,tu_brain,public"), MIGRATOR_ENV);
      const behind = await runMigrator(withPath("public,tu_brain"), MIGRATOR_ENV);
      assert(hidden.code === 2 && behind.code === 2 && [hidden, behind].every((r) => /reaches a brain in schema "tu_brain"/.test(r.out))
               && (await schemasOf("schema_migrations")) === "tu_brain, tu_rails",
             `…behind another tool's ledger first on the path, and behind an empty public first, refused alike (exit ${hidden.code}, ${behind.code})`);
      // An empty ledger in public — what --dry-run leaves (SMD-2291), here
      // under a path that does not reach the brain — is no brain there: the
      // next run over the brain's path still refuses.
      const dry = await migrate("--dry-run");
      const emptyLedger = await runMigrator(withPath("tu_brain,public"), MIGRATOR_ENV);
      assert(dry.code === 0 && (await schemasOf("schema_migrations")) === "public, tu_brain, tu_rails" && emptyLedger.code === 2 && /reaches a brain in schema "tu_brain"/.test(emptyLedger.out),
             `…and still refused over the empty ledger a --dry-run left in public (exit ${dry.code}, ${emptyLedger.code})`);
      // --grant grants on public's objects: refused alike, in its own words.
      await admin.unsafe("DROP ROLE IF EXISTS tu_granted; CREATE ROLE tu_granted");
      let grantRefused: { code: number; out: string };
      try {
        grantRefused = await runMigrator(withPath("tu_brain,public"), MIGRATOR_ENV, "--grant", "tu_granted");
      } finally {
        await admin.unsafe("DROP OWNED BY tu_granted; DROP ROLE IF EXISTS tu_granted");
      }
      assert(grantRefused.code === 2 && /--grant grants on the brain's objects in public, and there are none there/.test(grantRefused.out) && !/second brain/.test(grantRefused.out),
             `…and --grant is refused there, in its own words (exit ${grantRefused.code})`);
      // The brain in the role's own schema, reached through the default
      // path's "$user": the refusal says so, since the path does not spell it.
      const [{ me }] = (await admin`SELECT current_user AS me`) as { me: string }[];
      await admin.unsafe(`ALTER SCHEMA tu_brain RENAME TO ${quoteIdent(me)}`);
      let viaUser: { code: number; out: string };
      try {
        viaUser = await migrate();
      } finally {
        await admin.unsafe(`ALTER SCHEMA ${quoteIdent(me)} RENAME TO tu_brain`);
      }
      assert(viaUser.code === 2 && viaUser.out.includes(`reaches a brain in schema ${quoteIdent(me)} (the path's "$user")`),
             `…and a brain in the role's own schema, under the default path, is named as the path's "$user" (exit ${viaUser.code})`);
    } finally {
      // The brain back as public, the empty one gone.
      await admin.unsafe(`DO $r$ BEGIN
        IF to_regnamespace('tu_brain') IS NOT NULL THEN EXECUTE 'DROP SCHEMA public CASCADE'; EXECUTE 'ALTER SCHEMA tu_brain RENAME TO public'; END IF;
        EXECUTE 'DROP SCHEMA IF EXISTS tu_rails CASCADE';
      END $r$`);
    }

    // Another tool's ledger beside an app's thoughts is not a brain — Rails'
    // version, and a name beside it but no sha256: the build goes to public
    // beside them.
    await dropSchema(URL_);
    await admin.unsafe("CREATE SCHEMA tu_rails; CREATE TABLE tu_rails.schema_migrations (version varchar PRIMARY KEY, name text); CREATE TABLE tu_rails.thoughts (id int)");
    const tool = await runMigrator(withPath("tu_rails,public"), MIGRATOR_ENV);
    assert(tool.code === 0 && (await schemasOf("schema_migrations")) === "public, tu_rails" && (await schemasOf("thoughts")) === "public, tu_rails",
           `another tool's ledger — a name column, no sha256 — beside an app's thoughts is no brain: it is left alone, and the brain is built in public (exit ${tool.code})`);

    // No schema public: nothing can put it first.
    await dropSchema(URL_);
    await admin.unsafe("DROP SCHEMA IF EXISTS tu_rails CASCADE; DROP ROLE IF EXISTS tu_granted; CREATE ROLE tu_granted; ALTER SCHEMA public RENAME TO tu_public_away");
    let noPublic: { code: number; out: string };
    let noPublicGrant: { code: number; out: string };
    try {
      noPublic = await migrate();
      noPublicGrant = await migrate("--grant", "tu_granted");
    } finally {
      await admin.unsafe("ALTER SCHEMA tu_public_away RENAME TO public; DROP OWNED BY tu_granted; DROP ROLE IF EXISTS tu_granted");
    }
    assert(noPublic.code === 2 && /Refused: this database has no schema named public/.test(noPublic.out) && /CREATE SCHEMA public;  as the database's owner, then run again\. Nothing was changed\./.test(noPublic.out)
             && (await schemasOf("schema_migrations")) === "",
           `no schema public: refused, naming CREATE SCHEMA public, and no ledger created anywhere (exit ${noPublic.code})`);
    assert(noPublicGrant.code === 2 && /no schema named public, where --grant grants on the brain's objects, so there are none to grant on/.test(noPublicGrant.out)
             && /CREATE SCHEMA public;  as the database's owner, apply the migrations, then run --grant\./.test(noPublicGrant.out),
           `…and --grant there is refused in its own words: create public and apply the migrations first (exit ${noPublicGrant.code})`);

    // A role without USAGE on public, which Postgres leaves off its path. The
    // printed GRANT, run as printed, lets it build in public: its first files
    // apply there (the migrations that create extensions still need the
    // database's owner, as the refusal says).
    const asNoUsage = URL_.replace(/\/\/[^@]*@/, "//tu_nousage:nousage@");
    let noUsage: { code: number; out: string };
    let granted2: { code: number; out: string } | undefined;
    let noUsageGrant: { code: number; out: string } | undefined;
    let noUsageLedger = "", grantedLedger = "";
    try {
      await admin.unsafe("DROP ROLE IF EXISTS tu_nousage; CREATE ROLE tu_nousage LOGIN PASSWORD 'nousage'; DROP ROLE IF EXISTS tu_granted; CREATE ROLE tu_granted; REVOKE USAGE ON SCHEMA public FROM PUBLIC");
      noUsage = await runMigrator(asNoUsage, MIGRATOR_ENV);
      noUsageGrant = await runMigrator(asNoUsage, MIGRATOR_ENV, "--grant", "tu_granted");
      noUsageLedger = await schemasOf("schema_migrations");
      const printed = /GRANT USAGE, CREATE ON SCHEMA public TO \S+;/.exec(noUsage.out)?.[0];
      if (printed) {
        await admin.unsafe(printed);
        granted2 = await runMigrator(asNoUsage, MIGRATOR_ENV);
        grantedLedger = await schemasOf("schema_migrations");
      }
    } finally {
      await admin.unsafe("GRANT USAGE ON SCHEMA public TO PUBLIC; DROP OWNED BY tu_nousage; DROP ROLE IF EXISTS tu_nousage; DROP OWNED BY tu_granted; DROP ROLE IF EXISTS tu_granted");
    }
    assert(noUsage.code === 2 && /Refused: role tu_nousage has no USAGE on schema public/.test(noUsage.out) && /Run the migrator as the database's owner, postgres, or a role that is a member of it\./.test(noUsage.out)
             && /GRANT USAGE, CREATE ON SCHEMA public TO tu_nousage;/.test(noUsage.out) && /001's vector needs a superuser unless it is installed, and 011's pg_trgm needs CREATE on the database, which its owner has;\n {2}096's pg_stat_statements needs a superuser too, and is left out without one\./.test(noUsage.out)
             && noUsageLedger === "",
           `a role without USAGE on public: refused, naming the database's owner, the GRANT and what each extension needs, and no ledger created anywhere (exit ${noUsage.code})`);
    assert(!!noUsageGrant && noUsageGrant.code === 2 && /Run --grant as the objects' owner — the role that ran the migrations — or a superuser\./.test(noUsageGrant.out) && !/GRANT USAGE, CREATE/.test(noUsageGrant.out),
           `…and --grant as that role is refused in its own words: run it as the objects' owner (exit ${noUsageGrant?.code})`);
    // Exit 0 and no FAILED line: 096 met pg_stat_statements an earlier superuser run left confined here, and failed this run (SMD-1849 PR 3b review pass 2), which a check of 001 alone passed.
    assert(!!granted2 && granted2.code === 0 && !/Refused|FAILED/.test(granted2.out) && /001_\S+\s+applied/.test(granted2.out) && grantedLedger === "public",
           `…and the GRANT, run as printed, puts public back on the role's path, and it builds there (${granted2 ? granted2.out.split("\n").find((l) => /FAILED|Refused/.test(l))?.trim() ?? "no failure line" : "no GRANT printed"})`);
  } finally {
    await admin.unsafe("DROP SCHEMA IF EXISTS tu_ahead CASCADE; DROP SCHEMA IF EXISTS tu_brain CASCADE; DROP SCHEMA IF EXISTS tu_rails CASCADE");
    await admin.close();
  }
  // Leave the database clean and migrated, as the blocks before this one do.
  await dropSchema(URL_);
  await applyMigrations(URL_, OPTS);
}

console.log("\n[24] --reapply on a brain holding rows a later migration's rule admits — a judged relation, an own subject, a settled part, a literal search and a set of two subjects: an earlier file's narrower CHECK or unique index is left to the file that decides it last, said beside its line; every row stands, both CHECKs stand validated as they were and 111's index stays dropped (SMD-3149)");
{
  // The schema is whole here ([23] leaves it migrated). 064, 084 and 111 each add the lineage kind CHECK with the
  // kinds they knew, and 059 the search arms it knew; 111 makes the index that held one standing subject a
  // thought, which 130 drops. Run again as written, each refuses the rows below.
  const sql = new SQL({ url: URL_, max: 1 });
  try {
    const thought = async (content: string) => String((await sql`INSERT INTO thoughts (content, content_fingerprint) VALUES (${content}, content_fingerprint_of(${content})) RETURNING id`)[0].id);
    const fp = async (id: string) => String((await sql`SELECT content_fingerprint_of(content) AS f FROM thoughts WHERE id = ${id}::uuid`)[0].f);
    const O = await thought("reapply 24: the importer ships on Friday");
    const N = await thought("reapply 24: the importer shipped on Thursday");
    await sql`SELECT ob1_record_derivation('relation', gen_random_uuid(), ARRAY[${O}::uuid, ${N}::uuid], ARRAY['x', 'y'], 'consolidate:stub@p24', '{"deterministic": false}'::jsonb)`;
    await sql`SELECT ob1_record_derivation('subject', gen_random_uuid(), ARRAY[${O}::uuid], ARRAY['x'], 'subject:stub@p24', '{"deterministic": true}'::jsonb)`;
    await sql`SELECT record_settled_part(${O}::uuid, ${N}::uuid, 'older', 'the importer ships on Friday', 'the importer shipped on Thursday', 'updates', 'the later note reports it done', 'consolidate:stub@p24', ${await fp(O)}, ${await fp(N)}, '{"deterministic": false}'::jsonb)`;
    await sql`INSERT INTO query_log (kind, tool, arm, query) VALUES ('search', 'search', 'literal', 'reapply 24: a literal search')`;
    const S = await thought("reapply 24: a session on two tickets");
    await sql`SELECT record_thought_subjects(${S}::uuid, ARRAY['ticket:XYZ-1', 'ticket:XYZ-2']::text[], 'model', 'subject:stub@p24set', NULL::uuid, ${await fp(S)}::text, NULL::jsonb)`;
    const rows = async () => JSON.stringify((await sql`
      SELECT (SELECT count(*)::int FROM derivations WHERE artifact_kind = 'relation') AS relation,
             (SELECT count(*)::int FROM derivations WHERE artifact_kind = 'subject' AND produced_by = 'subject:stub@p24') AS subject,
             (SELECT count(*)::int FROM derivations WHERE artifact_kind = 'part') AS part,
             (SELECT count(*)::int FROM query_log WHERE arm = 'literal') AS literal,
             (SELECT count(*)::int FROM thought_facets WHERE thought_id = ${S}::uuid AND kind = 'subject' AND valid_until IS NULL) AS "setOf"`)[0]);
    const subjectIndexes = async () => ((await sql`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'thought_facets_subject_%uniq' ORDER BY 1`) as { indexname: string }[]).map((r) => r.indexname).join(", ");
    const checks = async () => JSON.stringify(await sql`
      SELECT conname, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conname IN ('derivations_artifact_kind_check', 'query_log_arm_check') ORDER BY conname`);
    const rowsBefore = await rows(), checksBefore = await checks();
    const indexesBefore = await subjectIndexes();
    assert(rowsBefore === '{"relation":1,"subject":1,"part":1,"literal":1,"setOf":2}', `the brain holds one row of each later kind and a set of two subjects before the re-run (${rowsBefore})`);

    const run = await migrate("--reapply");
    // Applied or re-applied: test-support's applyMigrations, which built this schema, records nothing in the ledger.
    const ran = run.out.split("\n").filter((l) => /^ {2}✓ {2}\d{3}_\S+\.sql {2}(?:re-)?applied$/.test(l)).length;
    assert(run.code === 0 && ran === MIGRATIONS.length, `--reapply exits 0 over them, every migration run again (${ran} of ${MIGRATIONS.length}) ${shown(run)}`);
    const kindLines = run.out.split("\n").filter((l) => /^ {2}· {2}derivations_artifact_kind_check is left to \d{3}_\S+\.sql, which decides it last: this file's ADD and VALIDATE did not run$/.test(l));
    const armLines = run.out.split("\n").filter((l) => /^ {2}· {2}query_log_arm_check is left to \d{3}_\S+\.sql, which decides it last: this file's ADD did not run$/.test(l));
    const indexLines = run.out.split("\n").filter((l) => /^ {2}· {2}thought_facets_subject_active_uniq is left to \d{3}_\S+\.sql, which decides it last: this file's CREATE UNIQUE INDEX did not run$/.test(l));
    assert(kindLines.length >= 3 && armLines.length >= 1 && indexLines.length === 1,
           `the run says which files' narrower rules it left to the file that decides each last: ${kindLines.length} of the lineage kinds (064, 084 and 111 at least), ${armLines.length} of the search arms (059 at least), ${indexLines.length} of the one-subject index (111's)`);
    const rowsAfter = await rows();
    assert(rowsAfter === rowsBefore, `every row stands after it (${rowsAfter})`);
    const indexesAfter = await subjectIndexes();
    assert(indexesAfter === indexesBefore && indexesAfter === "thought_facets_subject_key_uniq", `111's one-subject index stays dropped and 130's stands (${indexesAfter})`);
    const checksAfter = await checks();
    assert(checksAfter === checksBefore && (JSON.parse(checksAfter) as { convalidated: boolean }[]).every((c) => c.convalidated) && /'part'/.test(checksAfter) && /'literal'/.test(checksAfter),
           `both CHECKs stand validated with every kind and arm, as before the run${checksAfter === checksBefore ? "" : `: ${checksAfter}`}`);

    // --dry-run says the same of each file, as what would not run.
    const dry = await migrate("--reapply", "--dry-run");
    const dryLines = dry.out.split("\n").filter((l) => /^ {2}· {2}\w+ is left to \d{3}_\S+\.sql, which decides it last: this file's .+ would not run$/.test(l));
    const liveLines = run.out.split("\n").filter((l) => /^ {2}· {2}\w+ is left to /.test(l));
    assert(dry.code === 0 && dryLines.length === liveLines.length && dryLines.join("\n") === liveLines.join("\n").replace(/did not run$/gm, "would not run"),
           `--reapply --dry-run names the same ${liveLines.length} statements as what would not run ${shown(dry)}`);

    // A constraint left out for a later file that then does not add it: the reader cannot see a guard that does
    // not fire, so the migrator looks before it commits. The tree's files copied, one more after them.
    const copy = mkdtempSync(join(tmpdir(), "ob1-upgrade-migrations-"));
    try {
      cpSync(join(HERE, "migrations"), copy, { recursive: true });
      writeFileSync(join(copy, "999_guarded_arm.sql"),
        "DO $g$\nBEGIN\n  IF false THEN\n    ALTER TABLE query_log ADD CONSTRAINT query_log_arm_check CHECK (arm IS NULL);\n  END IF;\nEND\n$g$;\n");
      const short = await runMigrator(URL_, { ...MIGRATOR_ENV, OB1_TEST_MIGRATIONS_DIR: copy }, "--reapply");
      const ledger999 = (await sql`SELECT count(*)::int AS c FROM schema_migrations WHERE name LIKE '999%'`)[0].c as number;
      assert(short.code === 1 && /--reapply {2}FAILED: the re-run would end without query_log_arm_check on query_log \(left to 999_guarded_arm\.sql\)/.test(short.out) && /it rolled back/.test(short.out)
               && /Nothing here is yours to fix/.test(short.out) && !/Fix the cause and run --reapply again/.test(short.out)
               && (await checks()) === checksBefore && ledger999 === 0,
             `a re-run that would end without a constraint it left out fails, naming it and the file it was left to, says it is not the operator's to fix, and rolls back: both CHECKs as they were, the file not recorded (exit ${short.code}, ${ledger999} recorded)`);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  } finally {
    await sql.close();
  }

  // What is struck, read narrowly: a statement of the file's own that adds or validates a CHECK a later file defines
  // again, or makes a unique index a later file's own statement drops.
  const A = "ALTER TABLE t ADD CONSTRAINT t_kind_check CHECK (kind IN ('a', 'b;c')) NOT VALID;";
  const V = "ALTER TABLE t VALIDATE CONSTRAINT t_kind_check;";
  const LATER = "ALTER TABLE t ADD CONSTRAINT t_kind_check CHECK (kind IN ('a', 'b;c', 'd'));\n";
  const IX = "CREATE UNIQUE INDEX IF NOT EXISTS t_one_uniq\n  ON t (kind)\n  WHERE kind <> 'x;y';";
  const struck = (first: string, second = LATER) => {
    const got = supersededStatements([{ name: "001_a.sql", sql: first }, { name: "002_b.sql", sql: second }]);
    return { first: got.get("001_a.sql") ?? null, second: got.get("002_b.sql") ?? null };
  };
  const plain = struck(`CREATE TABLE IF NOT EXISTS t (kind text);\n-- the list\n${A}\n${V}\nSELECT 1;\n`);
  assert(plain.first !== null && plain.second === null && plain.first.left.map((l) => `${l.action} ${l.table}.${l.name} by ${l.by}`).join("; ") === "ADD t.t_kind_check by 002_b.sql; VALIDATE t.t_kind_check by 002_b.sql"
           && plain.first.sql === `CREATE TABLE IF NOT EXISTS t (kind text);\n-- the list\n${" ".repeat(A.length)}\n${" ".repeat(V.length)}\nSELECT 1;\n`,
         "an earlier file's ADD and VALIDATE of a CHECK a later file defines are blanked in place, a `;` in a literal not ending the statement, every other line as it was; the last definer is whole");
  const untouched: [string, string, string?][] = [
    ["the one file that defines it", `${A}\n${V}\n`, "SELECT 1;\n"],
    ["a later file that names it only in a comment", `${A}\n`, `-- ${LATER}SELECT 1;\n`],
    ["a later file that names it only in a string literal", `${A}\n`, "COMMENT ON TABLE t IS 'to widen it: ALTER TABLE t ADD CONSTRAINT t_kind_check CHECK (…)';\n"],
    ["a later file that adds a constraint of that name to another table", `${A}\n`, "ALTER TABLE u ADD CONSTRAINT t_kind_check CHECK (kind <> '');\n"],
    ["an ADD inside a DO block, which guards itself", `DO $x$\nBEGIN\n  ${A}\nEND\n$x$;\n`],
    ["an ALTER that does more than add the CHECK", "ALTER TABLE t ADD COLUMN IF NOT EXISTS kind text, ADD CONSTRAINT t_kind_check CHECK (kind IN ('a'));\n"],
    ["two actions after the CHECK", "ALTER TABLE t ADD CONSTRAINT t_kind_check CHECK (kind IN ('a')), ADD CONSTRAINT t_other CHECK (kind <> '');\n"],
    ["a constraint that is not a CHECK", "ALTER TABLE t ADD CONSTRAINT t_kind_check FOREIGN KEY (kind) REFERENCES k (kind);\n"],
    ["a unique index no later file drops", `${IX}\n`, "SELECT 1;\n"],
    ["a unique index a later file drops only inside a block, which guards itself", `${IX}\n`, "DO $x$\nBEGIN\n  DROP INDEX t_one_uniq;\nEND\n$x$;\n"],
    ["an index that is not unique", "CREATE INDEX IF NOT EXISTS t_one_uniq ON t (kind);\n", "DROP INDEX IF EXISTS t_one_uniq;\n"],
  ];
  const droppedLater = struck(`${IX}\nSELECT 1;\n`, "CREATE UNIQUE INDEX IF NOT EXISTS t_two_uniq ON t (kind, other);\nDROP INDEX IF EXISTS t_one_uniq;\n");
  assert(droppedLater.first !== null && droppedLater.second === null && droppedLater.first.left.map((l) => `${l.action} ${l.table}.${l.name} by ${l.by}`).join("; ") === "CREATE UNIQUE INDEX t.t_one_uniq by 002_b.sql"
           && droppedLater.first.sql === `${IX.replace(/[^\n]/g, " ")}\nSELECT 1;\n`,
         "an earlier file's unique index a later file's own statement drops is blanked in place, across its lines; the later file is whole");
  const wronglyStruck = untouched.filter(([, first, second]) => struck(first, second).first !== null).map(([what]) => what);
  assert(wronglyStruck.length === 0, `nothing else is struck: ${untouched.map(([what]) => what).join("; ")}${wronglyStruck.length ? ` — struck: ${wronglyStruck.join("; ")}` : ""}`);
  const guardedLater = struck(`${A}\n`, `DO $x$\nBEGIN\n  IF true THEN\n    ${LATER.trim()}\n  END IF;\nEND\n$x$;\n`);
  assert(guardedLater.first !== null && guardedLater.first.left.length === 1, "a later file that adds the CHECK inside a block still defines it last: the earlier file's ADD is left to it");

  // A comment on a struck rule goes with it, in its file and in any before the file that decides the rule last.
  const CC = "COMMENT ON CONSTRAINT t_kind_check ON t IS 'the kinds; a list';";
  const CI = "COMMENT ON INDEX t_one_uniq IS 'one a kind';";
  const three = supersededStatements([
    { name: "001_a.sql", sql: `${CC}\n${A}\n${CC}\n${IX}\n${CI}\n` },
    { name: "002_b.sql", sql: `${CC}\n${CI}\nSELECT 1;\n` },
    { name: "003_c.sql", sql: `${LATER}${CC}\nDROP INDEX IF EXISTS t_one_uniq;\n` },
    { name: "004_d.sql", sql: `${CC}\n` },
  ]);
  const leftOf = (name: string) => (three.get(name)?.left ?? []).map((l) => `${l.action} ${l.table}.${l.name} by ${l.by}`).join("; ");
  assert(leftOf("001_a.sql") === "COMMENT t.t_kind_check by 003_c.sql; ADD t.t_kind_check by 003_c.sql; COMMENT t.t_kind_check by 003_c.sql; CREATE UNIQUE INDEX t.t_one_uniq by 003_c.sql; COMMENT t.t_one_uniq by 003_c.sql"
           && leftOf("002_b.sql") === "COMMENT t.t_kind_check by 003_c.sql; COMMENT t.t_one_uniq by 003_c.sql" && !three.has("003_c.sql") && !three.has("004_d.sql")
           && three.get("002_b.sql")!.sql === `${" ".repeat(CC.length)}\n${" ".repeat(CI.length)}\nSELECT 1;\n`,
         `a COMMENT on a struck constraint or index is left out with it, in its file and in one before the file that decides it last, and stands in that file and after (${leftOf("001_a.sql")} | ${leftOf("002_b.sql")})`);
  const lone = struck(`${A}\n${CC}\n${IX}\n${CI}\n`, "SELECT 1;\n");
  assert(lone.first === null, "a COMMENT on a constraint or index nothing later redefines or drops stands");

  // Leave the database clean and migrated, as the blocks before this one do.
  await dropSchema(URL_);
  await applyMigrations(URL_, OPTS);
}

report();
