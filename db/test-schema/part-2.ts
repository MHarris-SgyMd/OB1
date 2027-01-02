/**
 * part-2.ts — db/test-schema.ts's sections [44]–[59] (SMD-4732).
 *
 * db/test-schema.ts runs the parts in order, each on a database of its own, and reports one total;
 * `./with-postgres.sh bun test-schema/part-2.ts` from db/ runs this part alone and reports it as its own variant.
 * Its database is partBrain()'s: every migration applied once, as [1] leaves one.
 * support.ts has the helpers the sections share.
 */

import { openBrain } from "../suite-database.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { EMBEDDING_DIM, EMBEDDING_MODEL } from "../config.mjs";
import {
  grantPresenceSql, grantStatements, grantVerifySql, mergedGrants, grantedFunctions, grantedObjects,
  grantedSequences, grantedTables, grantedViews, RETIRED_GRANT_GROUPS, ROLE_GRANT_GROUPS, ROLE_GRANTS,
} from "../grants.mjs";
import {
  UPDATE_THOUGHT_SIGNATURE, SEARCH_THOUGHTS_CURRENT_SIGNATURE, SEARCH_THOUGHTS_HYBRID_SIGNATURE,
} from "../plan-config.mjs";
import { supabaseIsmsIn } from "../sql-rules.mjs";
import { join } from "node:path";
import {
  COLUMN_COMMENT_SQL, communitySchemaFiles, CONTRIB_DIR, CONTRIB_SCHEMA_FILES, FUNCTION_COMMENT_SQL, ISO_RE,
  SCHEMAS_DIR, seededRandom, TABLE_COMMENT_SQL,
} from "../test-support.ts";
import {
  BLOCKED_WEIGHT, DEFAULT_OPTIONS, DONE_WEIGHT, FUZZY_FLOOR, LIFECYCLE_FILTERS, LIFECYCLE_TYPES, dependencyCaveat,
  coverage as graphCoverage, lifecycleCaveat, neighbourhood, parseArgs, pgArray, rankedSubjects, render,
  report as graphReport, resolveSubject, schemaProblem, subjectThoughts, topEntities, topThoughts, weightsSql,
  type Options as GraphOptions, type Runner,
} from "../graph-centrality.ts";
import { NUMERIC_NAME_RE } from "../../server-portable/entities.ts";
import { BOARD_SYNC_SQL, type SqlTag } from "../../server-portable/brain-info.ts";
import {
  ENTITY_VOCABULARY, entityTypeGate, IDENTIFIER_SHAPES, normalizeEntityName, TRIM_RE,
} from "../../server-portable/entity-gate.ts";
import { linearAdapter, SAMPLE_ISSUE } from "../ingest-linear.ts";
import { LINK_RELATIONS } from "../ingest-contract.ts";
import { MIGRATIONS, subst, assert, unit, files, lastDefinerOf, brainHelpers, partBrain, partEnds } from "./support.ts";

const db = await partBrain(import.meta.url);
const { q, one, src, refused, reapply, fpOf, functionsNamed, restoreShipped } = brainHelpers(db);

// ── 44. db/graph-centrality.ts — the counts, the ladder, the control, the lifecycle, startability ──
//
// The script's exported SQL builders run here on the suite's brain through a Runner, so
// the text the CLI sends is the text asserted. A small graph whose every count
// is known by construction: the subject, three neighbours that separate under
// each ranking, one numeric-noise entity (SMD-1935) that must count nowhere,
// and a merged entity for the merged_from rung. The thoughts carry the
// lifecycle board-sync stamps (SMD-1994): every count in the first half is read
// with every weight 1, so the default run IS the drop-the-filter control, and
// the lifecycle block reads the same graph under each filter and under decay.
// The startability block adds tickets with 053's source rows and link facets
// (SMD-2061) and reads them under --startable, the reports without the flag
// compared byte for byte before and after the links are written. Every rule
// is migration 058's node_state now (SMD-2074), and the block asks it
// directly beside the reports, on the same fixture; [54] holds its contract.

console.log("\n[44] db/graph-centrality.ts: mentions, degree and support as defined; the resolution ladder; numeric names out of every count; edges on vs off is the drop-the-graph control (SMD-1938); a thought's lifecycle is a weight — the filter, the decay, and the unstamped passing every filter (SMD-1994); --startable weighs a thought with an open blocker 0, a settled blocker none (SMD-2061); --decay-blocked weighs it BLOCKED_WEIGHT and names its blockers (SMD-2181); a system that states no lifecycle gates nothing (SMD-2218); node_state (058) answers alike, asked directly (SMD-2074); the coverage's last sync is brain_info's typed board-sync watermark (SMD-2654)");
{
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_config WHERE key = 'entity_extraction_key'`);
  await db.exec(`SELECT prune_orphan_entities()`);
  // The read-side numeric rule serves a brain from before 056, whose writer
  // stored numeric names; 053's writer is that brain's, so the fixture below
  // can hold one. 056's is restored at the end of the section (SMD-1935).
  // 061's seven-argument form is dropped for the section: beside 053's six,
  // every six-argument call is "function is not unique"; the closing restore
  // (061) recreates it and drops 053's (SMD-1731).
  await reapply("053");
  await db.exec(`DROP FUNCTION record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)`);
  const KEY = "extract:stub@p1";
  const run: Runner = async (text, params) => (await db.query<Record<string, unknown>>(text, params)).rows;
  // brain_info's board-sync read, its own statement on this brain: it binds no value, so its one string is the text.
  const boardSyncTag: SqlTag = async (strings, ...values) => {
    if (values.length || strings.length !== 1) throw new Error("BOARD_SYNC_SQL bound a value: read it through a tag that binds");
    return (await db.query<Record<string, unknown>>(strings[0])).rows;
  };
  const boardSyncRead = async () => ((await BOARD_SYNC_SQL(boardSyncTag))[0]?.w ?? null) as string | null;
  const thought = async (content: string) =>
    (await db.query<{ r: { id: string } }>(`SELECT upsert_thought($1, '{}'::jsonb) AS r`, [content])).rows[0].r.id;
  const record = (id: string, entities: unknown[], relations: unknown[] = []) =>
    db.query(`SELECT record_thought_entities($1::uuid, $2, $3::jsonb, $4::jsonb, NULL, NULL)`, [id, KEY, JSON.stringify(entities), JSON.stringify(relations)]);
  const E = (name: string, type: string, aliases?: string[]) => ({ name, type, confidence: 0.9, ...(aliases ? { aliases } : {}) });
  const R = (from: string, to: string, relation: string, confidence = 1.0) => ({ from, to, relation, confidence });

  // The fixture. Open Brain (OB) is the subject, mentioned by t1–t5.
  //   PostgreSQL: co-mentioned with OB in t1,t2,t3; OB→PG depends_on evidenced by t1,t2,t3   → co 3, support 3
  //   Bun:        co-mentioned in t2,t3,t4; no edge to OB                                    → co 3, support 0
  //   Anita:      co-mentioned in t1,t4; Anita→OB works_on evidenced by t1,t4                → co 2, support 2
  //   021 (a numeric-named `person`, SMD-1935's shape): t5, with an edge to OB → out of scope by default
  //   t6 mentions Bun alone (Bun's mentions 4 ≠ its co-mentions 3); t8 mentions "PG" alone, merged into PostgreSQL below.
  const t1 = await thought("Open Brain depends on PostgreSQL; Anita works on it.");
  const t2 = await thought("Open Brain depends on PostgreSQL and runs under Bun.");
  const t3 = await thought("Open Brain on PostgreSQL, with Bun.");
  const t4 = await thought("Anita works on Open Brain, in Bun.");
  const t5 = await thought("Migration 021 in Open Brain.");
  const t6 = await thought("Bun\talone,\n\n  really.");
  const t8 = await thought("PG alone.");
  await record(t1, [E("Open Brain", "project"), E("PostgreSQL", "tool", ["Postgres"]), E("Anita", "person")],
    [R("Open Brain", "PostgreSQL", "depends_on", 0.8), R("Anita", "Open Brain", "works_on")]);
  await record(t2, [E("Open Brain", "project"), E("PostgreSQL", "tool"), E("Bun", "tool")], [R("Open Brain", "PostgreSQL", "depends_on")]);
  await record(t3, [E("Open Brain", "project"), E("PostgreSQL", "tool"), E("Bun", "tool")], [R("Open Brain", "PostgreSQL", "depends_on")]);
  await record(t4, [E("Open Brain", "project"), E("Anita", "person"), E("Bun", "tool")], [R("Anita", "Open Brain", "works_on")]);
  await record(t5, [E("Open Brain", "project"), E("021", "person")], [R("021", "Open Brain", "works_on")]);
  await record(t6, [E("Bun", "tool")]);
  await record(t8, [E("PG", "tool")]);
  /** A fixture thought out again, and the entities only it held with it. */
  const drop = async (id: string) => { await db.query(`DELETE FROM thoughts WHERE id = $1`, [id]); await db.exec(`SELECT prune_orphan_entities()`); };
  const idOf = async (nname: string, type = "tool") =>
    (await db.query<{ id: string }>(`SELECT id FROM ob1_entities WHERE normalized_name = $1 AND entity_type = $2`, [nname, type])).rows[0].id;
  const OB = await idOf("open brain", "project");
  const PG = await idOf("postgresql");
  const BUN = await idOf("bun");
  const ANITA = await idOf("anita", "person");
  const NUM = await idOf("021", "person");
  await db.query(`SELECT merge_entities($1::uuid, $2::uuid)`, [PG, await idOf("pg")]);
  // The lifecycles, as board-sync stamps them (the three keys, source linear):
  // t1 Done, t2 In Progress, t3 Backlog, t4 Todo, t5 Canceled; t6 none; t8 a
  // status_type this tool does not know. Stamped BEFORE the counts below, which
  // read every thought at weight 1 — the default — and so pin that the
  // lifecycle read is additive.
  const SYNCED = "2026-09-24T10:00:00.000Z";
  const LATEST = "2026-09-24T11:00:00.000Z";
  const stamp = (id: string, status: string, status_type: string, at = SYNCED) =>
    db.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1`, [id, JSON.stringify({ source: "linear", status, status_type, linear_updated_at: at })]);
  await stamp(t1, "Done", "completed", LATEST);
  await stamp(t2, "In Progress", "started");
  await stamp(t3, "Backlog", "backlog");
  await stamp(t4, "Todo", "unstarted");
  await stamp(t5, "Canceled", "canceled");
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"status_type": "weird"}'::jsonb WHERE id = $1`, [t8]);
  // t6 carries a `status` key with no status_type — a hand note's own word, not a lifecycle (first review pass).
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"status": "draft"}'::jsonb WHERE id = $1`, [t6]);
  const names = (rows: { name: string }[]) => rows.map((r) => r.name);
  const on: GraphOptions = { ...DEFAULT_OPTIONS, limit: 10 };
  const off: GraphOptions = { ...on, edges: false };
  const keep: GraphOptions = { ...on, excludeNumeric: false };
  // node_state (058, SMD-2074), the read the weights below rank by, asked
  // directly: every thought's row, or those named. `idsAgree` holds a named
  // read to the whole one, row for row.
  type NodeRow = { thought_id: string; status: string | null; status_type: string | null; open: boolean | null; blocked: boolean; blockers: string[] | null; unknown_blockers: string[] | null; in_dependencies: boolean; superseded_by: string | null };
  const nodeState = async (ids?: string[]) =>
    new Map((await db.query<NodeRow>(ids ? `SELECT * FROM node_state($1::uuid[])` : `SELECT * FROM node_state()`, ids ? [pgArray(ids)] : [])).rows.map((r) => [r.thought_id, r]));
  const idsAgree = async (ids: string[]) => {
    const all = await nodeState();
    const some = await nodeState(ids);
    return some.size === new Set(ids).size && ids.every((id) => JSON.stringify(some.get(id)) === JSON.stringify(all.get(id)));
  };

  // Coverage: the numbers the caveats print are the fixture's.
  const cov = await graphCoverage(run, on);
  assert(cov.thoughts === 7 && cov.extracted === 7, `coverage counts the thoughts and the extracted ones (${cov.thoughts}, ${cov.extracted})`);
  assert(cov.entities === 4 && cov.numeric_names === 1, `four entities in scope — the merged PG is PostgreSQL's, 021 is numeric (${cov.entities} in scope, ${cov.numeric_names} numeric)`);
  assert(cov.edges === 6 && cov.unit_edges === 5, `six edge rows, five at confidence 1.00 — the SMD-1925 caveat is a count, not a claim (${cov.edges}, ${cov.unit_edges})`);
  assert(cov.extraction_key === null, "no extraction key: the coverage line says the worker has not set one");
  assert((await graphCoverage(run, keep)).entities === 5, "…and with numerics kept the fifth entity is in scope");
  assert((await graphCoverage(run, { ...on, types: ["tool"] })).numeric_names === 0 && (await graphCoverage(run, { ...on, types: ["person"] })).numeric_names === 1,
    "numeric_names counts the rule's own effect — numeric names among the ranked types, so under --types tool the person 021 is not counted (third review pass)");

  // The three counts, as the header defines them.
  const top = await topEntities(run, on);
  const byM = top.byMentions;
  const ob = byM.find((e) => e.id === OB)!;
  assert(ob.mentions === 5 && ob.degree === 2 && ob.support === 4,
    `Open Brain: 5 mentions; degree 2 (PostgreSQL, Anita — 021 is out of scope and adds none); support 4 (t1–t4 evidence its in-scope edges; t5's does not count) (${ob.mentions}/${ob.degree}/${ob.support})`);
  const keptTop = await topEntities(run, keep);
  const obKept = keptTop.byMentions.find((e) => e.id === OB)!;
  assert(obKept.degree === 3 && obKept.support === 5, `…with numerics kept, 021 is a third neighbour and t5 a fifth supporting thought (${obKept.degree}/${obKept.support})`);
  const pg = byM.find((e) => e.id === PG)!;
  assert(pg.mentions === 4 && pg.name === "PostgreSQL", `PostgreSQL has 4 mentions after the merge re-pointed PG's (${pg.mentions})`);
  assert(byM.every((e) => e.id !== NUM) && keptTop.byMentions.some((e) => e.id === NUM), "the numeric entity is in no list by default, and listed when kept");
  assert(names(byM).join(",") === "Open Brain,PostgreSQL,Bun,Anita",
    `by mentions with edges on: PostgreSQL before Bun at 4 mentions each, on degree (${names(byM).join(",")})`);
  const offTop = await topEntities(run, off);
  const byMOff = offTop.byMentions;
  assert(names(byMOff).join(",") === "Open Brain,Bun,PostgreSQL,Anita" && byMOff.every((e) => e.degree === undefined && e.support === undefined),
    `…edges off: the tie breaks on the name, and no edge column is read (${names(byMOff).join(",")})`);
  const hubs = top.byDegree;
  assert(names(hubs).join(",") === "Open Brain,PostgreSQL,Anita,Bun" && hubs[1].degree === 1 && hubs[3].degree === 0,
    `by degree: the subject, then its two edge neighbours, then Bun with none (${names(hubs).join(",")})`);
  assert(offTop.byDegree.length === 0, "…and there is no hub list with edges off");
  const tools = (await topEntities(run, { ...on, types: ["tool"] })).byMentions;
  assert(names(tools).join(",") === "Bun,PostgreSQL" && tools[1].degree === 0 && tools[1].support === 0 && tools[1].mentions === 4,
    `--types tool: the two tools, and the scope IS the graph — PostgreSQL's only edge neighbour is a project, so its degree and support are 0 here while its mentions are its own, and the tie with Bun breaks on the name (${names(tools).join(",")}, ${tools[1].degree}/${tools[1].support}/${tools[1].mentions})`);

  // Top thoughts: entities mentioned plus edges evidenced, both in scope.
  const tt = await topThoughts(run, on);
  assert(tt[0].id === t1 && tt[0].entities === 3 && tt[0].edges === 2, `t1 leads the whole graph: three entities and two edges (${tt[0].entities}+${tt[0].edges})`);
  const t5row = tt.find((t) => t.id === t5)!;
  assert(t5row.entities === 1 && t5row.edges === 0, `t5 counts one entity and no edge — 021 is out of both counts (${t5row.entities}+${t5row.edges})`);
  assert(tt.length === 7 && tt[0].excerpt.startsWith("Open Brain depends") && tt.every((t) => ISO_RE.test(t.created_at ?? "")),
    `every extracted thought is listed with an excerpt and its timestamp as the server renders one — ISO, UTC, not the session's TimeZone (${tt[0].created_at})`);
  assert(tt.find((t) => t.id === t6)!.excerpt === "Bun alone, really.", `the excerpt collapses tabs, newlines and runs of spaces to one space — so the '\\s+' reached Postgres as written (${JSON.stringify(tt.find((t) => t.id === t6)!.excerpt)})`);
  const ttOff = await topThoughts(run, off);
  assert(ttOff.slice(0, 4).map((t) => t.id).sort().join() === [t1, t2, t3, t4].sort().join() && ttOff.every((t) => t.edges === undefined),
    "…edges off: t1–t4 tie at three entities, and the edge column is absent");

  // The resolution ladder.
  const exact = await resolveSubject(run, "Open Brain", on);
  assert(exact.how === "exact" && exact.subjects.length === 1 && exact.subjects[0].id === OB && exact.subjects[0].mentions === 5, "exact: the normalised name, one subject, with its mentions");
  assert((await resolveSubject(run, " open-brain ", on)).subjects[0]?.id === OB, "…through normalize_entity_name, so a hyphen and padding still find it");
  const alias = await resolveSubject(run, "Postgres", on);
  assert(alias.how === "alias" && alias.subjects.length === 1 && alias.subjects[0].id === PG, `alias: "Postgres" is an alias PostgreSQL carries (${alias.how})`);
  const merged = await resolveSubject(run, "PG", on);
  assert(merged.how === "alias" && merged.subjects[0]?.id === PG, `alias: "PG" is a name a human merged in, and merged_from resolves (${merged.how})`);
  const fuzzy = await resolveSubject(run, "Open Brian", on);
  assert(fuzzy.how === "fuzzy" && fuzzy.subjects[0]?.id === OB && fuzzy.subjects[0].score >= FUZZY_FLOOR && fuzzy.subjects[0].score < 1,
    `fuzzy: a transposition is offered as a guess with its similarity (${fuzzy.how}, ${fuzzy.subjects[0]?.score})`);
  assert(fuzzy.normalized === "open brian", "…and the resolution says what the rule made of the input");
  const none = await resolveSubject(run, "qqqq", on);
  assert(none.how === "none" && none.subjects.length === 0 && none.normalized === "qqqq", "none: nothing on any rung");
  const punct = await resolveSubject(run, "...", on);
  assert(punct.how === "none" && punct.normalized === null, "none: a name that is only punctuation normalises to NULL and no rung is tried");
  assert((await resolveSubject(run, OB, on)).how === "id", "a uuid resolves by id");
  const noId = await resolveSubject(run, "0f1e2d3c-4b5a-6789-abcd-0123456789ab", on);
  assert(noId.how === "none" && !noId.excluded && render(await graphReport(run, "0f1e2d3c-4b5a-6789-abcd-0123456789ab", on)).includes("No entity has the id"),
    "a uuid no entity has: none, and the report says so rather than calling it punctuation (first review pass)");
  const numSubject = await resolveSubject(run, "021", on);
  assert(numSubject.how === "none" && numSubject.excluded === true && (await resolveSubject(run, "021", keep)).how === "exact",
    "the numeric rule applies to the subject: 021 is no subject by default, the resolution says the rule excluded it, and it is a subject when kept");
  const numText = render(await graphReport(run, "021", on));
  assert(numText.includes("pass --keep-numeric") && !numText.includes("nothing exact"),
    "…and the report names the flag instead of claiming nothing matched (first review pass)");
  const numById = await resolveSubject(run, NUM, on);
  assert(numById.how === "none" && numById.excluded === true && (await resolveSubject(run, NUM, keep)).how === "id", "…by id as well");
  assert(none.excluded === false && punct.excluded === false, "a name nothing matches is not called excluded");
  const typed = await resolveSubject(run, "Open Brain", { ...on, types: ["tool"] });
  assert(typed.how === "exact" && typed.subjects[0].id === OB, "--types does not apply to the subject: a project is found under a tool scope");

  // The neighbourhood, and the control. Edges on: PostgreSQL 3+3, Anita 2+2,
  // Bun 3+0. Edges off: PostgreSQL 3 and Bun 3 tie at 4 mentions each and the
  // name decides, then Anita 2. Every position differs, so a build that ranks
  // on co-mentions and calls it the graph fails here.
  const nOn = await neighbourhood(run, [OB], on);
  assert(names(nOn).join(",") === "PostgreSQL,Anita,Bun", `edges on: ranked by co_mentions + support (${names(nOn).join(",")})`);
  assert(nOn[0].co_mentions === 3 && nOn[0].support === 3 && nOn[0].relations === "depends_on×3", `PostgreSQL: 3 co-mentions, 3 supporting thoughts, the relation named with its count (${JSON.stringify(nOn[0])})`);
  // Support is distinct THOUGHTS; the per-relation counts are per relation, so
  // one thought asserting two relations counts once in support and once under
  // each relation (the definitional pass). Add such a thought, read, remove.
  const t12 = await thought("Open Brain uses and depends on PostgreSQL, says one thought.");
  await record(t12, [E("Open Brain", "project"), E("PostgreSQL", "tool")], [R("Open Brain", "PostgreSQL", "depends_on"), R("Open Brain", "PostgreSQL", "uses")]);
  const twoRel = (await neighbourhood(run, [OB], on))[0];
  assert(twoRel.name === "PostgreSQL" && twoRel.support === 4 && twoRel.co_mentions === 4 && twoRel.relations === "depends_on×4, uses×1",
    `a thought asserting two relations adds one to support and one under each relation, so the relation counts sum to 5 past a support of 4 (${JSON.stringify(twoRel)})`);
  await db.query(`DELETE FROM thoughts WHERE id = $1`, [t12]);
  assert(nOn[1].co_mentions === 2 && nOn[1].support === 2 && nOn[1].relations === "works_on×2" && nOn[1].mentions === 2, `Anita: 2 and 2, works_on both times (${JSON.stringify(nOn[1])})`);
  assert(nOn[2].co_mentions === 3 && nOn[2].support === 0 && nOn[2].relations === null && nOn[2].mentions === 4, `Bun: 3 co-mentions, no edge, 4 mentions in all (${JSON.stringify(nOn[2])})`);
  assert(nOn.every((n) => n.id !== NUM && n.id !== OB), "the subject is not its own neighbour, and the numeric entity is nobody's");
  const nOff = await neighbourhood(run, [OB], off);
  assert(names(nOff).join(",") === "Bun,PostgreSQL,Anita" && nOff.every((n) => n.support === undefined && n.relations === undefined),
    `edges off: co-occurrence alone, no edge column read (${names(nOff).join(",")})`);
  const nKept = await neighbourhood(run, [OB], keep);
  assert(nKept.length === 4 && nKept[3].id === NUM && nKept[3].co_mentions === 1 && nKept[3].support === 1, `with numerics kept, 021 is the fourth neighbour at 1+1 (${names(nKept).join(",")})`);
  const nTools = await neighbourhood(run, [OB], { ...on, types: ["tool"] });
  assert(names(nTools).join(",") === "PostgreSQL,Bun", `--types tool around the project: the two tools (${names(nTools).join(",")})`);
  assert((await neighbourhood(run, [OB], { ...on, limit: 1 })).length === 1, "the limit bounds the neighbourhood");
  assert((await neighbourhood(run, [], on)).length === 0, "no subject, no neighbourhood — and no query");

  // Thoughts around the subject: neighbours among the ranked ones, plus edges
  // with the subject at one end and an in-scope entity at the other.
  const st = await subjectThoughts(run, [OB], nOn.map((n) => n.id), on);
  assert(st[0].id === t1 && st[0].entities === 2 && st[0].edges === 2, `t1 first: two neighbours (PostgreSQL, Anita) and two subject edges (${st[0].entities}+${st[0].edges})`);
  const st5 = st.find((t) => t.id === t5)!;
  assert(st5.entities === 0 && st5.edges === 0, `t5: no ranked neighbour, and its 021 edge is out of scope (${st5.entities}+${st5.edges})`);
  assert(st.length === 5 && st.every((t) => t.id !== t6 && t.id !== t8), "only thoughts mentioning the subject are ranked");
  const st5kept = (await subjectThoughts(run, [OB], nKept.map((n) => n.id), keep)).find((t) => t.id === t5)!;
  assert(st5kept.entities === 1 && st5kept.edges === 1, `…kept, t5's 021 counts as a neighbour and as an edge (${st5kept.entities}+${st5kept.edges})`);
  const stOff = await subjectThoughts(run, [OB], nOff.map((n) => n.id), off);
  assert(stOff.every((t) => t.edges === undefined) && stOff.slice(0, 4).every((t) => t.entities === 2), "edges off: t1–t4 each mention two neighbours and no edge column is read");

  // The report is deterministic, and what it prints names the caveats.
  const r1 = await graphReport(run, "Open Brain", on);
  const r2 = await graphReport(run, "Open Brain", on);
  assert(JSON.stringify(r1) === JSON.stringify(r2), "two runs over the same rows are byte-identical");
  const text = render(r1);
  for (const needle of ["SMD-1925", "5 of 6 edge rows carry confidence 1.00", "SMD-1935", "1 entity of the ranked types named only by digits, dots, colons and spaces is out of scope", "admits it;", "Ticket status is read from synced metadata (board-sync, SMD-1954)", "No recency term", "Coverage: 7 of 7 thoughts", "db/extract-entities.ts has not run", "--status tells the two apart", "can sum past support"])
    assert(text.includes(needle), `the rendered report says: ${needle}`);
  assert(text.includes("depends_on×3") && text.includes("exact match on the normalised name"), "…and shows the relation counts and how the subject resolved");
  assert(text.includes(r1.thoughts[0].created_at!) && text.split("\n").filter((l) => l.includes(r1.thoughts[0].id)).every((l) => !l.includes("…")),
    `the captured column carries the whole ISO stamp, Z included, uncut (${r1.thoughts[0].created_at})`);
  const long = render({ ...r1, neighbours: [{ ...r1.neighbours![0], relations: "depends_on×3, works_on×2, uses×1, related_to×1, co_occurs_with×1, member_of×1" }] });
  const cutLine = long.split("\n").find((l) => l.includes("depends_on×3, works_on×2"))!;
  assert(cutLine !== undefined && /related_to×1, co_occurs_w…/.test(cutLine) && !cutLine.includes("member_of"),
    `a cell over its column's cap (60) is cut at 59 and marked, never silently — 77 characters of relations end "co_occurs_w…" (third review pass) (${cutLine?.trim().slice(-30)})`);
  const rOff = render(await graphReport(run, "Open Brain", off));
  assert(rOff.includes("--no-edges: ranked by co-occurrence alone") && /co_mentions  mentions/.test(rOff) && !/co_mentions  support/.test(rOff) && !/relations \(/.test(rOff),
    "edges off, the report says it is the control and the neighbourhood table has no support or relations column");
  assert(/co_mentions  support  mentions/.test(text) && /relations \(thoughts asserting each; can sum past support\)/.test(text), "…which edges on has, the column head saying the counts can sum past support");
  const rNone = await graphReport(run, "qqqq", on);
  assert(rNone.resolution?.how === "none" && rNone.neighbours?.length === 0 && rNone.thoughts.length === 0 && render(rNone).includes(`nothing within trigram similarity ${FUZZY_FLOOR}`), "an unresolved subject: empty lists and a line saying which rungs were tried");
  const whole = await graphReport(run, null, off);
  assert(whole.resolution === null && whole.by_mentions?.length === 4 && whole.by_degree?.length === 0 && render(whole).includes("the whole graph"), "no subject: the whole graph, and no hub list with edges off");

  // ── The lifecycle (SMD-1994). One rule, a per-thought weight, carries the
  // filter (0 or 1) and the decay (DONE_WEIGHT for a completed, canceled or duplicate
  // thought); a thought with no lifecycle, or one this tool does not know,
  // weighs 1 under every flag. Every count above was read at weight 1, so the
  // default run is the control; here the same graph under each filter.
  const open: GraphOptions = { ...on, status: "open" };
  const active: GraphOptions = { ...on, status: "active" };
  const doneOnly: GraphOptions = { ...on, status: "done" };
  const decay: GraphOptions = { ...on, decayDone: true };
  assert(cov.with_lifecycle === 5 && cov.done === 2 && cov.unknown_status === 1 && cov.weighed === 7 && cov.last_sync === LATEST,
    `coverage: five thoughts carry a lifecycle, two of them settled, one an unknown status_type; every thought weighs in by default; the latest linear_updated_at is the freshness (${cov.with_lifecycle}/${cov.done}/${cov.unknown_status}/${cov.weighed}, ${cov.last_sync})`);
  assert((await graphCoverage(run, open)).weighed === 5 && (await graphCoverage(run, active)).weighed === 4 && (await graphCoverage(run, doneOnly)).weighed === 4 && (await graphCoverage(run, decay)).weighed === 7,
    "weighed: open drops t1 and t5; active drops t3 too; done keeps t1, t5 and the two without a lifecycle; decay drops none");
  // The lifecycle is node_lifecycle()'s, and node_state carries it unchanged —
  // true by construction today (node_state reads node_lifecycle()), held for
  // the fold, which may give node_state a lifecycle of its own;
  // `open` is a known, unsettled status — NULL for t6 (no status_type) and t8
  // (one no set knows), which claim nothing either way.
  const ns0 = await nodeState();
  const lifecycleDrift = (await db.query<{ n: number }>(
    `SELECT ((SELECT count(*) FROM (SELECT * FROM node_lifecycle() EXCEPT ALL SELECT thought_id, status, status_type, synced_at, created_at FROM node_state()) a)
           + (SELECT count(*) FROM (SELECT thought_id, status, status_type, synced_at, created_at FROM node_state() EXCEPT ALL SELECT * FROM node_lifecycle()) b))::int AS n`)).rows[0].n;
  assert(ns0.size === 7 && [t1, t2, t3, t4, t5, t6, t8].map((id) => ns0.get(id)?.open).join() === "false,true,true,true,false,," && ns0.get(t2)?.status === "In Progress" && ns0.get(t8)?.status_type === "weird"
      && [...ns0.values()].every((r) => r.blocked === false && r.blockers === null && r.unknown_blockers === null && r.in_dependencies === false && r.superseded_by === null) && lifecycleDrift === 0,
    `node_state (058): every thought, its lifecycle node_lifecycle()'s both ways; open false for the settled t1 and t5, true for t2–t4, NULL for t6 and t8; with no link and no pointer, nothing blocked or superseded (${[...ns0.values()].map((r) => r.open).join()}, drift ${lifecycleDrift})`);
  assert(r1.thoughts[0].id === t1 && r1.thoughts[0].status === "Done" && r1.thoughts[0].status_type === "completed" && r1.thoughts[0].weight === 1 && r1.thoughts.find((t) => t.id === t5)!.status === "Canceled",
    "the JSON carries each thought's status, status_type and weight — t1 Done at weight 1 by default");
  assert(text.includes(`latest linear_updated_at ${LATEST}: 5 of 7 thoughts carry a lifecycle, 2 of them completed, canceled or duplicate, and 1 carries a status_type this tool does not know (weighed 1). Every thought weighs 1: a Done ticket counts as a live one`)
      && text.includes("5 of 5 listed thoughts carry a lifecycle.") && text.includes("lifecycle all;") && !text.includes("holds no ticket status") && /status {7}thought/.test(text) && !text.includes("  weight  "),
    "the default report: the lifecycle line has the source, the freshness and the counts, says every thought weighs 1, the thought table has a status column and no weight column, and the old claim that the graph holds no status is gone");
  assert(lifecycleCaveat({ ...cov, with_lifecycle: 0, done: 0, unknown_status: 0, last_sync: null }, on).includes("none is stamped here: 0 of 7 thoughts carry a lifecycle"), "a brain board-sync has not reached says so instead of a freshness");
  assert(lifecycleCaveat({ ...cov, last_sync: null }, on).includes("no usable linear_updated_at is stamped beside them: 5 of 7"), "…and statuses with their watermarks cleared, or none of them usable (SMD-2654), say that, not nothing (second review pass)");
  // …and it is brain_info's board-sync watermark, read by brain_info's own
  // statement, while every ticket row is the sync's own (SMD-2654).
  const brainWatermark = await boardSyncRead();
  assert(brainWatermark === LATEST && cov.last_sync === brainWatermark,
    `coverage's last_sync and brain_info's board-sync watermark name one instant on a brain whose every watermark is the sync's own (${cov.last_sync}, ${brainWatermark})`);

  // --status open: t1 and t5 weigh 0, so the graph is the one t2, t3, t4, t6
  // and t8 build. Open Brain 3 mentions (t2–t4), degree 2 still (t2, t3 reach
  // PostgreSQL, t4 Anita), support 3; Bun's four are all live and lead.
  const openTop = await topEntities(run, open);
  const obOpen = openTop.byMentions.find((e) => e.id === OB)!;
  const pgOpen = openTop.byMentions.find((e) => e.id === PG)!;
  assert(names(openTop.byMentions).join(",") === "Bun,Open Brain,PostgreSQL,Anita" && obOpen.mentions === 3 && obOpen.degree === 2 && obOpen.support === 3 && pgOpen.mentions === 3 && pgOpen.support === 2,
    `--status open by mentions: Bun's four live thoughts lead; Open Brain 3/2/3 — the Done t1 and Canceled t5 evidence nothing; PostgreSQL 3 mentions (t2, t3 and the unstamped t8), support 2 (${names(openTop.byMentions).join(",")}; ${obOpen.mentions}/${obOpen.degree}/${obOpen.support})`);
  const nOpen = await neighbourhood(run, [OB], open);
  assert(names(nOpen).join(",") === "PostgreSQL,Bun,Anita" && nOpen[0].co_mentions === 2 && nOpen[0].support === 2 && nOpen[0].relations === "depends_on×2" && nOpen[2].co_mentions === 1 && nOpen[2].support === 1 && nOpen[2].mentions === 1,
    `--status open around the subject: PostgreSQL 2+2, Bun 3+0, Anita 1+1 — Anita drops below Bun once t1 is settled, the relation counts follow (${names(nOpen).join(",")}; ${JSON.stringify(nOpen[0])})`);
  const stOpen = await subjectThoughts(run, [OB], nOpen.map((n) => n.id), open);
  assert(stOpen.length === 3 && stOpen.every((t) => t.id !== t1 && t.id !== t5 && t.weight === 1) && stOpen.map((t) => t.status_type).sort().join() === "backlog,started,unstarted",
    `--status open lists the three live thoughts about the subject, each at weight 1 (${stOpen.map((t) => t.status).join(", ")})`);
  const ttOpen = await topThoughts(run, open);
  assert(ttOpen.length === 5 && ttOpen.every((t) => t.id !== t1 && t.id !== t5) && ttOpen.find((t) => t.id === t6)!.status === null && ttOpen.find((t) => t.id === t8)!.status_type === "weird",
    "…and the whole graph's thoughts: t1 and t5 gone; t6 with no lifecycle (its own `status: draft` is not shown as one) and t8 with an unknown one listed — a thought without a lifecycle passes every filter");
  assert((await resolveSubject(run, "Open Brain", open)).subjects[0].mentions === 3, "the subject line's mention count is the run's — 3 under open, not 5");
  const rOpen = render(await graphReport(run, null, open));
  assert(rOpen.includes("lifecycle open;") && rOpen.includes("3 of 5 listed thoughts carry a lifecycle.") && rOpen.includes("--status open: 5 of 7 thoughts weigh in this run (triage, backlog, unstarted, started, plus every thought without a lifecycle"),
    "the open report: the header names the filter, the thought table says how many listed carry a lifecycle, the caveat says what weighed in and that the unstamped pass");
  assert(names(await neighbourhood(run, [ANITA], active)).join() === "Open Brain,Bun" && render(await graphReport(run, "Anita", { ...on, types: ["place"], status: "open" })).includes("shares a --status open thought"),
    "around Anita under active: t4 alone — Open Brain 1+1, Bun 1+0; and a subject with no neighbour under a filter is told which filter emptied it");

  // --status active: t2 and t4 alone; three neighbours tie at 2 and mentions decide.
  const nActive = await neighbourhood(run, [OB], active);
  assert(names(nActive).join(",") === "Bun,PostgreSQL,Anita" && nActive.every((n) => n.co_mentions! + n.support! === 2) && nActive.map((n) => n.mentions).join() === "3,2,1",
    `--status active: a three-way tie at 2 breaks on mentions — Bun 3 (t2, t4, t6), PostgreSQL 2, Anita 1 (${names(nActive).join(",")})`);
  // --status done: t1 alone evidences the neighbourhood; Bun, co-mentioned in
  // live thoughts only, is no candidate — yet keeps the mention the unstamped t6 gives it.
  const nDone = await neighbourhood(run, [OB], doneOnly);
  assert(names(nDone).join(",") === "PostgreSQL,Anita" && nDone.every((n) => n.co_mentions === 1 && n.support === 1),
    `--status done around the subject: PostgreSQL and Anita at 1+1 from t1; Bun is nobody's neighbour (${names(nDone).join(",")})`);
  const doneTop = await topEntities(run, doneOnly);
  assert(doneTop.byMentions.find((e) => e.id === BUN)!.mentions === 1 && doneTop.byMentions.find((e) => e.id === OB)!.support === 1 && (await topThoughts(run, doneOnly)).map((t) => t.id).sort().join() === [t1, t5, t6, t8].sort().join(),
    "--status done in the whole graph: Bun keeps t6's mention (no lifecycle, so it passes), Open Brain's support is t1 alone, and the thoughts are t1, t5 and the two unstamped");

  // --decay-done: t1 and t5 weigh DONE_WEIGHT. Evidence is weighted; degree
  // — neighbours — is not. Sums of quarters are exact, so the equalities are.
  const nDecay = await neighbourhood(run, [OB], decay);
  assert(names(nDecay).join(",") === "PostgreSQL,Bun,Anita" && nDecay[0].co_mentions === 2.25 && nDecay[0].support === 2.25 && nDecay[0].relations === "depends_on×2.25" && nDecay[2].co_mentions === 1.25 && nDecay[2].support === 1.25 && nDecay[1].co_mentions === 3,
    `--decay-done around the subject: PostgreSQL 2.25+2.25, Bun 3+0, Anita 1.25+1.25 — the settled t1 counts a quarter and Anita drops below Bun (${names(nDecay).join(",")}; ${JSON.stringify(nDecay[0])})`);
  const decayTop = await topEntities(run, decay);
  const obDecay = decayTop.byMentions.find((e) => e.id === OB)!;
  assert(obDecay.mentions === 3.5 && obDecay.degree === 2 && obDecay.support === 3.25 && names(decayTop.byMentions)[0] === "Bun" && DONE_WEIGHT === 0.25,
    `…Open Brain 3.5 mentions and 3.25 support with its degree unchanged at 2 — decay weighs evidence, not neighbours — and Bun's four live thoughts lead (${obDecay.mentions}/${obDecay.degree}/${obDecay.support})`);
  const stDecay = await subjectThoughts(run, [OB], nDecay.map((n) => n.id), decay);
  assert(st[0].id === t1 && stDecay[3].id === t1 && stDecay[3].weight === 0.25 && stDecay[3].entities === 2 && stDecay[3].edges === 2 && stDecay[4].id === t5,
    `…and t1, first by default with the most neighbours and edges, ranks fourth at a quarter of its score, t5 last (${stDecay.map((t) => t.weight).join(",")})`);
  const rDecay = render(await graphReport(run, "Open Brain", decay));
  assert(rDecay.includes("lifecycle all (done ×0.25)") && /2\.25 {5}2\.25/.test(rDecay) && rDecay.includes("depends_on×2.25") && /weight  status/.test(rDecay) && rDecay.includes("3.50 mentions") && rDecay.includes("--decay-done: a completed, canceled or duplicate thought weighs 0.25 in every count (pre-registered, one weight)"),
    "the decayed report: the header says the weight, the quarter counts render to two places in the table, the relation list and the subject line alike (3.50, not 3.5), the weight column appears, and the caveat pre-registers the one weight");
  let threwW = "";
  try { weightsSql({ status: "open", decayDone: true }, []); } catch (e) { threwW = (e as Error).message; }
  assert(/pass one or the other/.test(threwW), "weightsSql refuses decay beside a filter as parseArgs does — a caller building its own Options gets the rule, not decay semantics silently (first review pass)");

  // A row's lifecycle is its TICKET's (first review pass). t1 is the head of
  // SMD-1936 (Done). tSec is a dated section derived from it (`ticket`, no
  // status, its own newer watermark); tPrev is the ticket's earlier row, In
  // Progress when t1 superseded it; tOrphan is derived from a ticket no row holds;
  // tDone is a Done ticket whose edge is Open Brain's only path to Redis.
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"issue": "SMD-1936"}'::jsonb WHERE id = $1`, [t1]);
  const tSec = await thought("SMD-1936 — the ticket · Update 2026-09-20\n\nOpen Brain moved onto PostgreSQL 17.");
  await record(tSec, [E("Open Brain", "project"), E("PostgreSQL", "tool")]);
  await db.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1`, [tSec, JSON.stringify({ source: "linear", ticket: "SMD-1936", type: "observation", linear_updated_at: "2026-09-24T12:00:00.000Z" })]);
  const tPrev = await thought("SMD-1936 — the ticket's earlier text, about Open Brain.");
  await record(tPrev, [E("Open Brain", "project")]);
  await db.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1`, [tPrev, JSON.stringify({ source: "linear", issue: "SMD-1936", status: "In Progress", status_type: "started", linear_updated_at: "2026-09-25T00:00:00.000Z" })]);
  // tPrev's watermark is NEWER than the head's: only the supersession puts t1 first (second review pass).
  await db.query(`UPDATE thoughts SET supersedes = $2 WHERE id = $1`, [t1, tPrev]);
  const tOrphan = await thought("SMD-9999 — a ticket no row holds · Update 2026-09-21\n\nOpen Brain, noted.");
  await record(tOrphan, [E("Open Brain", "project")]);
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"source": "linear", "ticket": "SMD-9999", "type": "observation", "linear_updated_at": "2026-09-26T00:00:00.000Z"}'::jsonb WHERE id = $1`, [tOrphan]);
  // …and carries the newest watermark of all with no lifecycle: the freshness must not read it (second review pass).
  const tDone = await thought("Open Brain uses Redis, said a settled ticket.");
  await record(tDone, [E("Open Brain", "project"), E("Redis", "tool")], [R("Open Brain", "Redis", "uses")]);
  await stamp(tDone, "Done", "completed");
  // Eleven thoughts now, four of them tied at one entity and no edge, so a
  // read at the default limit of ten would drop one of the four by its uuid —
  // a coin toss per run (the merge's CI run lost tOrphan). Every list in this
  // block is read wide enough to hold every row.
  const wide: GraphOptions = { ...on, limit: 50 };
  const covH = await graphCoverage(run, on);
  assert(covH.thoughts === 11 && covH.with_lifecycle === 8 && covH.done === 5 && covH.last_sync === LATEST && (await graphCoverage(run, open)).weighed === 6,
    `the derived row and the superseded row take the head's lifecycle: 8 of 11 carry one, 5 settled (t1, t5, tSec, tPrev, tDone); the head is the un-superseded row though tPrev's watermark is newer; neither the derived row's own newer watermark nor the lifecycle-less tOrphan's newest is the freshness, the head's is; open weighs t2, t3, t4, t6, t8 and the orphan-ticket tOrphan (${covH.with_lifecycle}/${covH.done}/${covH.last_sync}/${(await graphCoverage(run, open)).weighed})`);
  // The freshness is typed, by brain_info's rule (SMD-2654): a value planted on
  // the head t1 that is no usable instant is passed over, not the max — a
  // far-future one with an offset, a bare date — and two offsets order by the
  // instant they name, not their characters. Each plant would win, or lose, a
  // text max: 11:30+02:00 sorts after the others' 10:00Z yet is 09:30Z, and
  // 08:30-02:00 sorts before them yet is 10:30Z. The head's own is put back.
  const plantHead = async (at: string) => {
    await db.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1`, [t1, JSON.stringify({ linear_updated_at: at })]);
    return (await graphCoverage(run, on)).last_sync;
  };
  const plants = ["9999-12-31T23:00:00-05:00", "2026-10-01", "2026-09-24T11:30:00+02:00", "2026-09-24T08:30:00-02:00"];
  const planted: (string | null)[] = [];
  for (const at of plants) planted.push(await plantHead(at));
  const restored = await plantHead(LATEST);
  assert(planted.join("|") === [SYNCED, SYNCED, SYNCED, "2026-09-24T10:30:00.000Z"].join("|") && restored === LATEST,
    `last_sync passes over a far-future head and a bare date, and orders two offsets by instant, in UTC — the others' ${SYNCED} stands until a later instant beats it (${plants.map((p, i) => `${p} → ${planted[i]}`).join("; ")}; restored ${restored})`);
  const ttH = await topThoughts(run, wide);
  assert(ttH.find((t) => t.id === tSec)!.status === "Done" && ttH.find((t) => t.id === tSec)!.status_type === "completed" && ttH.find((t) => t.id === tPrev)!.status === "Done" && ttH.find((t) => t.id === tOrphan)!.status === null,
    "listed by default, the section row and the superseded row show the head's status, Done — not none and not the In Progress tPrev froze at — and the row derived from an unknown ticket shows none");
  const ttOpenH = await topThoughts(run, { ...wide, status: "open" });
  assert(ttOpenH.every((t) => t.id !== tSec && t.id !== tPrev && t.id !== tDone) && ttOpenH.some((t) => t.id === tOrphan),
    "--status open lists neither the Done ticket's section nor its earlier row nor the Done tDone, and lists the row whose ticket no row holds (its own lifecycle: none)");
  const obAll = (await topEntities(run, on)).byMentions.find((e) => e.id === OB)!;
  const obOpenH = (await topEntities(run, open)).byMentions.find((e) => e.id === OB)!;
  const obDecayH = (await topEntities(run, decay)).byMentions.find((e) => e.id === OB)!;
  assert(obAll.degree === 3 && obOpenH.degree === 2 && obDecayH.degree === 3 && obOpenH.mentions === 4,
    `Open Brain's degree: 3 by default (PostgreSQL, Anita, Redis), 2 under open — Redis is reached by the Done tDone alone, so the filter removes the edge — and 3 under decay, which weighs evidence and leaves neighbours; open mentions 4 (t2, t3, t4, tOrphan) (${obAll.degree}/${obOpenH.degree}/${obDecayH.degree}, ${obOpenH.mentions})`);
  const nOpenH = await neighbourhood(run, [OB], open);
  const nAllH = await neighbourhood(run, [OB], on);
  assert(names(nOpenH).join(",") === "PostgreSQL,Bun,Anita" && nOpenH[0].co_mentions === 2 && nAllH.find((n) => n.name === "PostgreSQL")!.co_mentions === 4 && nAllH.some((n) => n.name === "Redis"),
    `under open the section row adds nothing to PostgreSQL (co 2, not 3) and Redis is no neighbour; by default the section counts (co 4) and Redis is one (${names(nOpenH).join(",")}; ${nAllH.find((n) => n.name === "PostgreSQL")!.co_mentions})`);
  assert((await topThoughts(run, { ...wide, status: "done" })).map((t) => t.id).sort().join() === [t1, t5, t6, t8, tSec, tDone, tPrev, tOrphan].sort().join(),
    "--status done lists the section row and the earlier row with their Done head, the Done tDone, and — passing every filter — the two without a lifecycle and the row whose ticket no row holds");
  // superseded_by (058): tPrev's is t1. A second superseder written later is
  // the one named — the newest, the rule supersededAmong labels search hits
  // with — and at one created_at the greater id is.
  const nsH = await nodeState();
  const tPrev2 = await thought("SMD-1936 — the earlier text, restated.");
  await db.query(`UPDATE thoughts SET supersedes = $2, created_at = (SELECT created_at FROM thoughts WHERE id = $3) + interval '1 hour' WHERE id = $1`, [tPrev2, tPrev, t1]);
  const supLater = (await nodeState([tPrev])).get(tPrev)?.superseded_by;
  await db.query(`UPDATE thoughts SET created_at = (SELECT created_at FROM thoughts WHERE id = $2) WHERE id = $1`, [tPrev2, t1]);
  const supTie = (await nodeState([tPrev])).get(tPrev)?.superseded_by;
  assert(nsH.get(tPrev)?.superseded_by === t1 && nsH.get(t1)?.superseded_by === null && [...nsH.values()].filter((r) => r.superseded_by !== null).length === 1
      && supLater === tPrev2 && supTie === [t1, tPrev2].sort()[1] && nsH.get(tSec)?.open === false && nsH.get(tOrphan)?.open === null && await idsAgree([tPrev, tSec, t1]),
    `superseded_by: tPrev's is t1 and no other thought has one; a later superseder is named instead, and at one created_at the greater id; the section row reads its head's settled lifecycle, the orphan-ticket row none; a named read is the whole read's rows (${supLater === tPrev2}, ${supTie})`);
  await drop(tPrev2);
  await db.query(`UPDATE thoughts SET supersedes = NULL, metadata = metadata - 'issue' WHERE id = $1`, [t1]);
  for (const id of [tSec, tDone, tPrev, tOrphan]) await drop(id);
  assert((await graphCoverage(run, on)).thoughts === 7 && (await graphCoverage(run, on)).entities === 4, "the ticket rows are gone again");

  // ── Startability (SMD-2061). The board of 2026-09-24 as tickets: tP the ADR
  // (backlog) blocked by its spike tQ (unstarted), itself blocked by spike tR
  // (started); tS startable (unstarted, a child of tP — a parent is no
  // blocker). Around them: tV, blocked by tR on tR's side alone (`blocks`,
  // the one direction the sync stated); tW, whose blocked_by was closed (the
  // source dropped it); tX, blocked by an item the brain does not hold; and
  // tPsec, a section derived from tP (`ticket`). The dependency rows are
  // 053's own: record_thought_source and record_source_links.
  const ticket = async (content: string, issue: string, status: string, status_type: string, tool: string) => {
    const id = await thought(content);
    await record(id, [E("Open Brain", "project"), E(tool, "tool")]);
    await db.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1`, [id, JSON.stringify({ source: "linear", issue, status, status_type, linear_updated_at: SYNCED })]);
    await db.query(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'text/markdown')`, [id, issue, content]);
    return id;
  };
  const links = (id: string, ls: [string, string][]) =>
    db.query(`SELECT record_source_links($1::uuid, 'linear', $2::text::jsonb)`, [id, JSON.stringify(ls.map(([relation, target]) => ({ relation, target })))]);
  const tP = await ticket("SMD-7001 — the ADR: Open Brain's log on Kafka.", "SMD-7001", "Backlog", "backlog", "Kafka");
  const tQ = await ticket("SMD-7002 — spike 2: Open Brain writes through Kafka.", "SMD-7002", "Todo", "unstarted", "Kafka");
  const tR = await ticket("SMD-7003 — spike 1: Open Brain replays from NATS.", "SMD-7003", "In Progress", "started", "NATS");
  const tS = await ticket("SMD-7004 — Open Brain's REST search leaks, over NATS.", "SMD-7004", "Todo", "unstarted", "NATS");
  const tV = await ticket("SMD-7005 — Open Brain's Kafka consumer, after spike 1.", "SMD-7005", "Backlog", "backlog", "Kafka");
  const tW = await ticket("SMD-7006 — Open Brain's NATS bridge, once gated.", "SMD-7006", "Backlog", "backlog", "NATS");
  const tX = await ticket("SMD-7007 — Open Brain's Kafka schema, waiting on another team.", "SMD-7007", "Backlog", "backlog", "Kafka");
  // tD is Done, and Linear kept its blocked_by to the still-open tQ: settled, not blocked (first review pass).
  const tD = await ticket("SMD-7008 — Open Brain's Kafka retention, shipped around spike 2.", "SMD-7008", "Done", "completed", "Kafka");
  const tPsec = await thought("SMD-7001 — the ADR · Update 2026-09-24\n\nOpen Brain keeps Kafka.");
  await record(tPsec, [E("Open Brain", "project"), E("Kafka", "tool")]);
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"source": "linear", "ticket": "SMD-7001", "type": "observation"}'::jsonb WHERE id = $1`, [tPsec]);
  const openStart: GraphOptions = { ...wide, status: "open", startable: true };
  // The control's "before": every mode but --startable, rendered before a link exists.
  const beforeAll = render(await graphReport(run, null, wide));
  const beforeOpen = render(await graphReport(run, "Open Brain", { ...wide, status: "open" }));
  const covNoLinks = await graphCoverage(run, openStart);
  assert(covNoLinks.dependencies?.facets === 0 && covNoLinks.dependencies.held === 0 && covNoLinks.dependencies.in_dependencies === 0 && covNoLinks.dependencies.last_link_change === null,
    `before any link, --startable finds no dependency and blocks nothing (${JSON.stringify(covNoLinks.dependencies)})`);
  await links(tP, [["blocked_by", "SMD-7002"]]);
  await links(tQ, [["blocked_by", "SMD-7003"], ["child_of", "SMD-7001"]]);
  await links(tR, [["blocks", "SMD-7002"], ["blocks", "SMD-7005"], ["child_of", "SMD-7001"]]);
  await links(tS, [["child_of", "SMD-7001"]]);
  await links(tW, [["blocked_by", "SMD-7003"]]);
  await links(tW, []);
  await links(tX, [["blocked_by", "SMD-7999"]]);
  await links(tD, [["blocked_by", "SMD-7002"]]);

  // The control: without the flag the dependency read is not in the SQL, and
  // the reports are the ones rendered before the links, byte for byte.
  // Without it the rows are node_lifecycle()'s, which reads thoughts alone;
  // with it node_state()'s (058, SMD-2074). One parameter either way.
  const plainSql = weightsSql({ status: "open", decayDone: false }, []);
  const boundBy = (o: Partial<GraphOptions>) => { const p: unknown[] = []; weightsSql({ status: "open", decayDone: false, ...o }, p); return p.length; };
  assert(plainSql.includes("FROM node_lifecycle()") && !/node_state|thought_facets|thought_sources/.test(plainSql) && plainSql === weightsSql({ status: "open", decayDone: false, startable: false }, [])
      && weightsSql({ status: "open", decayDone: false, startable: true }, []).includes("FROM node_state()") && !weightsSql({ status: "open", decayDone: false, startable: true }, []).includes("node_lifecycle()")
      && [{}, { startable: true }, { decayBlocked: true }, { status: "all" as const, decayDone: true }, { status: "all" as const, decayDone: true, decayBlocked: true }].every((o) => boundBy(o) === 1),
    "weightsSql without --startable reads node_lifecycle() and no node_state, link facet or source row, and with it node_state(); it binds one parameter, the kept types, under every flag");
  assert(render(await graphReport(run, null, wide)) === beforeAll && render(await graphReport(run, "Open Brain", { ...wide, status: "open" })) === beforeOpen && !("dependencies" in (await graphCoverage(run, open))),
    "the default and --status open reports are byte-identical before and after the links: the dependency read is additive, and its coverage is absent without the flag");

  // The Verify case: --status open lists all the open tickets; --startable
  // drops the ADR, its blocked spike and the section derived from the ADR, and
  // keeps the started spike and the startable ticket.
  const listed = async (o: GraphOptions) => new Set((await topThoughts(run, o)).map((t) => t.id));
  const openIds = await listed({ ...wide, status: "open" });
  const startIds = await listed(openStart);
  assert([tP, tQ, tR, tS, tV, tW, tX, tPsec].every((id) => openIds.has(id)), "--status open lists every open ticket, blocked or not — the lifecycle says nothing about dependencies");
  assert(!startIds.has(tP) && !startIds.has(tQ) && startIds.has(tR) && startIds.has(tS),
    "--status open --startable drops tP (blocked by the open tQ) and tQ (blocked by the started tR) and keeps tR and tS — the 2026-09-24 hand analysis, with no hand join");
  assert(!startIds.has(tPsec), "a section derived from a blocked ticket (`ticket`) is blocked with it — a row's blockers are its ticket's");
  assert(!startIds.has(tV), "a `blocks` stated on the blocker's side alone blocks its target: both directions are read");
  assert(startIds.has(tW), "a closed blocked_by (the source dropped it) blocks nothing: only an active link counts");
  assert(startIds.has(tS), "a child_of link — tS under the open tP, and tQ and tR too — makes nobody a blocker: a parent does not gate its children, nor they it");
  assert(!startIds.has(tX), "a blocker the brain does not hold still blocks: nothing says it is settled");
  assert([t2, t3, t4, t6, t8].every((id) => startIds.has(id)), "a thought no dependency names — a ticket the relations never reached, or a hand capture — counts as unblocked");
  const covS = await graphCoverage(run, openStart);
  assert(JSON.stringify({ ...covS.dependencies, last_link_change: null }) === JSON.stringify({ facets: 6, in_dependencies: 7, held: 5, unknown_blockers: 1, last_link_change: null, systems: [{ system: "linear", facets: 6, gates: true }] }) && covS.dependencies!.last_link_change !== null && covS.weighed === 8,
    `coverage: six active dependency facets (tP's, tQ's, tX's and tD's blocked_by, tR's two blocks; the closed one and the child_of links are not); seven thoughts whose ticket a dependency names on either side (tP, tPsec, tQ, tR, tV — named only by tR's blocks, holding no facet — tX, tD; not tS, whose one link is child_of); five held (tP, tPsec, tQ, tV, tX — not the Done tD, which already weighs 0); one blocker nothing settles (SMD-7999); a facet timestamp; eight weigh in (${JSON.stringify(covS.dependencies)}, ${covS.weighed})`);
  // node_state per ticket (058): what --startable weighed. `blockers` is the
  // raw fact and `blocked` the rule: the Done tD keeps its ticket's open
  // blocker and is not blocked (first review pass of SMD-2061, now a column).
  const nsS = await nodeState();
  const heldBy = (id: string) => { const r = nsS.get(id)!; return `${r.blocked}:${JSON.stringify(r.blockers)}:${JSON.stringify(r.unknown_blockers)}`; };
  const linksS = (await db.query<{ system: string; active: boolean; gates: boolean }>(`SELECT system, active, gates FROM node_dependencies()`)).rows;
  assert([tP, tQ, tPsec, tV, tX].map(heldBy).join(" ") === ['true:["SMD-7002"]:null', 'true:["SMD-7003"]:null', 'true:["SMD-7002"]:null', 'true:["SMD-7003"]:null', 'true:["SMD-7999"]:["SMD-7999"]'].join(" ")
      && [tR, tS, tW].map(heldBy).join(" ") === "false:null:null false:null:null false:null:null" && heldBy(tD) === 'false:["SMD-7002"]:null'
      && [...nsS.values()].filter((r) => r.in_dependencies).map((r) => r.thought_id).sort().join() === [tP, tPsec, tQ, tR, tV, tX, tD].sort().join()
      && linksS.length === 7 && linksS.filter((l) => l.active).length === 6 && linksS.every((l) => l.system === "linear" && l.gates) && await idsAgree([tP, tD, tX, t2]),
    `node_state: tP, tQ, tPsec, tV and tX blocked by their open blockers, tX's unknown; tR, tS, tW not; tD settled with its blocker kept; the seven named tickets in_dependencies; node_dependencies() the seven blocks/blocked_by facets, six active, the board gating (${[tP, tQ, tPsec, tV, tX, tD].map(heldBy).join(" ")})`);
  // A settled ticket is settled, not blocked: tD passes --status done and the
  // decay exactly as without the flag, and `held` counts only what the flag
  // took from above 0 in the run — under active, tQ alone (tP, tV and tX are backlog, already 0).
  assert((await listed({ ...wide, status: "done", startable: true })).has(tD) && (await graphCoverage(run, { ...wide, status: "done", startable: true })).dependencies!.held === 0
      && (await graphCoverage(run, { ...wide, status: "done", startable: true })).weighed === (await graphCoverage(run, { ...wide, status: "done" })).weighed,
    "--status done --startable lists the Done tD though its blocker is open, holds nothing back, and weighs in exactly what --status done does");
  assert((await graphCoverage(run, { ...wide, status: "active", startable: true })).dependencies!.held === 1, "under --status active the flag holds back one thought, tQ — the line reports what it did in this run, not every thought with a blocker");
  // The lifecycle counts read 058's status sets, not a slot: the same under
  // every filter and either dependency flag (third review pass of SMD-2061
  // caught a slot miscount; a slot left pointing at the kept types would pass
  // under `all` alone).
  const lc = (c: Awaited<ReturnType<typeof graphCoverage>>) => [c.with_lifecycle, c.unknown_status, c.done, c.last_sync].join();
  const lcs = new Set<string>();
  for (const status of ["all", "open", "active", "done"] as const) for (const dep of [{}, { startable: true }, { decayBlocked: true }]) lcs.add(lc(await graphCoverage(run, { ...wide, status, ...dep })));
  assert(lc(covS) === lc(await graphCoverage(run, { ...wide, status: "open" })) && lcs.size === 1, `the lifecycle counts are one set under every filter, with and without either flag (${[...lcs].join(" | ")})`);
  // An unknown blocker is counted where it holds a thought back: under done,
  // tX (backlog) already weighs 0, so SMD-7999 holds nothing (second review pass).
  assert((await graphCoverage(run, { ...wide, status: "done", startable: true })).dependencies!.unknown_blockers === 0 && covS.dependencies!.unknown_blockers === 1,
    "unknown_blockers: SMD-7999 counts under open, where it holds tX back, and not under done, where tX weighs 0 whatever");
  // The lifecycle line under --startable states the lifecycle's rule as the
  // lifecycle's, and the run's weighed count carries both factors (second review pass).
  const allStart = render(await graphReport(run, null, { ...wide, startable: true }));
  assert(allStart.includes("By its lifecycle every thought weighs 1: a Done ticket counts as a live one") && allStart.includes("With --startable, 11 of 16 thoughts weigh more than 0 in this run.")
      && render(await graphReport(run, null, openStart)).includes("plus every thought without a lifecycle — it passes every filter; less those --startable holds back)"),
    "the lifecycle line beside --startable: 'by its lifecycle' every thought weighs 1, and 11 of 16 weigh in (the five held are out); under --status open the weighed count says the flag took its share");
  // The facet count is the rows the ranking read: a facet whose holder lost
  // its source row blocks nothing and is not counted (second review pass).
  await db.query(`DELETE FROM thought_sources WHERE thought_id = $1`, [tX]);
  const covOrphan = await graphCoverage(run, openStart);
  assert(covOrphan.dependencies!.facets === 5 && covOrphan.dependencies!.held === 4 && (await listed(openStart)).has(tX),
    `a blocked_by whose holder has no source row is read by nothing: tX is startable, and the line counts five facets and four held, agreeing with the ranking (${JSON.stringify(covOrphan.dependencies)})`);
  await db.query(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-7007', content, 'text/markdown') FROM thoughts WHERE id = $1`, [tX]);
  const kafka = (await topEntities(run, openStart)).byMentions;
  assert(!kafka.some((e) => e.name === "Kafka") && kafka.find((e) => e.name === "NATS")!.mentions === 3,
    "the whole graph under --startable is the one the startable thoughts build: every Kafka thought is blocked, so Kafka is not in the run; NATS has tR, tS and tW");
  const rStart = render(await graphReport(run, null, openStart));
  assert(rStart.includes("lifecycle open, startable;") && rStart.includes("as current as board-sync's last passes over both tickets of each (a relation is read from either side, so one removed on the board blocks until both are re-read): 6 active dependency facets; the latest was written or closed ")
      && rStart.includes(". 7 of 16 thoughts belong to a ticket a dependency names; every other thought has none recorded and counts as unblocked. --startable: 5 thoughts with an open blocker weigh 0 in this run; a completed, canceled or duplicate ticket is settled, not blocked, a blocker completed, canceled or duplicate does not block, and a parent is not blocked by its children. 1 blocker of the held thoughts is unsettled only for want of a known status: not in the brain, or with no status_type this tool knows."),
    "the report: the header names the flag, and the dependency line has the source, when the dependencies last moved, the counts, the rules for settled tickets, settled blockers and parents, and the unsettled count");
  assert(!render(await graphReport(run, null, { ...wide, status: "open" })).includes("Dependencies are read"), "…a line printed under --startable alone");
  assert(render(await graphReport(run, "Anita", { ...on, types: ["place"], status: "open", startable: true })).includes("shares a --status open startable thought"), "a subject with no neighbour under the flag is told the flag emptied it");

  // ── Blocked decay (SMD-2181): the same read, the held thoughts sunk to
  // BLOCKED_WEIGHT instead of dropped, and listed with what holds them.
  const openDecay: GraphOptions = { ...wide, status: "open", decayBlocked: true };
  const byId = async (o: GraphOptions) => new Map((await topThoughts(run, o)).map((t) => [t.id, t]));
  const od = await byId(openDecay);
  const heldAs = (id: string) => `${od.get(id)?.weight}:${JSON.stringify(od.get(id)?.blockers)}`;
  assert(BLOCKED_WEIGHT === 0.25 && [tP, tQ, tPsec, tV, tX].map(heldAs).join() === ["0.25:[\"SMD-7002\"]", "0.25:[\"SMD-7003\"]", "0.25:[\"SMD-7002\"]", "0.25:[\"SMD-7003\"]", "0.25:[\"SMD-7999\"]"].join()
      && [tR, tS, tW].map(heldAs).join() === ["1:null", "1:null", "1:null"].join() && !od.has(tD),
    `--status open --decay-blocked lists what --startable drops, at 0.25, each with its open blockers — the derived tPsec its ticket's, tX the unknown one — and the startable tR, tS and tW at 1 with none (${[tP, tQ, tPsec, tV, tX, tR, tS, tW].map(heldAs).join(" ")})`);
  const allDecay = await byId({ ...wide, decayBlocked: true });
  assert(allDecay.get(tD)?.weight === 1 && allDecay.get(tD)?.blockers === null,
    "a Done ticket is settled under the decay as under the filter: tD weighs its lifecycle's 1 and names no blocker, though its blocked_by to the open tQ is active");
  const bothDecays = await byId({ ...wide, decayDone: true, decayBlocked: true });
  assert([t1, tD, tR, tP, tQ].map((id) => bothDecays.get(id)?.weight).join() === "0.25,0.25,1,0.25,0.25" && [...bothDecays.values()].every((t) => t.weight === 1 || t.weight === 0.25),
    "--decay-done --decay-blocked multiplies, and the decays never meet: the settled t1 and tD at 0.25, the started tR at 1, the blocked tP and tQ at 0.25 — no thought at 0.0625");
  const activeDecay = await byId({ ...wide, status: "active", decayBlocked: true });
  assert(!activeDecay.has(tP) && activeDecay.get(tQ)?.weight === 0.25 && (await graphCoverage(run, { ...wide, status: "active", decayBlocked: true })).dependencies!.held === 1,
    "under --status active the decay multiplies the filter: the backlog tP stays at 0, tQ sinks to 0.25, and one thought is counted down-weighted");
  const covD = await graphCoverage(run, openDecay);
  assert(JSON.stringify(covD.dependencies) === JSON.stringify(covS.dependencies) && covD.weighed === (await graphCoverage(run, { ...wide, status: "open" })).weighed && covD.weighed === 13 && lc(covD) === lc(covS),
    `coverage under the decay: the dependency counts are --startable's (five down-weighted, one unknown blocker), thirteen weigh in — --startable's eight and the five it held — and the lifecycle counts are unmoved (${JSON.stringify(covD.dependencies)}, ${covD.weighed})`);
  // The freshness counts a closed facet (058's changed_at): reopen tW's
  // blocked_by and close it again, and the latest change is that close.
  await links(tW, [["blocked_by", "SMD-7003"]]);
  await links(tW, []);
  const closedAt = (await db.query<{ at: Date }>(`SELECT max(valid_until) AS at FROM thought_facets WHERE kind = 'link'`)).rows[0].at;
  const lastChange = (await graphCoverage(run, openStart)).dependencies!.last_link_change;
  assert(lastChange !== null && new Date(lastChange).getTime() === new Date(closedAt).getTime() && (await nodeState([tW])).get(tW)?.blocked === false,
    `the dependency line's freshness is the latest write or close of any blocks/blocked_by facet — a close included — and tW stays unblocked (${lastChange}, ${new Date(closedAt).toISOString()})`);
  // Degree counts neighbours, not evidence: an edge a blocked thought alone
  // evidences stays under the decay, at its weight's worth of support.
  await record(tQ, [E("Open Brain", "project"), E("Kafka", "tool")], [R("Kafka", "Open Brain", "depends_on")]);
  const degrees = async (o: GraphOptions) => (await topEntities(run, o)).byMentions.map((e) => `${e.name}:${e.degree}`).sort().join();
  const kafkaD = (await topEntities(run, { ...wide, decayBlocked: true })).byMentions.find((e) => e.name === "Kafka")!;
  assert((await degrees({ ...wide, decayBlocked: true })) === (await degrees(wide)) && kafkaD.degree === 1 && kafkaD.support === 0.25
      && (await topEntities(run, openDecay)).byMentions.find((e) => e.name === "Kafka")!.mentions === 1.25
      && (await topEntities(run, { ...wide, startable: true })).byMentions.find((e) => e.name === "Open Brain")!.degree! < (await topEntities(run, { ...wide, decayBlocked: true })).byMentions.find((e) => e.name === "Open Brain")!.degree!,
    `degree under --decay-blocked is degree without it, entity by entity — Kafka keeps the edge the blocked tQ evidences, at support 0.25 — and Kafka's mentions under --status open are the weighted sum of tP, tQ, tPsec, tV and tX (1.25); --startable drops the edge (${JSON.stringify(kafkaD)})`);
  // The subject path reads the same weights and columns (first review pass:
  // only the whole-graph path was exercised).
  const subj = await graphReport(run, "Open Brain", openDecay);
  const subjP = subj.thoughts.find((t) => t.id === tP);
  const kafkaN = subj.neighbours!.find((n) => n.name === "Kafka");
  assert(JSON.stringify(subjP?.blockers) === '["SMD-7002"]' && subjP?.weight === 0.25 && kafkaN?.co_mentions === 1.25 && kafkaN?.support === 0.25
      && render(subj).includes("ranked by neighbours mentioned + subject edges evidenced, times the weight:") && / excerpt +blocked by$/m.test(render(subj)),
    `around a subject under --status open --decay-blocked: tP is listed at 0.25 with its blocker, Kafka's co_mentions are the five blocked thoughts at 0.25 each and its support tQ's quarter, and the thought table has the column and the weight heading (${JSON.stringify(kafkaN)})`);
  await record(tQ, [E("Open Brain", "project"), E("Kafka", "tool")]);
  const rBlocked = render(await graphReport(run, null, openDecay));
  const tPline = rBlocked.split("\n").find((l) => l.includes(tP)) ?? "";
  assert(rBlocked.includes("lifecycle open, blocked ×0.25;") && /weight +status +thought .* excerpt +blocked by$/m.test(rBlocked) && /0\.25 +Backlog .* SMD-7002$/.test(tPline) && rBlocked.includes("in-scope edges evidenced, times the weight:")
      && rBlocked.includes(". --decay-blocked: 5 thoughts with an open blocker weigh 0.25 of their lifecycle weight in every count (pre-registered, one weight), and a listed one names its blockers; degree counts neighbours, not evidence, and is unchanged; a completed, canceled or duplicate ticket is settled, not blocked,")
      && rBlocked.includes("1 blocker of the down-weighted thoughts is unsettled") && rBlocked.includes("plus every thought without a lifecycle — it passes every filter; those with an open blocker at 0.25)")
      && render(await graphReport(run, null, { ...wide, decayBlocked: true })).includes("By its lifecycle every thought weighs 1: a Done ticket counts as a live one (--status open|active|done filters; --decay-done down-weights).\n"),
    `the report under the decay: the header names it, the thought table has the weight and a blocked by column (tP's row: ${JSON.stringify(tPline)}), and the dependency and lifecycle lines say what the decay did`);
  // Two blockers, one from each direction: tR's `blocks` and tV's own
  // blocked_by.
  await links(tV, [["blocked_by", "SMD-7001"]]);
  const tVline = render(await graphReport(run, null, openDecay)).split("\n").find((l) => l.includes(tV)) ?? "";
  assert(JSON.stringify((await byId(openDecay)).get(tV)?.blockers) === JSON.stringify(["SMD-7001", "SMD-7003"]) && tVline.endsWith(" SMD-7001, SMD-7003"),
    `a thought held by two blockers lists both, sorted, whichever side stated each — an array in the JSON, "a, b" in the table (${JSON.stringify(tVline)})`);
  await links(tV, [["blocked_by", "SMD-7001"], ["blocked_by", "SMD\n7010"], ...[1, 2, 3, 4, 5, 6, 7].map((n): [string, string] => ["blocked_by", `SMD-710${n}`])]);
  const tVrows = render(await graphReport(run, null, openDecay)).split("\n").filter((l) => l.includes(tV));
  assert(tVrows.length === 1 && tVrows[0].includes("SMD 7010") && tVrows[0].includes("SMD-7107") && !tVrows[0].includes("…") && (await topEntities(run, wide)).byMentions.find((e) => e.name === "Kafka")!.degree === 0,
    `a blocker identity carrying a newline (facet data, untrusted) renders on the row as one space, as every other cell's whitespace does, and ten blockers — nine of its own and tR's blocks — are named in full, the column uncapped (second review pass; third: ten, not nine); and tQ's edge is gone again (${JSON.stringify(tVrows)})`);
  await links(tV, []);
  // A link of another system (SMD-2136's --items writes any): its blocker is
  // named with its system, a linear one bare (fourth review pass). tJ states
  // a lifecycle, so jira gates (SMD-2218), and the unknown PROJ-2 blocks.
  const tJ = await thought("PROJ-1 — Open Brain's Kafka export, in another tracker.");
  await record(tJ, [E("Open Brain", "project"), E("Kafka", "tool")]);
  await db.query(`SELECT record_thought_source($1::uuid, 'jira', 'PROJ-1', 'PROJ-1', 'text/markdown')`, [tJ]);
  await db.query(`SELECT record_source_links($1::uuid, 'jira', '[{"relation": "blocked_by", "target": "PROJ-2"}]'::jsonb)`, [tJ]);
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"status": "Todo", "status_type": "unstarted"}'::jsonb WHERE id = $1`, [tJ]);
  const jira = (await byId(openDecay)).get(tJ);
  assert(JSON.stringify(jira?.blockers) === '["jira:PROJ-2"]' && jira?.weight === 0.25 && JSON.stringify((await byId(openDecay)).get(tP)?.blockers) === '["SMD-7002"]',
    `a blocker of another system is named system:key — PROJ-2 could be anyone's — and a linear one stays bare (${JSON.stringify(jira)})`);
  await drop(tJ);

  // ── Sources (SMD-2218): a system gates only when some row of it states a
  // lifecycle this file knows. One that states none cannot say a blocker is
  // settled, so its links gate nothing rather than block forever, and the
  // line counts them. The items here are shaped as an --items file writes
  // them: a source row of their own system, links of that system, and the
  // status, when stated, on the row (facets.status_type).
  const item = async (system: string, key: string, content: string) => {
    const id = await thought(content);
    await record(id, [E("Open Brain", "project"), E("Kafka", "tool")]);
    await db.query(`SELECT record_thought_source($1::uuid, $2, $3, $4, 'text/markdown')`, [id, system, key, content]);
    return id;
  };
  const blockedBy = (id: string, system: string, targets: string[]) =>
    db.query(`SELECT record_source_links($1::uuid, $2, $3::text::jsonb)`, [id, system, JSON.stringify(targets.map((target) => ({ relation: "blocked_by", target })))]);
  const stateOf = (id: string, status: string, status_type: string) =>
    db.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1`, [id, JSON.stringify({ status, status_type })]);
  const systemsOf = async (o: GraphOptions) => JSON.stringify((await graphCoverage(run, o)).dependencies!.systems);
  const tJ1 = await item("jira", "PROJ-1", "PROJ-1 — Open Brain's Kafka audit, filed in Jira.");
  const tJ2 = await item("jira", "PROJ-2", "PROJ-2 — Open Brain's Kafka quota, filed in Jira.");
  await blockedBy(tJ1, "jira", ["PROJ-2"]);
  const covU = await graphCoverage(run, openStart);
  const decU = (await byId(openDecay)).get(tJ1);
  assert((await listed(openStart)).has(tJ1) && covU.dependencies!.held === 5 && covU.dependencies!.facets === 7 && covU.dependencies!.in_dependencies === 7 && decU?.weight === 1 && decU?.blockers === null
      && JSON.stringify(covU.dependencies!.systems) === JSON.stringify([{ system: "jira", facets: 1, gates: false }, { system: "linear", facets: 6, gates: true }]),
    `a system no row of which states a lifecycle gates nothing: tJ1's blocked_by PROJ-2 is read (seven facets) but holds nothing back, names no ticket, and under the decay tJ1 weighs 1 with no blocker (${JSON.stringify(covU.dependencies)})`);
  const nsJ1 = (await nodeState([tJ1])).get(tJ1)!;
  const jiraGates = (await db.query<{ gates: boolean }>(`SELECT DISTINCT gates FROM node_dependencies() WHERE system = 'jira'`)).rows;
  assert(nsJ1.blocked === false && nsJ1.blockers === null && nsJ1.in_dependencies === false && jiraGates.length === 1 && jiraGates[0].gates === false,
    `node_state: tJ1 unblocked with no blocker and no named ticket; node_dependencies() marks jira's facet not gating (${JSON.stringify(nsJ1)})`);
  // A jira row claiming a Linear ticket borrows that ticket's status in
  // `lifecycle`; the gate reads a row's own statement, so jira still gates
  // nothing (first review pass).
  const tJ3 = await item("jira", "PROJ-3", "PROJ-3 — Open Brain's Kafka rollout, cross-referenced to SMD-7003.");
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"ticket": "SMD-7003"}'::jsonb WHERE id = $1`, [tJ3]);
  assert((await listed(openStart)).has(tJ1) && (await graphCoverage(run, openStart)).dependencies!.systems.find((s) => s.system === "jira")?.gates === false,
    "a status a jira row borrows through a Linear ticket claim (tR's started, via `ticket`) does not make jira gate: tJ1 stays listed");
  await drop(tJ3);
  const rU = render(await graphReport(run, null, openStart));
  assert(rU.includes("Dependencies are read from the blocks / blocked_by link facets their sources state (SMD-1867; jira 1, linear 6), each as current as its source's last passes over both ends of each (a relation is read from either side, so one removed at the source keeps its effect — blocking, where its system gates — until both are re-read): 7 active dependency facets; the latest was written or closed ")
      && rU.includes(". jira states no lifecycle on any row of its own, so its 1 facet gates nothing: a source that states no status_type this tool knows cannot say a blocker is settled (for jira, an --items file states it in facets.status_type, and the status's name in facets.status). 7 of ")
      && rU.includes(" thoughts belong to a ticket a gating dependency names; every other thought has no gating dependency and counts as unblocked."),
    "the line names each source and its facets, says the board's freshness is each source's, and says what the ungated system's facets do and how an --items file settles its blockers");
  await stateOf(tJ2, "In Progress", "started");
  const decG = (await byId(openDecay)).get(tJ1);
  const covG = await graphCoverage(run, openStart);
  assert(!(await listed(openStart)).has(tJ1) && covG.dependencies!.held === 6 && covG.dependencies!.in_dependencies === 9 && decG?.weight === 0.25 && JSON.stringify(decG?.blockers) === '["jira:PROJ-2"]'
      && JSON.stringify(covG.dependencies!.systems) === JSON.stringify([{ system: "jira", facets: 1, gates: true }, { system: "linear", facets: 6, gates: true }])
      && !render(await graphReport(run, null, openStart)).includes("gates nothing"),
    `once a jira row states a lifecycle (tJ2 started), jira gates as the board does: tJ1 is held by the open PROJ-2, named jira:PROJ-2 under the decay, and PROJ-1 and PROJ-2 join the named tickets (${JSON.stringify(covG.dependencies)})`);
  const nsJ1g = (await nodeState([tJ1])).get(tJ1)!;
  assert(nsJ1g.blocked && JSON.stringify(nsJ1g.blockers) === '["jira:PROJ-2"]' && nsJ1g.unknown_blockers === null && nsJ1g.in_dependencies,
    `node_state: once jira gates, tJ1 is blocked by jira:PROJ-2, whose status is known, and its ticket is named (${JSON.stringify(nsJ1g)})`);
  await stateOf(tJ2, "Done", "completed");
  assert((await listed(openStart)).has(tJ1) && (await graphCoverage(run, openStart)).dependencies!.held === 5,
    "a settled jira blocker does not block: tJ2 completed frees tJ1, as a completed Linear blocker frees its ticket");
  await blockedBy(tJ1, "jira", ["PROJ-2", "PROJ-9"]);
  const covK = await graphCoverage(run, openStart);
  assert(!(await listed(openStart)).has(tJ1) && covK.dependencies!.unknown_blockers === 2 && JSON.stringify((await byId(openDecay)).get(tJ1)?.blockers) === '["jira:PROJ-9"]',
    `inside a gating system SMD-2061's rule holds: PROJ-9, which no row holds, blocks tJ1 and is counted beside SMD-7999 (${covK.dependencies!.unknown_blockers} unknown)`);
  const tA = await item("acme", "ACME-1", "ACME-1 — Open Brain's Kafka mirror, filed in Acme.");
  await blockedBy(tA, "acme", ["ACME-2"]);
  // acme's one row states a status_type this file does not know: that is no
  // lifecycle, so acme still gates nothing.
  await stateOf(tA, "Open", "open");
  const rA = render(await graphReport(run, null, openStart));
  assert((await listed(openStart)).has(tA) && (await systemsOf(openStart)) === JSON.stringify([{ system: "acme", facets: 1, gates: false }, { system: "jira", facets: 2, gates: true }, { system: "linear", facets: 6, gates: true }])
      && rA.includes("(SMD-1867; acme 1, jira 2, linear 6)") && rA.includes(". acme states no lifecycle on any row of its own, so its 1 facet gates nothing:") && !rA.includes("jira states no lifecycle"),
    "the gate is per system: jira gating does not make acme gate, whose one status_type (\"open\") is none this file knows — ACME-1 stays listed and the line names acme alone as ungated");
  for (const id of [tJ1, tJ2, tA]) await drop(id);
  assert((await systemsOf(openStart)) === JSON.stringify([{ system: "linear", facets: 6, gates: true }]) && render(await graphReport(run, null, openStart)).includes("Dependencies are read from the board's blocks / blocked_by link facets (SMD-1867), as current as board-sync's last passes"),
    "with the board the only source again the line is SMD-2061's word for word, and the systems list is the board's alone");
  // The line's other branches, on synthetic coverage (first review pass): a
  // board that states no lifecycle, and two ungated systems.
  const dep = (systems: { system: string; facets: number; gates: boolean }[]) =>
    dependencyCaveat({ thoughts: 10 } as Awaited<ReturnType<typeof graphCoverage>>, { facets: systems.reduce((a, s) => a + s.facets, 0), in_dependencies: 0, held: 0, unknown_blockers: 0, last_link_change: null, systems }, { decayBlocked: false });
  const lBoard = dep([{ system: "linear", facets: 2, gates: false }]);
  const lTwo = dep([{ system: "acme", facets: 1, gates: false }, { system: "jira", facets: 2, gates: false }, { system: "linear", facets: 6, gates: true }]);
  assert(lBoard.includes("(SMD-1867; linear 2)") && lBoard.includes(" linear states no lifecycle on any row of its own, so its 2 facets gate nothing: a source that states no status_type this tool knows cannot say a blocker is settled. 0 of 10")
      && lTwo.includes(" acme and jira state no lifecycle on any row of their own, so their 3 facets gate nothing: ") && lTwo.includes("(for acme and jira, an --items file states it in facets.status_type, and the status's name in facets.status)")
      && dep([{ system: "jira", facets: 1, gates: false }, { system: "linear", facets: 2, gates: false }]).includes(" jira and linear state no lifecycle on any row of their own, so their 3 facets gate nothing: a source that states no status_type this tool knows cannot say a blocker is settled (for jira, an --items file")
      && !dep([{ system: "markdown", facets: 1, gates: false }]).includes("--items")
      && dep([]).startsWith("Dependencies are read from the board's blocks / blocked_by link facets (SMD-1867)"),
    `the line: a board stating no lifecycle is named and not sent to --items, which may not claim linear; two ungated systems share one clause, their facets summed; the hint names only the systems an items file may claim — not linear beside jira, nor a pipeline source like markdown (second review pass); no facet at all is the board's line (${JSON.stringify(lBoard)})`);
  assert(render(await graphReport(run, null, openStart)).includes("--startable: 5 thoughts with an open blocker weigh 0 in this run; a completed") && !weightsSql({ status: "open", decayDone: false, startable: true }, []).includes("END AS blockers")
      && weightsSql({ status: "open", decayDone: false, decayBlocked: true }, []).replace(/,\n +CASE WHEN [^\n]* THEN blockers END AS blockers/, "").replace("THEN 0.25 ELSE", "THEN 0 ELSE") === weightsSql({ status: "open", decayDone: false, startable: true }, [])
      && weightsSql({ status: "open", decayDone: false, decayBlocked: true }, []).includes("END AS blockers") && !("blockers" in (await topThoughts(run, openStart))[0]),
    "--startable's line, SQL and rows are SMD-2061's: the decay's SQL is --startable's with the factor at 0.25 and the blockers column, and nothing else (first review pass: this compared weightsSql with itself)");
  const pb = parseArgs(["--decay-blocked"]);
  const pbs = parseArgs(["--decay-blocked", "--status", "open"]);
  const pbd = parseArgs(["--decay-done", "--decay-blocked"]);
  let threwB = "";
  try { weightsSql({ status: "all", decayDone: false, startable: true, decayBlocked: true }, []); } catch (e) { threwB = (e as Error).message; }
  assert(!("error" in pb) && pb.opts.decayBlocked && !pb.opts.startable && !("error" in pbs) && pbs.opts.status === "open" && !("error" in pbd) && pbd.opts.decayDone && pbd.opts.decayBlocked && !DEFAULT_OPTIONS.decayBlocked
      && [["--startable", "--decay-blocked"], ["--decay-blocked", "--startable"]].every((a) => { const r = parseArgs(a); return "error" in r && r.error.includes("--startable already drops them — pass one or the other"); })
      && "error" in parseArgs(["--decay-blocked", "--decay-blocked"]) && threwB.includes("pass one or the other"),
    "--decay-blocked lands alone, beside --status and beside --decay-done, is off by default, is refused beside --startable in either order and twice, and weightsSql refuses the pair");

  // A settled blocker is not a blocker: tR completes, so tQ and tV are free;
  // tP stays blocked by the still-open tQ, and tX by the unknown SMD-7999.
  await db.query(`UPDATE thoughts SET metadata = metadata || '{"status": "Done", "status_type": "completed"}'::jsonb WHERE id = $1`, [tR]);
  const afterIds = await listed(openStart);
  const covR = await graphCoverage(run, openStart);
  assert(afterIds.has(tQ) && afterIds.has(tV) && !afterIds.has(tP) && !afterIds.has(tPsec) && !afterIds.has(tX) && !afterIds.has(tR) && covR.dependencies!.held === 3 && covR.dependencies!.facets === 6,
    `once tR is completed its blocked_by and blocks edges — still active on the board — block nothing: tQ and tV are startable, tP and tPsec still wait on tQ, tX on SMD-7999; tR itself is settled, so --status open drops it (${covR.dependencies!.held} held)`);
  // The flags compose: under --decay-done a blocked unsettled thought weighs 0,
  // a settled one 0.25 whether or not an open blocker hangs off it.
  const decayStart = await topThoughts(run, { ...wide, decayDone: true, startable: true });
  assert(!decayStart.some((t) => t.id === tP) && decayStart.find((t) => t.id === t1)!.weight === 0.25 && decayStart.find((t) => t.id === tR)!.weight === 0.25 && decayStart.find((t) => t.id === tD)?.weight === 0.25 && decayStart.find((t) => t.id === tQ)!.weight === 1,
    "--decay-done --startable multiplies: tP blocked at 0, the settled t1, tR and tD at 0.25 — tD's open blocker changes nothing — the freed tQ at 1");
  const ps = parseArgs(["--startable", "--status", "open"]);
  const psd = parseArgs(["--startable", "--decay-done"]);
  const plain = parseArgs([]);
  assert(!("error" in ps) && ps.opts.startable && ps.opts.status === "open" && !("error" in psd) && psd.opts.startable && psd.opts.decayDone && !("error" in plain) && !plain.opts.startable
      && "error" in parseArgs(["--startable", "--startable"]),
    "--startable lands beside --status and --decay-done, is off by default, and is refused twice");
  for (const id of [tP, tQ, tR, tS, tV, tW, tX, tD, tPsec]) await drop(id);
  assert((await graphCoverage(run, on)).thoughts === 7 && (await graphCoverage(run, on)).entities === 4, "the startability tickets are gone again");

  // The default lists every in-scope entity, an orphan at 0 included — the
  // filter alone drops what no kept thought mentions (first review pass).
  const tZed = await thought("Zed alone.");
  await record(tZed, [E("Zed", "tool")]);
  await db.query(`DELETE FROM thoughts WHERE id = $1`, [tZed]);
  assert((await graphCoverage(run, on)).entities === 5 && (await topEntities(run, on)).byMentions.some((e) => e.name === "Zed" && e.mentions === 0) && !(await topEntities(run, open)).byMentions.some((e) => e.name === "Zed"),
    "an entity whose thought was deleted and not yet pruned is in scope, listed at 0 by default as before, and absent under a filter");
  assert((await topEntities(run, { ...on, decayBlocked: true })).byMentions.some((e) => e.name === "Zed" && e.mentions === 0) && !(await topEntities(run, { ...on, startable: true })).byMentions.some((e) => e.name === "Zed"),
    "…listed at 0 under --decay-blocked too, a decay and not a filter, and absent under --startable, which is one");
  await db.exec(`SELECT prune_orphan_entities()`);
  assert((await graphCoverage(run, on)).entities === 4, "…and pruned away");

  // The flags, and the helpers the SQL rests on.
  const p = parseArgs(["--url", "postgres://x", "Open Brain", "--limit", "5", "--types", "tool,project", "--no-edges", "--keep-numeric", "--json", "--status", "open"]);
  assert(!("error" in p) && p.subject === "Open Brain" && p.opts.limit === 5 && p.opts.types.join() === "tool,project" && !p.opts.edges && !p.opts.excludeNumeric && p.json && p.url === "postgres://x" && p.opts.status === "open" && !p.opts.decayDone, "every flag lands");
  const pd = parseArgs(["--decay-done"]);
  assert(!("error" in pd) && pd.opts.decayDone && pd.opts.status === "all" && !("error" in parseArgs(["--decay-done", "--status", "all"])), "--decay-done lands, alone or with --status all");
  const bare = parseArgs([]);
  assert(!("error" in bare) && bare.subject === null, "no argument is the whole graph");
  for (const [argv, why] of [[["--limit", "0"], "limit"], [["--limit"], "needs a value"], [["--types", "vegetable"], "1 of the 1 given is not one"], [["a", "b"], "one subject"], [["--bogus"], "unknown argument"], [["--types", ""], "is empty"], [["--types", " , "], "none given"],
                             [["--limit", "5", "--limit", "50"], "given twice"], [["--json", "x", "--json"], "given twice"], [[""], "subject is empty"], [["  "], "subject is empty"],
                             [["--limit", "0x10"], "decimal"], [["--limit", "1e2"], "decimal"], [["--limit", " 7"], "decimal"], [["--limit", "7.0"], "decimal"],
                             [["--status", "closed"], "one of all, open, active, done"], [["--status"], "needs a value"], [["--status", "Open"], "one of"], [["--status", "toString"], "one of"], [["--status", "__proto__"], "one of"], [["--decay-done", "--status", "open"], "pass one or the other"], [["--status", "done", "--decay-done"], "already decides them"]] as [string[], string][])
    assert("error" in parseArgs(argv) && (parseArgs(argv) as { error: string }).error.includes(why), `refused: ${argv.join(" ")} (${why})`);
  assert(pgArray(["a", "b"]) === "{a,b}" && pgArray([]) === "{}", "pgArray builds the literal");
  let threw = "";
  try { pgArray(["a b"]); } catch (e) { threw = (e as Error).message; }
  assert(/needs quoting/.test(threw), "…and refuses a value it cannot write unquoted");
  // The numeric rule, shape by shape — bare numbers, ports, addresses and
  // spaced digits in; anything with a letter, or an empty or padded name,
  // out. Postgres is the one engine that reads the pattern since the sixth
  // pass (every rung marks its own rows), so it is asked of Postgres.
  const numeric = async (s: string) => (await db.query<{ m: boolean }>(`SELECT $1 ~ $2 AS m`, [s, NUMERIC_NAME_RE])).rows[0].m;
  for (const [name, expected] of [["021", true], ["11434", true], ["127.0.0.1", true], ["10 000", true], ["0:0", true], ["1.", true],
                                  ["pg16", false], ["smd 1938", false], ["migration 021", false], ["x021", false], ["", false], [" 21", false], ["2 1x", false]] as [string, boolean][])
    assert((await numeric(name)) === expected, `${JSON.stringify(name)} is ${expected ? "" : "not "}a numeric name`);
  const dup = parseArgs(["--types", "tool,tool,tool,tool,tool,tool"]);
  assert(!("error" in dup) && dup.opts.types.join() === "tool", "a repeated type is one type");
  assert(!render(await graphReport(run, null, { ...on, types: ["tool", "tool", "tool", "tool", "tool", "tool"] as GraphOptions["types"] })).includes("every type"),
    "…and six copies of one type are not \"every type\" in the header line — membership, not length (first review pass)");
  assert(render(await graphReport(run, null, on)).includes("scope every type"), "…while the full list is");

  // The whole-graph lists come from one pass, each cut at the limit.
  const two = await topEntities(run, { ...on, limit: 2 });
  assert(names(two.byMentions).join(",") === "Open Brain,PostgreSQL" && names(two.byDegree).join(",") === "Open Brain,PostgreSQL" && two.byMentions.every((e) => !("rm" in e)),
    `…each cut at the limit, the rank columns stripped (${names(two.byMentions).join(",")} / ${names(two.byDegree).join(",")})`);
  const one = await topEntities(run, { ...on, limit: 1, types: ["tool"] });
  assert(names(one.byMentions).join() === "Bun" && names(one.byDegree).join() === "Bun", "…and a row in one list only is in that list only");

  // A fuzzy resolution with several guesses ranks around the FIRST alone
  // (second review pass): "Open Brian" is near "open brain" (0.47) and near a
  // second project "open brains" (0.40) that shares a thought with Bun. Under
  // a union of the guesses Bun would count that thought as a co-mention of the
  // subject; ranked around the first, the neighbourhood is exactly the exact
  // run's.
  const t9 = await thought("Open Brains uses Bun.");
  await record(t9, [E("Open Brains", "project"), E("Bun", "tool")], [R("Open Brains", "Bun", "uses")]);
  const guessed = await graphReport(run, "Open Brian", on);
  assert(guessed.resolution?.how === "fuzzy" && guessed.resolution.subjects.length === 2 && guessed.resolution.subjects[0].id === OB && guessed.resolution.subjects[1].name === "Open Brains",
    `two guesses, the nearer first (${guessed.resolution?.subjects.map((s) => `${s.name} ${s.score.toFixed(2)}`).join(", ")})`);
  assert(guessed.subject_ids.join() === OB, "…and only the first is ranked around");
  const shape = (ns: { name: string; co_mentions: number; support?: number }[] | undefined) => JSON.stringify((ns ?? []).map((n) => [n.name, n.co_mentions, n.support]));
  assert(shape(guessed.neighbours) === shape(r1.neighbours) && guessed.neighbours![2].name === "Bun" && guessed.neighbours![2].co_mentions === 3,
    `…so every neighbour's co_mentions and support are the exact run's — Bun at 3, not 4 (${shape(guessed.neighbours)})`);
  assert(JSON.stringify(guessed.thoughts.map((t) => t.id)) === JSON.stringify(r1.thoughts.map((t) => t.id)), "…and the thoughts are the exact run's");
  const guessedText = render(guessed);
  assert(guessedText.includes("ranked around the first") && /\n {2}▸ project "Open Brain"/.test(guessedText) && /\n {4}project "Open Brains"/.test(guessedText),
    "the report says guesses are ranked around the first and marks which one");
  assert((await graphReport(run, "Open Brain", on)).subject_ids.join() === OB && (await graphReport(run, "Linear", on)).subject_ids.length === 0, "an exact subject is ranked around whole; a miss around nothing");
  await drop(t9);
  assert((await graphCoverage(run, on)).entities === 4, "the extra guess is gone again");

  // The alias rung can return several different names too — two entities the
  // model gave the same alias — and the same rule applies: ranked around the
  // first name's entities, the rest listed (third review pass).
  const t10 = await thought("Supabase Postgres, hosted.");
  await record(t10, [E("Supabase Postgres", "tool", ["Postgres"])]);
  const aliased = await resolveSubject(run, "Postgres", on);
  assert(aliased.how === "alias" && aliased.subjects.length === 2 && aliased.subjects[0].id === PG && aliased.subjects[1].name === "Supabase Postgres",
    `alias: two entities carry the alias, the more-mentioned first (${aliased.subjects.map((s) => s.name).join(", ")})`);
  assert(rankedSubjects(aliased).join() === PG, "…and only the first name's entity is ranked around");
  const aliasedReport = await graphReport(run, "Postgres", on);
  assert(aliasedReport.subject_ids.join() === PG && render(aliasedReport).includes("several names match; ranked around the first") && /\n {4}tool "Supabase Postgres"/.test(render(aliasedReport)),
    "…the report says so and leaves the second unmarked");
  assert(rankedSubjects(exact).join() === OB && rankedSubjects(none).length === 0, "an exact subject is ranked whole; nothing, nothing");
  await drop(t10);

  // A numeric name that IS an entity stops the ladder before the guesses: with
  // a near name "021x" in the graph, "021" must not be guessed past to it
  // (third review pass).
  const t11 = await thought("021x is a tool.");
  await record(t11, [E("021x", "tool")]);
  const near = await resolveSubject(run, "021x", on);
  assert(near.how === "exact" && near.subjects[0].name === "021x", "021x has a letter, so it is a subject under the default scope");
  const stopped = await resolveSubject(run, "021", on);
  assert(stopped.how === "none" && stopped.excluded === true, `021 is not guessed past to 021x: none, excluded (${stopped.how})`);
  assert(render(await graphReport(run, "021", on)).includes("pass --keep-numeric") && (await resolveSubject(run, "021", keep)).how === "exact", "…the flag is named, and kept it is exact");
  const noNeighbour = render(await graphReport(run, "021x", { ...on, types: ["place"] }));
  assert(noNeighbour.includes("No neighbour:") && !noNeighbour.includes("\n\n\n"), "a subject with nothing in scope beside it says so, with one blank line, not two (fourth review pass)");
  const guessedNumeric = await resolveSubject(run, "0219", on);
  assert(guessedNumeric.how === "fuzzy" && guessedNumeric.subjects[0].name === "021x", `a numeric name that is NOT an entity still reaches the guesses (${guessedNumeric.how})`);
  // The fuzzy rung under the same rule as the others: "02" is near "021" (0.4)
  // and near "021x" (0.33); with 021 out of the rule the one guess is 021x,
  // and no guess counts as hidden while a guess in the rule exists.
  const nearNumeric = await resolveSubject(run, "02", on);
  assert(nearNumeric.how === "fuzzy" && nearNumeric.subjects.map((s) => s.name).join() === "021x" && nearNumeric.hidden_guesses === 0,
    `under the rule the one guess for "02" is 021x — 021 is never offered (${nearNumeric.how}, ${nearNumeric.subjects.map((s) => s.name).join(",")})`);
  const nearKept = await resolveSubject(run, "02", keep);
  assert(nearKept.how === "fuzzy" && nearKept.subjects.some((s) => s.name === "021"), `…and kept, 021 is among the guesses (${nearKept.subjects.map((s) => s.name).join(",")})`);
  await drop(t11);
  assert((await graphCoverage(run, on)).entities === 4, "the fixture is back to four");
  // With no near name in the rule's scope, the only guess for "02" is 021: a
  // miss (no entity, exit 1's case — "02" is not 021), and the miss counts the
  // guess the rule hid, so the reader knows --keep-numeric would offer one
  // (seventh review pass: exit 3 is for a subject that IS an entity).
  const onlyNumeric = await resolveSubject(run, "02", on);
  assert(onlyNumeric.how === "none" && onlyNumeric.excluded === false && onlyNumeric.hidden_guesses === 1,
    `a fuzzy near-miss whose only guess is numeric is a miss with one hidden guess, not an exclusion (${onlyNumeric.how}, ${onlyNumeric.excluded}, ${onlyNumeric.hidden_guesses})`);
  const onlyNumericText = render(await graphReport(run, "02", on));
  assert(onlyNumericText.includes("except 1 numeric-named entity the rule hides — --keep-numeric offers it as guesses") && !onlyNumericText.includes("pass --keep-numeric to rank it"),
    "…the miss line counts the hidden guess and does not claim the subject is an entity");
  assert((await resolveSubject(run, "02", keep)).how === "fuzzy", "…and kept, it is a guess");
  assert((await resolveSubject(run, "qqqq", on)).hidden_guesses === 0 && numSubject.hidden_guesses === 0, "a plain miss and an exclusion hide no guess");

  // "Rows in the rule sort first, so a LIMIT keeps them": five numeric near
  // names beside two lettered ones. Without that ordering the fuzzy rung's
  // LIMIT 5 would fill with the numeric rows, every one excluded, and report
  // five hidden guesses and no entity where two guesses exist.
  const t15 = await thought("Five numeric near names and two lettered ones.");
  await record(t15, [E("0211", "tool"), E("0212", "tool"), E("0213", "tool"), E("0214", "tool"), E("0215", "tool"), E("021x", "tool"), E("021y", "tool")]);
  const cut = await resolveSubject(run, "021z", on);
  assert(cut.how === "fuzzy" && cut.subjects.map((s) => s.name).sort().join() === "021x,021y",
    `the two lettered near names are the guesses, the five numeric ones sorted past the limit (${cut.how}: ${cut.subjects.map((s) => s.name).join(",")})`);
  const cutKept = await resolveSubject(run, "021z", keep);
  assert(cutKept.how === "fuzzy" && cutKept.subjects.length === 5, `kept, the limit's five come from all seven (${cutKept.subjects.length})`);
  await drop(t15);

  // Model output is rendered clean: a control sequence in a name never reaches
  // the terminal, and a newline in one never breaks a row (sixth review pass).
  const t14 = await thought("An entity with a hostile name.");
  await record(t14, [E("Evil\u001b[31mName\nSplit", "tool")]);
  const hostile = render(await graphReport(run, null, on));
  assert(!hostile.includes("\u001b") && hostile.includes("Evil[31mName Split"), "the rendered table carries no control character — the escape is gone, its bare text stays — and one space for the newline");
  await drop(t14);

  // A non-numeric name that is an ALIAS of a numeric-named entity is the same
  // stop: the match exists, the rule hid it, exit 3 not 1 (fifth review pass).
  const t13 = await thought("021, the twenty-first migration.");
  await record(t13, [E("021", "person", ["twentyfirst"])]);
  const viaAlias = await resolveSubject(run, "twentyfirst", on);
  assert(viaAlias.how === "none" && viaAlias.excluded === true, `an alias of 021 resolves to none, excluded — not "no alias or merged name" (${viaAlias.how}, ${viaAlias.excluded})`);
  assert((await resolveSubject(run, "twentyfirst", keep)).how === "alias", "…and kept, the alias rung finds it");
  await db.query(`DELETE FROM thoughts WHERE id = $1`, [t13]);
  await db.query(`UPDATE ob1_entities SET aliases = '{}' WHERE id = $1`, [NUM]);
  // The shipped writer back for the sections after, and with it 056's pass
  // over what this one wrote — and the shipped resolver, which 071 redefines
  // after 053 (first review pass: 053's stood until [62]).
  await restoreShipped("record_thought_entities", "source_thought");
}

console.log("\n[45] Migration 049: the agent registry records a capture-only key's scope, and the CHECK still refuses a scope the server does not mint (SMD-1298)");
{
  // 010's CHECK named read and write. resolve_agent() writes the presented
  // scope into ob1_agent_keys; a capture key (SMD-1298) would have failed the
  // CHECK and landed every capture unattributed. Asserted of the LIVE
  // constraint after every file applied.
  const hash = "e".repeat(64);
  const r = (await db.query<{ r: Record<string, unknown> }>(`SELECT resolve_agent($1, 'session-hook', 'capture') AS r`, [hash])).rows[0].r;
  assert(r.ok === true && typeof r.agent_id === "string", `resolve_agent registers a capture-scoped key (${JSON.stringify(r)})`);
  const scope = (await db.query<{ scope: string }>(`SELECT scope FROM ob1_agent_keys WHERE key_hash = $1`, [hash])).rows[0]?.scope;
  assert(scope === "capture", `…and records the scope as presented (${scope})`);
  const again = (await db.query<{ r: Record<string, unknown> }>(`SELECT resolve_agent($1, 'session-hook', 'capture') AS r`, [hash])).rows[0].r;
  assert(again.ok === true && again.agent_id === r.agent_id && again.created === false, "a second request resolves to the same agent");
  // The mirror: the widening admitted one value, not any. The refusal names
  // the constraint, so a caller reading the error knows where the rule lives.
  let refused = "";
  try { await db.query(`SELECT resolve_agent($1, 'stranger', 'admin')`, ["f".repeat(64)]); } catch (e) { refused = (e as Error).message; }
  assert(/ob1_agent_keys_scope_check/.test(refused), `a scope the server does not mint is still refused by the named CHECK (${refused.slice(0, 90)})`);
  // Every CHECK on the scope column ALONE (conkey = {scope}) — the shape 049 drops and preflight reads (ninth and tenth review passes).
  const CHECK_DEF_SQL = `SELECT pg_get_constraintdef(c.oid) AS d FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'scope' WHERE t.relname = 'ob1_agent_keys' AND n.nspname = 'public' AND c.contype = 'c' AND c.conkey = ARRAY[a.attnum]`;
  const def = (await db.query<{ d: string }>(CHECK_DEF_SQL)).rows.map((x) => x.d);
  assert(def.length === 1, `one constraint under the name (${def.length})`);
  assert(/'read'/.test(def[0] ?? "") && /'write'/.test(def[0] ?? "") && /'capture'/.test(def[0] ?? ""), `the live CHECK names read, write and capture (${def[0]})`);
  // Re-applying lands the same shape: still one constraint, still the three.
  await reapply("049");
  const after = (await db.query<{ d: string }>(CHECK_DEF_SQL)).rows.map((x) => x.d);
  assert(after.length === 1 && after[0] === def[0], "re-applying 049 leaves one constraint with the same definition");
  // The two-value rule under ANOTHER name — a restore, a hand-written 010 — is
  // dropped too, else it would stand beside the new one and refuse capture keys still (ninth review pass).
  await db.query(`ALTER TABLE ob1_agent_keys RENAME CONSTRAINT ob1_agent_keys_scope_check TO ob1_agent_keys_scope_check_old`);
  await db.query(`ALTER TABLE ob1_agent_keys DROP CONSTRAINT ob1_agent_keys_scope_check_old`);
  await db.query(`ALTER TABLE ob1_agent_keys ADD CONSTRAINT scope_two_values CHECK (scope IN ('read', 'write')) NOT VALID`); // a capture row exists by now
  await reapply("049");
  const renamed = (await db.query<{ d: string }>(CHECK_DEF_SQL)).rows.map((x) => x.d);
  assert(renamed.length === 1 && renamed[0] === def[0], `049 drops a two-value CHECK under another name and leaves the three-value one alone (${renamed.length} constraint(s))`);
  // A rule spanning scope and another column is not the scope rule: 049 leaves it (tenth review pass — a match on the word dropped it).
  await db.query(`ALTER TABLE ob1_agent_keys ADD CONSTRAINT scope_with_hash CHECK (key_hash IS NOT NULL OR scope IS NULL) NOT VALID`);
  await reapply("049");
  const spanning = (await db.query<{ n: string }>(`SELECT conname AS n FROM pg_constraint WHERE conrelid = 'ob1_agent_keys'::regclass AND contype = 'c' ORDER BY conname`)).rows.map((x) => x.n);
  assert(spanning.includes("scope_with_hash") && spanning.includes("ob1_agent_keys_scope_check"), `a CHECK spanning scope and another column survives 049 beside the scope rule (${spanning.join(", ")})`);
  await db.query(`ALTER TABLE ob1_agent_keys DROP CONSTRAINT scope_with_hash`);
  // The table without its scope column — a hand-built registry — is refused by name, not with a bare "column does not exist" (eleventh review pass).
  await db.query(`ALTER TABLE ob1_agent_keys RENAME COLUMN scope TO scope_gone`);
  let noColumn = "";
  try { await reapply("049"); } catch (e) { noColumn = (e as Error).message; }
  assert(/migration 049 needs 010 \(ob1_agent_keys\.scope\); this schema lacks it/.test(noColumn), `049 on a registry without the column refuses by name (${noColumn.slice(0, 80)})`);
  await db.query(`ALTER TABLE ob1_agent_keys RENAME COLUMN scope_gone TO scope`);
  await reapply("049");
  assert((await db.query<{ d: string }>(CHECK_DEF_SQL)).rows.length === 1, "…and applies again once the column is back");
  const c = (await db.query<{ c: string | null }>(COLUMN_COMMENT_SQL, ["ob1_agent_keys", "scope"])).rows[0]?.c ?? "";
  assert(/\bcapture\b/.test(c) && /SMD-1298/.test(c) && /Recorded rather than enforced/.test(c),
    "the column's live comment names the third scope, the ticket, and keeps 010's rule that the scope is recorded, not enforced");
}

console.log("\n[46] Migration 050: the actor on the row — who wrote the current text, from the key, in metadata where 014's route filters on it; the actor follows the content; the backfill makes the row agree with the log (SMD-1726)");
{
  type Meta = Record<string, unknown>;
  type Bf = { ok: boolean; rows: number; differing: number; awaiting: number };
  type Audit = { action: string; actor_name: string | null; origin: string | null; diff: { content?: { after?: string }; metadata?: Meta & { before?: Meta; after?: Meta } } };
  const metaOf = async (id: string) => one<{ m: Meta | null; u: string }>(`SELECT metadata AS m, updated_at::text AS u FROM thoughts WHERE id = $1::uuid`, [id]);
  /** The two keys as "kind/name", "-" for absent — the shape every assertion below compares. */
  const marks = async (id: string) => { const r = await metaOf(id); return `${r?.m?.actor_kind ?? "-"}/${r?.m?.actor_name ?? "-"}`; };
  const audits = async (id: string) => q<Audit>(`SELECT action, actor_name, origin, diff FROM thought_audit WHERE thought_id = $1::uuid ORDER BY created_at, id`, [id]);
  const auditCount = async () => (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_audit`)).c;
  const cap = async (content: string, envelope: Record<string, unknown>, at: number) =>
    (await one<{ r: { id: string; existed: boolean } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify(envelope), unit(at)])).r;
  const edit = async (id: string, content: string | null, patch: Meta | null, actor: Record<string, unknown> | null) =>
    (await one<{ r: { ok: boolean; error?: string } }>(
      `SELECT update_thought($1::uuid, $2::text, $3::jsonb, NULL, NULL, NULL, $4::jsonb, NULL, NULL, NULL) AS r`,
      [id, content, patch === null ? null : JSON.stringify(patch), actor === null ? null : JSON.stringify(actor)])).r;
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_agents`);
  await db.exec(`SELECT set_agent_kind('op-key', 'operator'); SELECT set_agent_kind('bot-key', 'agent'); SELECT set_agent_kind('imp-key', 'ingested'); SELECT set_agent_kind('id-key', 'agent')`);
  const idKey = (await one<{ r: { agent_id: string } }>(`SELECT resolve_agent($1, 'id-key', 'write') AS r`, ["c".repeat(64)])).r;

  // The shape: a BEFORE row trigger on INSERT OR UPDATE beside 046's writers,
  // reading the envelope through 008's reader and the kind through 046's one
  // lookup; the column's comment names the keys the database owns.
  const trg = await one<{ tgtype: number }>(`SELECT tgtype FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND tgname = 'thoughts_stamp_actor'`);
  assert(trg?.tgtype === 23, `thoughts_stamp_actor is a BEFORE INSERT OR UPDATE row trigger (tgtype ${trg?.tgtype}: row 1 + before 2 + insert 4 + update 16)`);
  const stamp = await src("ob1_stamp_actor()");
  // 055 (SMD-2115) lifts the two arms into ob1_actor_stamp (a new text) and
  // ob1_actor_stamp_kept (the same text); the trigger keeps the pass-through
  // and the same-text detection and calls them, so the pins read the arm.
  // 073 (SMD-1724) moves the arm's body into the 2-argument form (the write's
  // declared trust beside the kind); the 1-argument form calls it with none.
  const arm = await src("ob1_actor_stamp(jsonb, text)");
  assert(/ob1:actor-on-the-row-from-the-key/.test(arm) && /ob1_current_actor\(\)/.test(arm) && /ob1_registry_kind\(v_agent, v_name\)/.test(arm),
    "the stamp's new-text arm carries 050's sentinel, reads the envelope through 008's reader and the kind through 046's one lookup — the three cannot drift");
  assert(/IF v_agent IS NOT NULL OR v_name IS NOT NULL THEN\s+v_kind := ob1_registry_kind/.test(arm), "…and probes the registry only when the envelope names an id or a name (a raw write needs no SELECT on ob1_agents)");
  assert(/NEW\.metadata := ob1_actor_stamp_kept\(NEW\.metadata, OLD\.metadata\)/.test(stamp) && /NEW\.metadata := ob1_actor_stamp\(NEW\.metadata, v_declared\)/.test(stamp) && /content_fingerprint_of\(OLD\.content\)/.test(stamp),
    "…the trigger calls the kept arm on the same text and the new-text arm otherwise, the two-hash detection still its own (055)");
  // 050 redefined no writer and not the audit trigger: the stamp is a trigger
  // of its own beside them.
  const colc = (await one<{ c: string | null }>(COLUMN_COMMENT_SQL, ["thoughts", "metadata"])).c ?? "";
  assert(/actor_kind/.test(colc) && /actor_name/.test(colc) && /050/.test(colc) && /cannot set them/.test(colc), "thoughts.metadata's comment names the two keys the database writes and a caller cannot");
  const bfSrc = await src("backfill_thought_actors(integer)");
  assert(/WHERE a\.action = 'capture' OR a\.fb IS DISTINCT FROM a\.fa/.test(bfSrc) && /content_fingerprint_of\(a\.diff->'content'->>'after'\)\s+AS fa\s+FROM thought_audit a[\s\S]*?OFFSET 0\s+\) a/.test(bfSrc) && /a\.fa IS NOT DISTINCT FROM f\.fp\) DESC,\s+\(a\.action = 'capture' AND NOT bool_or\(a\.texted\) OVER \(\)\) DESC,\s+a\.created_at DESC, a\.seq DESC/.test(bfSrc) && /t\.updated_at IS NOT DISTINCT FROM d\.updated_at/.test(bfSrc),
    "the backfill reads the audit row that changed the text by 003's rule — the trigger's rule — the one whose text stands first, then by created_at, then seq (never seq alone in this ORDER BY: a pre-050 seq is heap order — second review pass; 085's restamp window orders by seq alone, against rows written after 050; 086's vouched capture sorts ahead of a newer reset), and re-checks updated_at on the locked row, so a thought edited since the scan is left to the next pass");
  assert(/\(a\.action = 'capture' AND NOT bool_or\(a\.texted\) OVER \(\)\)\) AS vouched/.test(bfSrc) && /\(a\.action = 'update' AND NOT \(a\.diff \? 'restamped'\) AND NOT \(a\.diff \? 'restamp_reset'\)\) AS texted/.test(bfSrc), "a capture is vouched from the set — no update ever changed the text (086: a restamp and a reset write none) — not from sorting first (fourth review pass)");
  assert(/CROSS JOIN LATERAL \([\s\S]*?THEN content_fingerprint_of\(t\.content\) END AS fp\s+OFFSET 0\) f/.test(bfSrc), "the thought's own text is hashed once per thought behind an OFFSET 0 fence, and each candidate row's two texts once behind another — without them the planner ran the hashes in every place the value is read (third review pass)");
  assert(/COALESCE\(ob1_registry_kind\(w\.canonical_agent_id, w\.name\), w\.actor_kind\)/.test(bfSrc) && /NULLIF\(btrim\(a\.actor_name\), ''\) AS name/.test(bfSrc), "…the registry's kind now first, the audit row's stamp as the fallback — a reclassified key reaches its rows — and the name trimmed as the stamp trims it (first review pass)");
  assert(!/DROP TABLE/.test(bfSrc) && /CREATE TEMP TABLE %I ON COMMIT DROP/.test(bfSrc), "…and names its temp table per call, dropped at commit, with nothing dropped by hand (023's shape; CLAUDE.md's rail)");
  assert(/LOCK TABLE thoughts IN EXCLUSIVE MODE;\s+-- A stamp is not an edit[\s\S]*?ALTER TABLE thoughts DISABLE TRIGGER thoughts_updated_at/.test(bfSrc), "…and takes thoughts IN EXCLUSIVE MODE before holding the trigger off, as 023 does — the ALTER's own lock deadlocked against an edit in flight (run-it, first review pass)");
  assert(/AND \(t\.metadata->>'actor_kind' IS DISTINCT FROM d\.kind/.test(bfSrc), "…and re-checks the marks themselves under the lock, so a row another pass marked meanwhile is neither written nor counted");
  const seqCol = await one<{ is_identity: string; data_type: string }>(`SELECT is_identity, data_type FROM information_schema.columns WHERE table_name = 'thought_audit' AND column_name = 'seq'`);
  assert(seqCol?.is_identity === "YES" && seqCol.data_type === "bigint", "thought_audit gains seq, a bigint identity: the order rows were written in, which created_at (one value per transaction) and id (random) are not");
  assert(/non-DEFAULT value into column "seq"/.test(await refused(`INSERT INTO thought_audit (thought_id, action, diff, seq) VALUES (gen_random_uuid(), 'capture', '{}', 5)`)), "…assigned by the table, not the writer (second review pass: the first spelling of this line passed on `|| true`)");

  // The stamp: from the key, never the payload.
  const op = await cap("050: the operator typed this", { metadata: { source: "mcp" }, actor: { name: "op-key", via: "open-brain" } }, 40);
  assert((await marks(op.id)) === "operator/op-key", `a capture through a classified key carries actor_kind and actor_name in metadata (${await marks(op.id)})`);
  let a = await audits(op.id);
  assert(a.length === 1 && a[0].diff.metadata?.actor_kind === "operator" && a[0].diff.metadata?.actor_name === "op-key" && a[0].actor_name === "op-key",
    "…and the capture's audit row records the stamped metadata: the mark is in the log as it is on the row");
  const claim = await cap("050: an agent claiming to be the operator", { metadata: { actor_kind: "operator", actor_name: "op-key", source: "mcp" }, actor: { name: "bot-key", via: "open-brain" } }, 41);
  assert((await marks(claim.id)) === "agent/bot-key", `a payload's own actor_kind and actor_name are overwritten from the key — the mutant that trusts the payload fails here (${await marks(claim.id)})`);
  assert((await metaOf(claim.id))?.m?.source === "mcp", "…and the rest of the payload's metadata is kept");
  const ghost = await cap("050: an unclassified key claiming a kind", { metadata: { actor_kind: "operator" }, actor: { name: "ghost-key" } }, 42);
  assert((await marks(ghost.id)) === "-/ghost-key", `an unclassified key stamps its name and no kind: the claim removed, nothing invented (${await marks(ghost.id)})`);
  const byId = await cap("050: a writer known by id alone", { metadata: {}, actor: { agent_id: idKey.agent_id } }, 43);
  assert((await marks(byId.id)) === "agent/-", `an envelope carrying only an agent id stamps the id's kind and no name (${await marks(byId.id)})`);
  const badId = await cap("050: a malformed id falls to the name", { metadata: {}, actor: { name: "imp-key", agent_id: "not-a-uuid" } }, 44);
  assert((await marks(badId.id)) === "ingested/imp-key", `a malformed agent_id is no id: the name decides (${await marks(badId.id)})`);
  const RAW = "47474747-4747-4747-8747-474747474747", NUL = "47474747-4747-4747-8747-474747474748", ORPHAN = "47474747-4747-4747-8747-474747474749";
  await db.exec(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${RAW}', '050: a raw insert claiming a kind', '{"actor_kind": "operator", "actor_name": "op-key", "keep": 1}'::jsonb, '${unit(45)}'::vector)`);
  let m = await metaOf(RAW);
  assert(m?.m?.actor_kind === undefined && m?.m?.actor_name === undefined && m?.m?.keep === 1, `a raw write with no envelope keeps neither key — a mutation from outside the server names nobody — and the rest of its metadata (${JSON.stringify(m?.m)})`);
  await db.exec(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${NUL}', '050: a raw insert with null metadata', NULL, '${unit(46)}'::vector)`);
  assert((await metaOf(NUL))?.m === null, "…and a NULL metadata stays NULL: the stamp adds keys, it does not decide the column");

  // The actor follows the content.
  let r = await edit(op.id, null, { topics: ["x"], actor_kind: "agent", actor_name: "bot-key" }, { name: "bot-key" });
  assert(r.ok === true && (await marks(op.id)) === "operator/op-key" && ((await metaOf(op.id))?.m?.topics as string[])?.[0] === "x",
    `a metadata-only edit by another key keeps the mark whatever the patch said, and lands the rest of the patch (${await marks(op.id)})`);
  a = await audits(op.id);
  assert(a.length === 2 && a[1].diff.metadata?.after?.actor_kind === "operator" && a[1].actor_name === "bot-key", "…the audit row shows the patch landing around the mark, under the editor's name");
  r = await edit(op.id, null, { actor_kind: "agent" }, { name: "bot-key" });
  assert(r.ok === true && (await audits(op.id)).length === 2, "…a patch that tries only the two keys changes nothing, so 008 writes no row");
  r = await edit(op.id, "050: the agent rewrote the operator's note", null, { name: "bot-key", via: "open-brain" });
  assert(r.ok === true && (await marks(op.id)) === "agent/bot-key", `an edit that changes the content re-stamps from the editor's key: the text is the agent's now (${await marks(op.id)})`);
  a = await audits(op.id);
  assert(a.length === 3 && a[2].diff.content?.after === "050: the agent rewrote the operator's note" && a[2].diff.metadata?.before?.actor_kind === "operator" && a[2].diff.metadata?.after?.actor_kind === "agent",
    "…and the log holds the handover — content and mark in one diff");
  r = await edit(op.id, "050: the agent rewrote the operator's note", { note: "same text" }, { name: "op-key" });
  assert(r.ok === true && (await marks(op.id)) === "agent/bot-key", "018's unchanged edit — the same text, from the operator's key — keeps the agent's mark: the content did not move");
  const reCap = await cap("050: an agent claiming to be the operator", { metadata: { actor_kind: "ingested", actor_name: "x", extra: true }, actor: { name: "op-key" } }, 41);
  assert(reCap.existed === true && (await marks(claim.id)) === "agent/bot-key" && (await metaOf(claim.id))?.m?.extra === true,
    `a re-capture merges the payload's metadata and keeps the mark: the text is unchanged, so its first writer's — through EXCLUDED, which the INSERT's stamp had already rewritten (${await marks(claim.id)})`);
  await db.exec(`UPDATE thoughts SET content = '050: a raw content update' WHERE id = '${op.id}'`);
  assert((await marks(op.id)) === "-/-", `a raw content update with no envelope removes the mark: nobody vouches for this text (${await marks(op.id)})`);
  await db.exec(`UPDATE thoughts SET embedding = '${unit(47)}'::vector WHERE id = '${claim.id}'`);
  assert((await marks(claim.id)) === "agent/bot-key", "a raw write that leaves the content — a re-embed — leaves the mark");
  r = await edit(claim.id, "050:   AN AGENT claiming to be the operator", null, { name: "op-key" });
  assert(r.ok === true && (await marks(claim.id)) === "agent/bot-key", `the same text by 003's rule — case and whitespace folded, 018's "unchanged" edit — keeps the mark whoever sent it (${await marks(claim.id)}; first review pass)`);
  const ARR = "47474747-4747-4747-8747-474747474751", SCL = "47474747-4747-4747-8747-474747474752";
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', '{"name": "op-key"}', true)`);
    await tx.query(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${ARR}', '050: an array for metadata', '[1]'::jsonb, '${unit(55)}'::vector)`);
    await tx.query(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${SCL}', '050: a scalar for metadata', '"str"'::jsonb, '${unit(56)}'::vector)`);
  });
  assert(JSON.stringify((await metaOf(ARR))?.m) === "[1]" && JSON.stringify((await metaOf(SCL))?.m) === '"str"', "a raw writer's non-object metadata passes the stamp untouched — not mangled into an array of marks, not refused (first review pass)");
  await db.exec(`UPDATE thoughts SET content = '050: an array for metadata, edited' WHERE id = '${ARR}'`);
  assert(JSON.stringify((await metaOf(ARR))?.m) === "[1]", "…on a content edit too");
  // Two content writes in ONE transaction share created_at (now()) and their
  // ids are random: the backfill must still read the later one — by seq.
  const same = await db.transaction(async (tx) => {
    const c = (await tx.query<{ r: { id: string } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, ["050: typed then edited in one transaction", JSON.stringify({ metadata: {}, actor: { name: "op-key" } }), unit(57)])).rows[0].r;
    await tx.query(`SELECT update_thought($1::uuid, $2::text, NULL, NULL, NULL, NULL, $3::jsonb, NULL, NULL, NULL)`, [c.id, "050: edited by the agent in the same transaction", JSON.stringify({ name: "bot-key" })]);
    return c;
  });
  assert((await marks(same.id)) === "agent/bot-key", "in one transaction, a capture then a content edit: the trigger's stamp is the editor's");
  const sameRows = await q<{ created_at: string; seq: number }>(`SELECT created_at::text AS created_at, seq FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq`, [same.id]);
  assert(sameRows.length === 2 && sameRows[0].created_at === sameRows[1].created_at && Number(sameRows[1].seq) > Number(sameRows[0].seq), "…the two audit rows share created_at and differ in seq");
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`UPDATE thoughts SET metadata = metadata - 'actor_kind' - 'actor_name' WHERE id = '${same.id}'`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  assert(((await one<{ r: Bf }>(`SELECT backfill_thought_actors() AS r`)).r.rows >= 1) && (await marks(same.id)) === "agent/bot-key",
    `the backfill reads the same pair by seq and derives the editor, every time — by created_at and id it was a coin flip that rewrote the trigger's stamp (${await marks(same.id)}; first review pass, reproduced 6 of 12)`);
  // …and when seq lies — a pre-050 row's is heap order, and 046's amendments
  // plus a VACUUM put an agent's later rewrite on an earlier page than the
  // operator's capture (second review pass, reproduced) — the text anchors
  // it: the update row whose after-text is the row's text wrote what stands.
  // Planted by hand (OVERRIDING SYSTEM VALUE — the one door to a chosen seq):
  // one created_at for both rows, the rewrite's seq below the capture's.
  const ANCH = "47474747-4747-4747-8747-474747474755";
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_audit; ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${ANCH}', '050: rewritten by the agent, seq inverted', '{}'::jsonb, '${unit(60)}'::vector)`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_audit; ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`INSERT INTO thought_audit (thought_id, action, actor_name, diff, created_at, seq) OVERRIDING SYSTEM VALUE VALUES
    ('${ANCH}', 'capture', 'op-key', '{"metadata": {}}'::jsonb, '2026-01-01 00:00:00+00', 900001),
    ('${ANCH}', 'update', 'bot-key', '{"content": {"before": "050: typed by the operator", "after": "050: rewritten by the agent, seq inverted"}}'::jsonb, '2026-01-01 00:00:00+00', 900000)`);
  await db.exec(`SELECT backfill_thought_actors()`);
  assert((await marks(ANCH)) === "agent/bot-key", `with one created_at and the rewrite's seq BELOW the capture's, the row whose after-text is the thought's text still decides: the agent's (${await marks(ANCH)}; second review pass)`);
  // The same inverted pair, but the text that stands matches neither: the
  // capture sorts first and must NOT stand for it — an update changed the
  // text once, so the capturer's text is gone (fourth review pass, planted).
  const TIE = "47474747-4747-4747-8747-474747474758";
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_audit; ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${TIE}', '050: Z, written unaudited', '{"actor_kind": "operator", "actor_name": "op-key"}'::jsonb, '${unit(65)}'::vector)`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_audit; ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`INSERT INTO thought_audit (thought_id, action, actor_name, diff, created_at, seq) OVERRIDING SYSTEM VALUE VALUES
    ('${TIE}', 'capture', 'op-key', '{"metadata": {}}'::jsonb, '2026-01-02 00:00:00+00', 900003),
    ('${TIE}', 'update', 'bot-key', '{"content": {"before": "050: X", "after": "050: Y"}}'::jsonb, '2026-01-02 00:00:00+00', 900002)`);
  await db.exec(`SELECT backfill_thought_actors()`);
  assert((await marks(TIE)) === "-/-", `a capture sorting above an unmatched update, on a created_at tie with the seq inverted, does not stand for a text nobody logged: nobody does (${await marks(TIE)}; fourth review pass)`);
  // Two rows can both have written the text that stands — X, then Y, then X
  // again, then Y, then X: the second and the fourth edits end on X. Then the
  // order decides, newest first, and the ordering mutant (oldest first) fails
  // here and nowhere else, since the anchor carried every other arm.
  const flip = await cap("050: flip X", { metadata: {}, actor: { name: "op-key" } }, 61);
  await edit(flip.id, "050: flip Y", null, { name: "bot-key" });
  await edit(flip.id, "050: flip X", null, { name: "imp-key" });
  await edit(flip.id, "050: flip Y", null, { name: "op-key" });
  await edit(flip.id, "050: flip X", null, { name: "bot-key" });
  assert((await marks(flip.id)) === "agent/bot-key", "X → Y → X → Y → X through four keys: the trigger's stamp is the last editor's");
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`UPDATE thoughts SET metadata = metadata - 'actor_kind' - 'actor_name' WHERE id = '${flip.id}'`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`SELECT backfill_thought_actors()`);
  assert((await marks(flip.id)) === "agent/bot-key", `…and the backfill, with two update rows whose after-text is the row's text (imp-key's and bot-key's), takes the newer by created_at then seq (${await marks(flip.id)})`);
  // A text nobody logged: the operator's X, the agent's audited rewrite to Y,
  // then Z written with the audit trigger off. Update rows exist and none has
  // the text that stands, so the writer is nobody — as for a thought with no
  // row at all — not the agent, whose text is gone (third review pass).
  const awBefore = (await one<{ r: Bf }>(`SELECT backfill_thought_actors() AS r`)).r.awaiting;
  const unv = await cap("050: unvouched X", { metadata: {}, actor: { name: "op-key" } }, 62);
  await edit(unv.id, "050: unvouched Y", null, { name: "bot-key" });
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_audit; ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`UPDATE thoughts SET content = '050: unvouched Z' WHERE id = '${unv.id}'`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_audit; ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  const unvBf = (await one<{ r: Bf }>(`SELECT backfill_thought_actors() AS r`)).r;
  assert((await marks(unv.id)) === "-/-" && unvBf.awaiting === awBefore,
    `a text no audit row vouches for is nobody's, and does not count as awaiting a classification (${await marks(unv.id)})`);
  // A row 023's batches have not reached — content_fingerprint NULL — re-spelled
  // through update_thought: the column moves from NULL to a value while the
  // text does not change; the mark stays (third review pass: the moved-column
  // shortcut had taken NULL → set for a change of text).
  const LEG = "47474747-4747-4747-8747-474747474756";
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', '{"name": "op-key"}', true)`);
    await tx.query(`INSERT INTO thoughts (id, content, content_fingerprint, metadata, embedding) VALUES ('${LEG}', '050: A Legacy Row', NULL, '{}'::jsonb, '${unit(63)}'::vector)`);
  });
  r = await edit(LEG, "050:   a legacy   ROW", null, { name: "bot-key" });
  // The column stale after a raw content UPDATE, then an unchanged edit
  // through update_thought moves it to the right value: bytes differ, the
  // column moved between two values — and the text did not (fourth review
  // pass: read as a change, it re-stamped, and the backfill stripped it).
  const STALE = "47474747-4747-4747-8747-474747474757";
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', '{"name": "op-key"}', true)`);
    await tx.query(`INSERT INTO thoughts (id, content, content_fingerprint, metadata, embedding) VALUES ('${STALE}', '050: stale, typed by the operator', content_fingerprint_of('050: stale, typed by the operator'), '{}'::jsonb, '${unit(64)}'::vector)`);
  });
  await db.exec(`UPDATE thoughts SET content = '050: stale, rewritten by hand' WHERE id = '${STALE}'`);
  assert((await marks(STALE)) === "-/-", "a raw content UPDATE strips the mark and leaves the fingerprint column stale");
  const staleEdit = await edit(STALE, "050:   STALE, rewritten BY hand", null, { name: "bot-key" });
  assert(staleEdit.ok === true && (await marks(STALE)) === "-/-" && (await one<{ f: string }>(`SELECT content_fingerprint AS f FROM thoughts WHERE id = $1::uuid`, [STALE]))?.f === (await one<{ f: string }>(`SELECT content_fingerprint_of('050: stale, rewritten by hand') AS f`))?.f,
    `an unchanged edit that moves the stale column to the right value keeps the mark as it was — nobody's — while the column is corrected (${await marks(STALE)})`);
  await db.exec(`SELECT backfill_thought_actors()`);
  assert((await marks(STALE)) === "-/-", "…and the backfill agrees: the raw update's row wrote the text that stands, and it names nobody");
  assert(r.ok === true && (await marks(LEG)) === "operator/op-key" && (await one<{ f: string | null }>(`SELECT content_fingerprint AS f FROM thoughts WHERE id = $1::uuid`, [LEG]))?.f !== null,
    `a re-spelling of a row with no fingerprint yet keeps the operator's mark while the column takes its first value (${await marks(LEG)})`);
  assert(/content_fingerprint_of\(OLD\.content\) IS NOT DISTINCT FROM\s+CASE WHEN NEW\.content_fingerprint IS NOT NULL\s+AND NEW\.content_fingerprint IS DISTINCT FROM OLD\.content_fingerprint\s+THEN NEW\.content_fingerprint\s+ELSE content_fingerprint_of\(NEW\.content\) END/.test(stamp),
    "the stamp hashes OLD's text always and trusts NEW's column only when it moved to a value (fourth review pass)");

  // The filter: 014's route reaches the keys through the GIN it already has,
  // on the walk and on the exact branch, and the keyword arm's filter too.
  // The two content edits above went through update_thought with no vector, which
  // nulls the embedding (a re-embed's job); give them one so the walk sees them.
  await db.exec(`UPDATE thoughts SET embedding = '${unit(47)}'::vector WHERE id = '${claim.id}'; UPDATE thoughts SET embedding = '${unit(57)}'::vector WHERE id = '${same.id}'`);
  const op2 = await cap("050: the operator's second note", { metadata: { source: "mcp" }, actor: { name: "op-key" } }, 48);
  const bySaid = await q<{ id: string }>(`SELECT id FROM match_thoughts($1::vector, -1.0, 10, '{"actor_kind": "operator"}'::jsonb)`, [unit(41)]);
  assert(bySaid.length === 1 && bySaid[0].id === op2.id, `match_thoughts under {"actor_kind": "operator"} returns the operator's rows and none of the agent's, the claim's or the unmarked (${bySaid.length})`);
  const byActor = await q<{ id: string }>(`SELECT id FROM match_thoughts($1::vector, -1.0, 10, '{"actor_name": "bot-key"}'::jsonb)`, [unit(41)]);
  assert(byActor.map((x) => x.id).sort().join() === [claim.id, same.id, ANCH].sort().join(), `…and {"actor_name": "bot-key"} the three rows that key wrote — its capture, its edit of the operator's, the planted rewrite (${byActor.length})`);
  const kw = await q<{ id: string }>(`SELECT id FROM search_thoughts_keyword('050:', 50, 0, '{"actor_kind": "agent"}'::jsonb)`);
  assert(kw.map((x) => x.id).sort().join() === [claim.id, byId.id, same.id, ANCH, flip.id].sort().join(), `the keyword arm's filter reaches the same key — the agent's five rows: by name, by id, the edit, the planted rewrite, the flip (${kw.length})`);
  assert((await q(`SELECT id FROM thoughts WHERE metadata @> jsonb_build_object('actor_kind', 'operator'::text)`)).length === 2, "…as does the list tool's containment clause — the operator's second note and the re-spelled legacy row");

  // The backfill: a brain from before 050 — rows unmarked, one with a planted
  // claim, one typed then rewritten, one an unclassified key's, one with no
  // log at all — the stamp trigger off and the audit trigger on, as it was.
  // Raw writes with the actor set, since 060: the write functions stamp in
  // their own bodies (050's arms as functions), so a function-borne write
  // stamps whether or not the trigger is on; a 046-era function's row was a
  // row the trigger audited and nothing stamped, which a raw write is.
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  const rawCap = async (id: string, content: string, metadata: Record<string, unknown>, actor: string, at: number) => {
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify({ name: actor })]);
      await tx.query(`INSERT INTO thoughts (id, content, content_fingerprint, metadata, embedding) VALUES ($1::uuid, $2, content_fingerprint_of($2), $3::jsonb, $4::vector)`, [id, content, JSON.stringify(metadata), unit(at)]);
    });
    return { id };
  };
  const pre1 = await rawCap("47474747-4747-4747-8747-474747474761", "050: pre-050, the operator's", { source: "mcp" }, "op-key", 50);
  const pre2 = await rawCap("47474747-4747-4747-8747-474747474762", "050: pre-050, an agent's with a planted claim", { actor_kind: "operator", actor_name: "op-key" }, "bot-key", 51);
  const pre3 = await rawCap("47474747-4747-4747-8747-474747474763", "050: pre-050, an unclassified key's", {}, "late-key", 52);
  const pre4 = await rawCap("47474747-4747-4747-8747-474747474764", "050: pre-050, typed by the operator then rewritten", {}, "op-key", 53);
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', '{"name": "bot-key"}', true)`);
    await tx.query(`UPDATE thoughts SET content = '050: pre-050, rewritten by an agent', content_fingerprint = content_fingerprint_of('050: pre-050, rewritten by an agent') WHERE id = $1::uuid`, [pre4.id]);
  });
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_audit`);
  await db.exec(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${ORPHAN}', '050: no log, a planted claim', '{"actor_kind": "operator", "actor_name": "op-key", "keep": true}'::jsonb, '${unit(54)}'::vector)`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_audit`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  assert((await marks(pre1.id)) === "-/-" && (await marks(pre2.id)) === "operator/op-key" && (await marks(pre4.id)) === "-/-" && (await marks(ORPHAN)) === "operator/op-key",
    "the fixture: unmarked rows and planted claims, as a brain from before 050 holds them");
  // Two more shapes the run-it reviewer found: an envelope naming a padded or
  // empty key (the audit row keeps it as sent; the stamp trims), and an orphan
  // carrying the two keys as JSON null (`->>` reads NULL, as for absent).
  const PAD = "47474747-4747-4747-8747-474747474753", NULLKEYS = "47474747-4747-4747-8747-474747474754";
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', '{"name": "  op-key  "}', true)`);
    await tx.query(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${PAD}', '050: a padded key name', '{}'::jsonb, '${unit(58)}'::vector)`);
  });
  assert((await marks(PAD)) === "operator/op-key" && (await one<{ n: string }>(`SELECT actor_name AS n FROM thought_audit WHERE thought_id = $1::uuid`, [PAD]))?.n === "  op-key  ", "a padded name is trimmed by the stamp and kept as sent on the audit row");
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_audit; ALTER TABLE thoughts DISABLE TRIGGER thoughts_stamp_actor`);
  await db.exec(`INSERT INTO thoughts (id, content, metadata, embedding) VALUES ('${NULLKEYS}', '050: no log, the keys as json null', '{"actor_kind": null, "actor_name": null, "keep": 2}'::jsonb, '${unit(59)}'::vector)`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_audit; ALTER TABLE thoughts ENABLE TRIGGER thoughts_stamp_actor`);
  const u1 = (await metaOf(pre1.id))?.u;
  const auditsBefore = await auditCount();
  const first = await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('ob1.actor', '{"name": "hand"}', true)`);
    const bf = (await tx.query<{ r: Bf }>(`SELECT backfill_thought_actors(1) AS r`)).rows[0].r;
    const s = (await tx.query<{ a: string | null; b: string | null }>(`SELECT current_setting('ob1.actor', true) AS a, current_setting('ob1.actor_amend', true) AS b`)).rows[0];
    return { bf, s };
  });
  assert(first.bf.ok === true && first.bf.rows === 1 && first.bf.differing === 6 && first.bf.awaiting === 2,
    `p_limit bounds the rows written; the return counts every row that disagrees with the log and every row whose writer waits on a classification (${JSON.stringify(first.bf)})`);
  assert(first.s.a === '{"name": "hand"}' && (first.s.b === "" || first.s.b === null), `…and the pass hands the transaction's actor back as it found it, the amendment setting cleared (${first.s.a}, ${JSON.stringify(first.s.b)})`);
  let bf = (await one<{ r: Bf }>(`SELECT backfill_thought_actors() AS r`)).r;
  assert(bf.rows === 5 && bf.differing === 5 && bf.awaiting === 2, `the rest in one pass (${JSON.stringify(bf)})`);
  m = await metaOf(NULLKEYS);
  assert(!("actor_kind" in (m?.m ?? {})) && !("actor_name" in (m?.m ?? {})) && m?.m?.keep === 2, `the two keys planted as JSON null on a row no log vouches for are removed, not kept as nulls (${JSON.stringify(m?.m)}; run-it, first review pass)`);
  assert((await marks(PAD)) === "operator/op-key", "the padded name's row already agrees with the log — the backfill trims as the stamp does, so it is not rewritten every pass (run-it, first review pass)");
  assert((await marks(pre1.id)) === "operator/op-key", `an unmarked pre-050 row takes its capture's writer (${await marks(pre1.id)})`);
  assert((await marks(pre2.id)) === "agent/bot-key", `a planted claim is corrected to the log's writer (${await marks(pre2.id)})`);
  assert((await marks(pre3.id)) === "-/late-key", `an unclassified writer's row gains the name and waits for the kind (${await marks(pre3.id)})`);
  assert((await marks(pre4.id)) === "agent/bot-key", `the latest CONTENT writer decides, not the capture — the mutant that reads the first row fails here (${await marks(pre4.id)})`);
  m = await metaOf(ORPHAN);
  assert((await marks(ORPHAN)) === "-/-" && m?.m?.keep === true, `a mark no audit row vouches for is stripped, the rest of the metadata kept (${JSON.stringify(m?.m)})`);
  assert((await marks(claim.id)) === "agent/bot-key" && (await marks(byId.id)) === "agent/-" && (await marks(ghost.id)) === "-/ghost-key" && (await marks(op.id)) === "-/-",
    "rows the trigger stamped — by name, by id, an unclassified name, a raw content update — already agree with the log and are not touched (the raw update's row: its content_fingerprint column is stale, so the anchor hashes the text — second review pass)");
  assert((await metaOf(pre1.id))?.u === u1, "updated_at is not bumped: a stamp is not an edit (018's guard and 021's rule read it)");
  assert((await auditCount()) === auditsBefore + 6, `each row written left one audit row, the record the ticket asks for (${(await auditCount()) - auditsBefore})`);
  const bfRow = (await audits(pre1.id)).at(-1);
  assert(bfRow?.action === "update" && bfRow.origin === "backfill_thought_actors" && bfRow.actor_name === null && bfRow.diff.metadata?.after?.actor_kind === "operator" && bfRow.diff.metadata?.before?.actor_kind === undefined,
    `…whose door is the backfill, whose actor is nobody, and whose diff is the mark arriving (${JSON.stringify(bfRow?.origin)}, ${JSON.stringify(bfRow?.actor_name)})`);
  bf = (await one<{ r: Bf }>(`SELECT backfill_thought_actors() AS r`)).r;
  assert(bf.rows === 0 && bf.differing === 0 && bf.awaiting === 2, `a second pass finds nothing: idempotent, as the migration's own call is on re-apply (${JSON.stringify(bf)})`);
  await db.exec(`SELECT set_agent_kind('late-key', 'ingested')`);
  bf = (await one<{ r: Bf }>(`SELECT backfill_thought_actors() AS r`)).r;
  assert(bf.rows === 1 && bf.awaiting === 1 && (await marks(pre3.id)) === "ingested/late-key",
    `once the key is classified the next pass fills its rows from the registry — before 046's backfill has touched the audit row (${JSON.stringify(bf)}, ${await marks(pre3.id)})`);
  // A key classified WRONG and corrected: the audit rows keep the kind they
  // were stamped with (046: history), the marks follow the registry (a view).
  await db.exec(`SELECT set_agent_kind('late-key', 'agent')`);
  bf = (await one<{ r: Bf }>(`SELECT backfill_thought_actors() AS r`)).r;
  assert(bf.rows === 1 && (await marks(pre3.id)) === "agent/late-key" && (await one<{ k: string | null }>(`SELECT actor_kind AS k FROM thought_audit WHERE thought_id = $1::uuid AND action = 'capture'`, [pre3.id]))?.k === null,
    `a reclassified key reaches its rows on the next pass — the registry's kind first, the audit row's stamp only when the registry has none (${await marks(pre3.id)}; first review pass)`);
  assert(/at least 1/.test(await refused(`SELECT backfill_thought_actors(0)`)), "p_limit 0 is refused as a value");
  assert(/^\s*$|actor/.test(String((await one<{ s: string | null }>(`SELECT current_setting('ob1.actor_amend', true) AS s`)).s ?? "")), "the amendment setting is not left on the session");

  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_agents`);
}

console.log("\n[47] Migration 052: thought_changes — one page of the log, oldest first, from a time or a cursor; the keyset walks a tie without a gap or a repeat; each row rendered bounded (SMD-1296)");
{
  type Row = { id: string; created_at: unknown; action: string; thought_id: string; actor_name: string | null; actor_kind: string | null; origin: string | null; source: string | null;
               present: boolean; head: string | null; changed: unknown; metadata_keys: unknown; supersedes_before: string | null; supersedes_after: string | null; derivation: boolean };
  // A text[] reads back as an array, or as its literal on a driver that does not parse the type — one spelling here.
  const arr = (v: unknown): string[] => Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.replace(/^\{|\}$/g, "").split(",").filter(Boolean) : [];
  const ts = (r: Row) => new Date(r.created_at as string).getTime();
  const changes = (args: string, params: unknown[] = []) => q<Row>(`SELECT * FROM thought_changes(${args})`, params);
  // Separate transactions do not promise distinct now() ([9]'s lesson, learned on PGlite's millisecond clock): a few ms
  // between writes keeps each statement's row on its own tick, so the order asserted is the mechanism's, not the clock's.
  const tick = () => new Promise((r) => setTimeout(r, 3));
  const cap = async (content: string, envelope: Record<string, unknown>, at = 1) =>
    String((await one<{ r: { id: string } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify(envelope), unit(at)])).r.id);
  const asActor = (name: string, statement: string) => db.exec(`BEGIN; SELECT set_config('ob1.actor', '${JSON.stringify({ name })}', true); ${statement}; COMMIT`);
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT set_agent_kind('alice', 'operator'); SELECT set_agent_kind('bob', 'agent')`);
  // The log is append-only, so earlier sections' rows stay: every read below starts after the newest of them — a cursor, the strict bound.
  const cursor0 = String((await one<{ id: string }>(`SELECT id FROM thought_audit ORDER BY created_at DESC, id DESC LIMIT 1`)).id);

  const A = await cap("the first note about 052", { metadata: { type: "idea", topics: ["a"] }, actor: { name: "alice" } }, 1); await tick();
  const B = await cap("a second note, replacing the first", { metadata: { type: "idea" }, actor: { name: "bob" }, supersedes: A }, 2); await tick();
  await asActor("bob", `UPDATE thoughts SET content = 'the first note, edited', metadata = metadata || '{"topics": ["b"], "status": "open"}'::jsonb WHERE id = '${A}'`); await tick();
  await db.exec(`UPDATE thoughts SET metadata = metadata || '{"hand": 1}'::jsonb WHERE id = '${B}'`); await tick();
  await asActor("alice", `DELETE FROM thoughts WHERE id = '${A}'`); await tick();
  const C = await cap("a third note, derived from the second", { metadata: {}, actor: { name: "alice" }, derived_from: [B] }, 3); await tick();

  const all = await changes(`NULL, $1::uuid`, [cursor0]);
  assert(all.length === 7, `after the cursor: seven rows — two captures, two edits, a delete, the pointer 025's SET NULL cleared, a third capture (${all.length})`);
  const verbs = all.map((r) => r.action);
  assert(verbs.slice(0, 4).join(",") === "capture,capture,update,update" && verbs[6] === "capture" && [verbs[4], verbs[5]].sort().join(",") === "delete,update",
    `…oldest first: ${verbs.join(", ")} (the delete and the pointer it cleared share one transaction, so one created_at, and read in id order)`);
  assert(all.every((r, i) => i === 0 || ts(all[i - 1]) < ts(r) || (ts(all[i - 1]) === ts(r) && all[i - 1].id < r.id)), "…strictly increasing in (created_at, id)");
  const [capA, capB, editA, handB] = all;
  const delA = all.find((r) => r.action === "delete")!, ptrB = all.slice(4, 6).find((r) => r.action === "update")!, capC = all[6];
  assert(capA.thought_id === A && capA.actor_name === "alice" && capA.actor_kind === "operator" && capA.present === false && capA.head === null && capA.supersedes_after === null && arr(capA.changed).length === 0,
    "the first capture: alice (operator), the thought gone since, so no head and present false, no pointer");
  assert(capB.thought_id === B && capB.actor_name === "bob" && capB.actor_kind === "agent" && capB.present === true && capB.head === "a second note, replacing the first" && capB.supersedes_after === A && capB.supersedes_before === null,
    "the second capture: bob (agent), its current text as the head, and the pointer it was captured with");
  // 050 (SMD-1726): the actor follows the content, so bob's edit of alice's
  // text moves the row's actor_kind and actor_name marks too — two more keys
  // the feed reports, beside the two the statement set — and 073's trust with
  // them (SMD-1724); `type` stays unmoved.
  // (055 records a key's move as a diff key beside these; bob's edit is a raw
  // UPDATE of content, which leaves 003's key stale and so moves none — the
  // log is faithful, not corrective. An edit through update_thought would
  // list content_fingerprint here too; [51] holds that.)
  assert(editA.thought_id === A && editA.actor_name === "bob" && arr(editA.changed).join(",") === "content,metadata" && arr(editA.metadata_keys).join(",") === "actor_kind,actor_name,status,topics,trust" && editA.head === "the first note, edited",
    `the edit: changed content and metadata, the keys that moved (050's two marks, status, topics, 073's trust — not type), the new text as the head (${arr(editA.changed).join("/")}; ${arr(editA.metadata_keys).join("/")})`);
  assert(handB.actor_name === null && handB.actor_kind === null && arr(handB.metadata_keys).join(",") === "hand" && handB.head === null,
    "a raw write with no actor: null name and kind, the one key it added, no head (the content did not move)");
  assert(delA.thought_id === A && delA.actor_name === "alice" && delA.head === "the first note, edited" && delA.present === false && delA.supersedes_before === null,
    "the delete: the previous text as the head, present false, and no pointer of its own");
  assert(ptrB.thought_id === B && ptrB.actor_name === "alice" && arr(ptrB.changed).join(",") === "supersedes" && ptrB.supersedes_before === A && ptrB.supersedes_after === null,
    "the cascade: B's pointer cleared by 025's SET NULL reads as an edit by the deleter with supersedes before A, after null");
  assert(capC.thought_id === C && capC.derivation === true && capB.derivation === false && capC.present === true, "a capture with derived_from says so; one without does not");
  assert(all.every((r) => Number.isFinite(ts(r)) && (r.source === null || typeof r.source === "string")), "created_at and source ride along");

  // Who: keep one key's rows; drop one key's — a row with no actor is not the caller, so it stays.
  assert((await changes(`NULL, $1::uuid, 'alice'`, [cursor0])).length === 4, "p_agent alice: her two captures, the delete and the cascade row it wrote");
  assert((await changes(`NULL, $1::uuid, NULL, 'alice'`, [cursor0])).length === 3, "p_not_agent alice: bob's two and the actorless one");
  assert((await changes(`NULL, $1::uuid, NULL, 'bob'`, [cursor0])).length === 5, "p_not_agent bob: alice's four and the actorless one");
  assert((await changes(`NULL, $1::uuid, NULL, NULL, ARRAY['delete']`, [cursor0])).length === 1 && (await changes(`NULL, $1::uuid, NULL, NULL, ARRAY['capture', 'delete']`, [cursor0])).length === 4,
    "p_actions keeps a subset");
  assert(/unknown action nope; the actions are capture, update, delete and mentions/.test(await refused(`SELECT * FROM thought_changes(NULL, NULL, NULL, NULL, ARRAY['nope'])`)) && /unknown action NULL/.test(await refused(`SELECT * FROM thought_changes(NULL, NULL, NULL, NULL, ARRAY[NULL]::text[])`)),
    "…and refuses a word outside the four (162: capture, update, delete, mentions) or a null element by name");
  assert(/pass a time \(p_since\) or a cursor \(p_after\), not both/.test(await refused(`SELECT * FROM thought_changes(now(), $1::uuid)`, [cursor0])), "a time beside a cursor is refused");
  assert(/no audit row 00000000-0000-4000-8000-0000000000ff; a cursor is the id the previous page ended with/.test(await refused(`SELECT * FROM thought_changes(NULL, '00000000-0000-4000-8000-0000000000ff'::uuid)`)), "a cursor naming no row is refused by name");

  // The walk: pages of five from the cursor — the boundary falls between the two rows that share a created_at.
  const p1 = await changes(`NULL, $1::uuid, NULL, NULL, NULL, 5`, [cursor0]);
  const p2 = await changes(`NULL, $1::uuid, NULL, NULL, NULL, 5`, [p1[p1.length - 1].id]);
  const p3 = await changes(`NULL, $1::uuid, NULL, NULL, NULL, 5`, [p2[p2.length - 1].id]);
  assert(p1.length === 5 && p2.length === 2 && p3.length === 0 && ts(p1[4]) === ts(p2[0]), `pages of five: 5, 2, 0 — the boundary on a tie (${p1.length}, ${p2.length}, ${p3.length}; ${ts(p1[4]) === ts(p2[0]) ? "tied" : "not tied"})`);
  assert(JSON.stringify([...p1, ...p2].map((r) => r.id)) === JSON.stringify(all.map((r) => r.id)), "…and the pages joined are the whole list: no gap, no repeat");
  // Since a time: at or after.
  assert((await changes(`$1::timestamptz`, [all[2].created_at])).filter((r) => all.some((a) => a.id === r.id)).length === 5, "p_since is at-or-after: from the edit's tick, five of the seven");
  // The tail: no bound, the newest three, still oldest first.
  const tail = await changes(`NULL, NULL, NULL, NULL, NULL, 3`);
  assert(JSON.stringify(tail.map((r) => r.id)) === JSON.stringify(all.slice(4).map((r) => r.id)), "no bound: the newest three rows, in the same order the walk gives them");
  // The three filters are spelled once per branch; a mutant that dropped the
  // no-bound copy survived every suite (third review pass), so each branch
  // drives its own copies. The cursor branch's are the counts above.
  const ids = (rows: Row[]) => JSON.stringify(rows.map((r) => r.id));
  assert(ids(await changes(`NULL, NULL, 'bob', NULL, NULL, 2`)) === ids([capB, editA]) && ids(await changes(`NULL, NULL, NULL, 'alice', NULL, 3`)) === ids([capB, editA, handB]) && ids(await changes(`NULL, NULL, NULL, NULL, ARRAY['delete'], 1`)) === ids([delA]),
    "no bound: p_agent, p_not_agent and p_actions each narrow the newest rows");
  const t0 = all[0].created_at;
  assert((await changes(`$1::timestamptz, NULL, 'bob'`, [t0])).length === 2 && (await changes(`$1::timestamptz, NULL, NULL, 'alice'`, [t0])).length === 3 && (await changes(`$1::timestamptz, NULL, NULL, NULL, ARRAY['capture']`, [t0])).length === 3,
    "since a time: p_agent, p_not_agent and p_actions each narrow the rows at or after it");
  assert((await changes(`NULL, $1::uuid, NULL, NULL, NULL, 0`, [cursor0])).length === 1, "p_limit is clamped up to one");

  // A hand-written row cannot break the feed: a metadata side that is not an object, a pointer that is not a uuid.
  await db.exec(`INSERT INTO thought_audit (thought_id, action, diff) VALUES ('${B}', 'update', '{"metadata": {"before": {"a": 1}, "after": [1]}, "supersedes": {"before": "not-a-uuid", "after": 7}}')`);
  const planted = (await changes(`NULL, NULL, NULL, NULL, NULL, 1`))[0];
  assert(planted.thought_id === B && arr(planted.changed).join(",") === "metadata,supersedes" && arr(planted.metadata_keys).length === 0 && planted.supersedes_before === null && planted.supersedes_after === null,
    "a planted row with a non-object metadata side and non-uuid pointers renders with no keys and no pointer, and raises nothing");
  const fn = await one<{ v: string; r: number }>(`SELECT provolatile AS v, prorows AS r FROM pg_proc WHERE proname = 'thought_changes'`);
  assert(fn.v === "s" && Number(fn.r) === 50, "the function is STABLE with ROWS 50");
  await db.exec(`DELETE FROM thoughts`);
}

console.log("\n[48] Migration 053: the source beside the thought — the canonical round-trips and is written once, links are a set the validator shapes and an index holds, an identity resolves, and a structured pass and an extracted pass coexist with the structured row standing (SMD-1867)");
{
  const put = async (content: string, metadata: Record<string, unknown> = {}, supersedes: string | null = null) =>
    (await one<{ id: string }>(`INSERT INTO thoughts (id, content, metadata, content_fingerprint, supersedes) VALUES (gen_random_uuid(), $1, $2::jsonb, content_fingerprint_of($1), $3::uuid) RETURNING id`, [content, JSON.stringify(metadata), supersedes])).id;
  type J = Record<string, unknown>;
  const links = async (id: string, active = true) => q<{ p: J; open: boolean }>(`SELECT payload AS p, valid_until IS NULL AS open FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'link' ${active ? "AND valid_until IS NULL" : ""} ORDER BY payload->>'relation', payload->>'target', created_at`, [id]);
  const mentions = async (id: string) => q<{ name: string; type: string; key: string; c: string }>(`SELECT en.name, en.entity_type AS type, m.extraction_key AS key, m.confidence::text AS c FROM thought_entities m JOIN ob1_entities en ON en.id = m.entity_id WHERE m.thought_id = $1::uuid ORDER BY en.entity_type, en.name`, [id]);
  const edgesOf = async (id: string) => q<{ key: string; relation: string; c: string }>(`SELECT extraction_key AS key, relation, confidence::text AS c FROM ob1_entity_edges WHERE thought_id = $1::uuid ORDER BY relation`, [id]);
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_entities`);

  // The shape: the table and its identity rule, the two indexes, and the
  // functions 053 defines — the two it redefines carry sentinels so a test
  // can tell 053's body from 016's / 042's.
  const cols = (await q<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = 'thought_sources' ORDER BY ordinal_position`)).map((c) => c.column_name);
  assert(cols.join(",") === "thought_id,system,identity,canonical,media_type,canonical_hash,ingest_run,ingested_at", `thought_sources has the eight columns (${cols.join(",")})`);
  const uniq = (await q<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'thought_sources'::regclass AND contype = 'u'`)).map((x) => x.d);
  assert(uniq.length === 1 && /UNIQUE \(system, identity\)/.test(uniq[0]), `an identity names one thought: UNIQUE (system, identity) (${uniq.join("; ")})`);
  const idx = (await q<{ n: string }>(`SELECT indexname AS n FROM pg_indexes WHERE tablename = 'thought_facets' AND indexname LIKE 'thought_facets_link%' ORDER BY 1`)).map((x) => x.n);
  assert(idx.join(",") === "thought_facets_link_active_uniq,thought_facets_link_target_idx", `the active-link unique index and the target probe exist (${idx.join(",")})`);
  const rteSrc = await src("record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)");
  assert(/ob1:structured-wins/.test(rteSrc), `053's record_thought_entities carries the structured-wins sentinel, and its last definer keeps it ([52]; ${lastDefinerOf("record_thought_entities")})`);
  const validatorSrc = await src("thought_facets_validate()");
  assert(/ob1:link-facet/.test(validatorSrc), `…and of thought_facets_validate, whose later definers carry the link-facet sentinel (its last definer ${lastDefinerOf("thought_facets_validate")})`);
  assert(/CASE WHEN v_structured THEN extraction_key = p_extraction_key ELSE extraction_key NOT LIKE 'source:%' END/.test(rteSrc) && (rteSrc.match(/WHERE (?:thought_entities|ob1_entity_edges)\.extraction_key NOT LIKE 'source:%'/g) ?? []).length === 2,
    "the rule is spelled on the key prefix: a source: pass replaces its own rows, an extraction the rest, and both conflict clauses yield to source:");
  assert(/link \(migration 053\)/.test(validatorSrc) && /relation \(migration 084\)/.test(validatorSrc) && LINK_RELATIONS.every((r) => validatorSrc.includes(`'${r}'`)) && LINK_RELATIONS.length === 7, `the validator's hint names the new kind, and every relation the contract names it admits (${LINK_RELATIONS.join(", ")})`);
  const tc = (await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["thought_sources"])).c ?? "";
  assert(/SMD-1867/.test(tc) && /byte for byte/.test(tc) && /derived/.test(tc), "the table's comment states the round-trip rule: the canonical is the truth, the text and links derived");

  // The Linear adapter's output, end to end: N autolinks → zero markup in the
  // text, a references link per distinct target, the canonical intact.
  const out = linearAdapter.map(SAMPLE_ISSUE);
  const t1 = await put(out.text, out.facets);
  const t2 = await put("SMD-1730 — the event shape\nProject: x · Status: Done\nhttps://linear.app/x", { source: "linear", issue: "SMD-1730" });
  const recordSource = async (id: string, form: string, run: string) => (await one<{ r: J }>(`SELECT record_thought_source($1::uuid, $2, $3, $4, $5, $6) AS r`, [id, out.identity.system, out.identity.key, form, out.canonical.mediaType, run])).r;
  const r1 = await recordSource(t1, out.canonical.form, "test@1");
  assert(r1.ok === true && r1.outcome === "inserted", `the canonical is recorded (${JSON.stringify(r1)})`);
  const stored = await one<{ c: string; h: string; hh: string; run: string }>(`SELECT canonical AS c, canonical_hash AS h, encode(sha256(convert_to(canonical, 'UTF8')), 'hex') AS hh, ingest_run AS run FROM thought_sources WHERE thought_id = $1::uuid`, [t1]);
  assert(stored.c === out.canonical.form && /<issue id=/.test(stored.c) && !/<issue/.test((await one<{ c: string }>(`SELECT content FROM thoughts WHERE id = $1::uuid`, [t1])).c), "the stored canonical IS the adapter's, markup included, while the row's text has none — the round trip is the canonical's");
  assert(stored.h === stored.hh && stored.h.length === 64 && stored.run === "test@1", "the hash is the canonical's sha256, written beside it; the run is recorded");
  const r2 = await recordSource(t1, out.canonical.form, "test@2");
  assert(r2.outcome === "unchanged" && (await one<{ run: string }>(`SELECT ingest_run AS run FROM thought_sources WHERE thought_id = $1::uuid`, [t1])).run === "test@1", "the same canonical again writes nothing — not even the run");
  const r3 = await recordSource(t1, out.canonical.form + " ", "test@3");
  assert(r3.outcome === "updated" && (await one<{ run: string }>(`SELECT ingest_run AS run FROM thought_sources WHERE thought_id = $1::uuid`, [t1])).run === "test@3", "a canonical that moved by one byte is updated, with its run");
  await recordSource(t1, out.canonical.form, "test@4");
  const held = (await one<{ r: J }>(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1936', 'x', 'text/plain') AS r`, [t2])).r;
  assert(held.ok === false && held.error === "IDENTITY_HELD" && held.held_by === t1, `an identity another thought holds is refused and the holder named, not re-pointed (${JSON.stringify(held)})`);
  assert(((await one<{ r: J }>(`SELECT record_thought_source(gen_random_uuid(), 'linear', 'SMD-0', 'x', 'text/plain') AS r`)).r).error === "NOT_FOUND", "a thought that is not there is NOT_FOUND");
  assert(/thought_sources_system_check/.test(await refused(`SELECT record_thought_source($1::uuid, 'Linear', 'SMD-1730', 'x', 'text/plain')`, [t2])), "a system that is not one lower-case word is refused by the table's CHECK");

  // Resolution: the table first; the board sync's claim for linear, at the
  // head of a twin chain; nothing for an identity nobody holds.
  const sourceThought = async (system: string, key: string) => (await one<{ id: string | null }>(`SELECT source_thought($1, $2) AS id`, [system, key])).id;
  assert((await sourceThought("linear", "SMD-1936")) === t1, "source_thought resolves through thought_sources");
  assert((await sourceThought("linear", "SMD-1730")) === t2, "…and, for linear, through the sync's metadata.issue claim when no source row exists (SMD-1954's brain)");
  const t2b = await put("SMD-1730 — the event shape (newer)\nProject: x · Status: Done\nhttps://linear.app/x", { source: "linear", issue: "SMD-1730" }, t2);
  assert((await sourceThought("linear", "SMD-1730")) === t2b, "…the head of a twin chain — the row nothing supersedes — not the older twin");
  assert((await sourceThought("linear", "SMD-9999")) === null && (await sourceThought("markdown", "SMD-1730")) === null, "an identity nobody holds resolves to nothing; the claim is linear's alone");

  // Links as a set: the adapter's one references link; the same set again is
  // a no-op; a wider set adds; a narrower set closes (history kept, active
  // gone); malformed, unknown and self-referencing items are dropped and counted.
  const recordLinks = async (id: string, system: string, ls: unknown) => (await one<{ r: J }>(`SELECT record_source_links($1::uuid, $2, $3::jsonb) AS r`, [id, system, JSON.stringify(ls)])).r;
  const l1 = await recordLinks(t1, "linear", out.links);
  assert(JSON.stringify(out.links) === '[{"relation":"references","target":"SMD-1730"}]' && l1.added === 1 && l1.closed === 0 && l1.kept === 0 && l1.dropped === 0, `the adapter's links land: two autolinks to one issue are one references link (${JSON.stringify(l1)})`);
  const first = await links(t1);
  assert(first.length === 1 && first[0].p.origin === "structured" && first[0].p.system === "linear" && first[0].p.target === "SMD-1730", `the validator writes origin = structured (${JSON.stringify(first[0]?.p)})`);
  const l2 = await recordLinks(t1, "linear", out.links);
  assert(l2.added === 0 && l2.closed === 0 && l2.kept === 1 && (await links(t1, false)).length === 1, "the same set again writes nothing — one row, still");
  const l3 = await recordLinks(t1, "linear", [...out.links, { relation: "blocks", target: "SMD-1730" }, { relation: "child_of", target: "SMD-949" }]);
  assert(l3.added === 2 && l3.kept === 1 && l3.closed === 0 && (await links(t1)).length === 3, "a wider set adds what is new and keeps what stood");
  const l4 = await recordLinks(t1, "linear", [{ relation: "child_of", target: "SMD-949" }]);
  const after4 = await links(t1, false);
  assert(l4.closed === 2 && l4.kept === 1 && l4.added === 0 && after4.filter((r) => r.open).length === 1 && after4.filter((r) => !r.open).length === 2, `a narrower set closes the rest — valid_until set, rows kept as history (${after4.filter((r) => !r.open).length} closed)`);
  const l5 = await recordLinks(t1, "linear", [{ relation: "child_of", target: "SMD-949" }, { relation: "references", target: "SMD-1730" }]);
  assert(l5.added === 1 && (await links(t1, false)).length === 4 && (await links(t1)).length === 2, "a link stated again after closing is a new active row beside the closed one");
  const l6 = await recordLinks(t1, "linear", [{ relation: "child_of", target: "SMD-949" }, { relation: "references", target: "SMD-1730" }, { relation: "references", target: "SMD-1936" }, { relation: "loves", target: "SMD-1" }, { relation: "blocks", target: "" }, "junk", { relation: "REFERENCES", target: " SMD-1730 " }]);
  assert(l6.dropped === 5 && l6.kept === 2 && l6.added === 0, `a self-reference, an unknown relation, an empty target, a non-object and a duplicate after normalisation (REFERENCES / padded target) are dropped and counted; the two real links kept (${JSON.stringify(l6)})`);
  const other = await recordLinks(t1, "markdown", [{ relation: "references", target: "Note" }]);
  assert(other.added === 1 && (await links(t1)).length === 3 && (await recordLinks(t1, "linear", [{ relation: "child_of", target: "SMD-949" }, { relation: "references", target: "SMD-1730" }])).closed === 0, "another system's links on the same thought are its own set: a linear pass neither closes nor counts them");
  assert(((await one<{ r: J }>(`SELECT record_source_links(gen_random_uuid(), 'linear', '[]'::jsonb) AS r`)).r).error === "NOT_FOUND", "links on a thought that is not there: NOT_FOUND");
  assert(/must be a JSON array/.test(await refused(`SELECT record_source_links($1::uuid, 'linear', '{}'::jsonb)`, [t1])) && /one lower-case word/.test(await refused(`SELECT record_source_links($1::uuid, 'Linear', '[]'::jsonb)`, [t1])), "a non-array or a malformed system is an error, not a silent no-op");

  // The validator's own refusals, on a raw write; the unique index behind the
  // set; citations untouched beside links.
  const raw = (payload: unknown) => refused(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'link', $2::jsonb)`, [t1, JSON.stringify(payload)]);
  assert(/relation must be references, child_of/.test(await raw({ relation: "loves", system: "linear", target: "SMD-1" })), "a relation outside the six is refused");
  assert(/one lower-case word/.test(await raw({ relation: "blocks", system: "Linear", target: "SMD-1" })), "a system that is not one word is refused");
  assert(/target by identity/.test(await raw({ relation: "blocks", system: "linear", target: "" })) && /target by identity/.test(await raw({ relation: "blocks", system: "linear", target: 7 })), "an empty or non-string target is refused");
  assert(/does not link to itself/.test(await raw({ relation: "references", system: "linear", target: "SMD-1936" })), "a link to the thought's own identity is refused by the validator too");
  assert(/thought_facets_link_active_uniq/.test(await raw({ relation: "child_of", system: "linear", target: "SMD-949" })), "a second active row for one (thought, system, relation, target) is refused by the index — idempotency is the schema's");
  assert(/not a registered facet kind/.test(await refused(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'tag', '{}'::jsonb)`, [t1])), "an unregistered kind is still refused");
  const cit = (await one<{ r: J }>(`SELECT record_citation($1::uuid, $2::uuid, 'rests on it', 'stated') AS r`, [t1, t2])).r;
  assert(cit.ok === true, `a citation beside links still records (${JSON.stringify(cit)})`);
  assert(/needs a non-empty text/.test(await refused(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'citation', $2::jsonb)`, [t1, JSON.stringify({ text: " ", stance: "stated", source_id: t2 })])), "…and 042's own refusals stand in the extended validator's citation branch");

  // The resolution rule. A structured pass writes the project and the label
  // as mentions with no model call; an extraction that names the same label
  // does not displace it and its other rows land; the structured pass re-run
  // replaces only its own rows; an extraction re-run replaces only its own.
  const rte = async (id: string, key: string, ents: unknown, rels: unknown = []) => (await one<{ r: J }>(`SELECT record_thought_entities($1::uuid, $2, $3::jsonb, $4::jsonb, NULL, NULL) AS r`, [id, key, JSON.stringify(ents), JSON.stringify(rels)])).r;
  const structured = out.mentions.map((m) => ({ name: m.name, type: m.type, confidence: 1 }));
  const s1 = await rte(t1, "source:linear", structured);
  assert(s1.ok === true && s1.mentions === 2 && s1.new_entities === 2, `the structured pass writes the project and the label as mentions (${JSON.stringify(s1)})`);
  let m = await mentions(t1);
  assert(m.length === 2 && m.every((x) => x.key === "source:linear" && x.c === "1.00"), `…under source:linear at confidence 1 (${JSON.stringify(m)})`);
  // The same structured set again writes no row: the mentions' extracted_at
  // and the entities' last_seen_at stand where the first pass put them (third
  // review pass, independent read — the pass deleted and re-inserted its own
  // rows every call, and a sync pass over an unchanged ticket stamped the
  // project entity every five minutes).
  const stamps = async () => q<{ x: string; s: string }>(`SELECT m.extracted_at::text AS x, en.last_seen_at::text AS s FROM thought_entities m JOIN ob1_entities en ON en.id = m.entity_id WHERE m.thought_id = $1::uuid ORDER BY en.name`, [t1]);
  const stampsBefore = await stamps();
  await db.query(`SELECT pg_sleep(0.02)`);
  const s1b = await rte(t1, "source:linear", structured);
  assert(s1b.ok === true && s1b.mentions === 0 && s1b.new_entities === 0 && s1b.entities === 2 && JSON.stringify(await stamps()) === JSON.stringify(stampsBefore), `the same structured set again writes nothing: 0 mentions written, extracted_at and last_seen_at unmoved, the two entities still counted (${JSON.stringify(s1b)})`);
  // …nor an entity ROW: the upsert's WHERE holds the tuple where it was (xmin unmoved), so a no-op sync pass leaves no dead tuple per entity (fourth review pass, independent read).
  const xmins = async () => q<{ x: string }>(`SELECT en.xmin::text AS x FROM ob1_entities en JOIN thought_entities m ON m.entity_id = en.id WHERE m.thought_id = $1::uuid ORDER BY en.name`, [t1]);
  const xBefore = await xmins();
  await rte(t1, "source:linear", structured);
  assert(JSON.stringify(await xmins()) === JSON.stringify(xBefore), "…and no entity row is rewritten (xmin unmoved) by a structured pass that brings no new alias");
  await rte(t1, "source:linear", structured.map((x) => (x.type === "topic" ? { ...x, aliases: ["infra"] } : x)));
  assert(JSON.stringify(await xmins()) !== JSON.stringify(xBefore) && (await one<{ a: string[] }>(`SELECT aliases AS a FROM ob1_entities WHERE name = 'infrastructure'`)).a.includes("infra"), "…while a structured pass that brings a new alias writes it");
  const s1c = await rte(t1, "source:linear", [...structured, { name: "Extra Topic", type: "topic", confidence: 1 }]);
  assert(s1c.mentions === 1 && (await mentions(t1)).length === 3, `a wider structured set writes only what is new (${JSON.stringify(s1c)})`);
  const extraSeen = (await one<{ s: string }>(`SELECT last_seen_at::text AS s FROM ob1_entities WHERE name = 'Extra Topic'`)).s;
  const projectSeen = (await one<{ s: string }>(`SELECT last_seen_at::text AS s FROM ob1_entities WHERE name = $1`, [SAMPLE_ISSUE.project!.name])).s;
  assert(extraSeen > projectSeen, "…and a mention written is a sighting (the new topic's last_seen_at is later than the untouched project's)");
  await rte(t1, "source:linear", structured);
  assert((await mentions(t1)).length === 2, "…a narrower set removes the row it no longer names");
  const e1 = await rte(t1, "extract:m@p1", [{ name: "infrastructure", type: "topic", confidence: 0.6 }, { name: "Bob", type: "person", confidence: 0.9 }], [{ from: "Bob", to: "infrastructure", relation: "works_on", confidence: 0.8 }]);
  m = await mentions(t1);
  assert(e1.ok === true && e1.mentions === 1 && e1.edges === 1 && m.length === 3, `the extraction lands its own rows — Bob and one edge — and reports one mention, not two (${JSON.stringify(e1)})`);
  assert(m.find((x) => x.name === "infrastructure")?.key === "source:linear" && m.find((x) => x.name === "infrastructure")?.c === "1.00", "…and the label it also named stays the structured row: source:linear, confidence 1 — structured wins");
  assert(m.find((x) => x.name === "Bob")?.key === "extract:m@p1", "…while Bob is the extraction's");
  const s2 = await rte(t1, "source:linear", structured.filter((x) => x.type === "project"));
  m = await mentions(t1);
  assert(s2.ok === true && m.length === 2 && !m.some((x) => x.name === "infrastructure") && m.some((x) => x.name === "Bob"), `a structured pass that no longer names the label removes ITS row and leaves the extraction's (${m.map((x) => x.name).join(",")})`);
  assert((await edgesOf(t1)).length === 1, "…and the extraction's edge stands (the label entity is kept by it)");
  const e2 = await rte(t1, "extract:m@p1", [{ name: "Alice", type: "person", confidence: 0.7 }]);
  m = await mentions(t1);
  assert(e2.ok === true && m.map((x) => x.name).sort().join(",") === ["Alice", SAMPLE_ISSUE.project!.name].sort().join(",") && !m.some((x) => x.name === "Bob"), `an extraction re-run replaces only the extracted rows — Bob gone, Alice in, the project untouched (${m.map((x) => x.name).join(",")})`);
  assert((await edgesOf(t1)).length === 0, "…its old edge gone with it");

  // The takeover and the standing, on the edge layer as on the mentions: an
  // extraction first, then the structured pass naming the same pair.
  const e3 = await rte(t2, "extract:m@p1", [{ name: "Open Brain", type: "project", confidence: 0.5 }, { name: "Carol", type: "person", confidence: 0.5 }], [{ from: "Carol", to: "Open Brain", relation: "member_of", confidence: 0.5 }]);
  assert(e3.ok === true && e3.edges === 1, "an extraction on a fresh thought lands a mention pair and an edge");
  const s3 = await rte(t2, "source:test", [{ name: "Open Brain", type: "project", confidence: 1 }, { name: "Carol", type: "person", confidence: 1 }], [{ from: "Carol", to: "Open Brain", relation: "member_of", confidence: 1 }]);
  let edges = await edgesOf(t2);
  m = await mentions(t2);
  assert(s3.ok === true && s3.mentions === 2 && s3.edges === 1 && m.every((x) => x.key === "source:test" && x.c === "1.00") && edges.length === 1 && edges[0].key === "source:test" && edges[0].c === "1.00", `a structured pass onto extracted rows takes them over — mentions and the edge (${JSON.stringify(m)} ${JSON.stringify(edges)})`);
  const e4 = await rte(t2, "extract:m@p2", [{ name: "Open Brain", type: "project", confidence: 0.4 }, { name: "Carol", type: "person", confidence: 0.4 }, { name: "Dave", type: "person", confidence: 0.4 }], [{ from: "Carol", to: "Open Brain", relation: "member_of", confidence: 0.4 }, { from: "Dave", to: "Open Brain", relation: "works_on", confidence: 0.4 }]);
  m = await mentions(t2);
  edges = await edgesOf(t2);
  assert(e4.ok === true && e4.mentions === 1 && e4.edges === 1 && m.filter((x) => x.key === "source:test").length === 2 && m.find((x) => x.name === "Dave")?.key === "extract:m@p2", `an extraction onto structured rows leaves them and lands its own (${JSON.stringify(m)})`);
  assert(edges.length === 2 && edges.find((x) => x.relation === "member_of")?.key === "source:test" && edges.find((x) => x.relation === "works_on")?.key === "extract:m@p2", `…the shared edge stays structured, the new one is the extraction's (${JSON.stringify(edges)})`);
  const cleared = await rte(t2, "source:test", []);
  m = await mentions(t2);
  edges = await edgesOf(t2);
  assert(cleared.ok === true && m.length === 1 && m[0].name === "Dave" && edges.length === 1 && edges[0].relation === "works_on", `a structured pass stating nothing removes its own rows only — the extraction's Dave and its works_on edge stand (${m.map((x) => x.name).join(",")}; ${edges.map((x) => x.relation).join(",")})`);
  // The entity the structured rows alone held is pruned; the ones an extracted row still names are not.
  assert(!(await q(`SELECT 1 FROM ob1_entities WHERE name = 'Carol'`)).length && (await q(`SELECT 1 FROM ob1_entities WHERE name = 'Open Brain'`)).length === 1, "Carol, referenced by nothing now, is pruned; Open Brain, the extraction's edge end, stays");

  // Re-applying 053 lands the same shape and the rows stand.
  await reapply("053");
  // 053 re-creates the six-argument record_thought_entities beside 061's
  // seven-argument one, and every positional call is then "function is not
  // unique" — the shipped file, restored, drops it again (its DROP IF EXISTS);
  // and 071's resolver over 053's.
  await restoreShipped("record_thought_entities", "source_thought");
  assert((await links(t1)).length === 3 && (await q(`SELECT 1 FROM thought_sources WHERE thought_id = $1::uuid`, [t1])).length === 1 && /ob1:structured-wins/.test(await src("record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)")), "re-applying 053 (and restoring 061 after it, which drops 053's six-argument form again) keeps every row and every definition");

  // The takeover (first review pass): the board sync's head row for a ticket
  // moves when an older paste becomes the chain's head, so the identity must
  // be able to follow — p_take moves it and names the row it left; without
  // p_take the refusal stands. The structure goes with it (second review
  // pass): the old holder's active linear links are closed and its
  // source:linear mentions removed — its markdown links and its extracted
  // mention stand — so the ticket's edges are read once, on the new head. A
  // self-link the moved identity now makes on the new holder is refused.
  const beforeTake = { links: (await links(t1)).length, mentions: (await mentions(t1)).map((m) => `${m.key}:${m.name}`).sort() };
  assert(beforeTake.links === 3 && beforeTake.mentions.length === 2 && beforeTake.mentions.some((m) => m.startsWith("source:linear:")), `before the takeover the old head carries three active links and a source:linear mention beside the extracted one (${JSON.stringify(beforeTake)})`);
  const took = (await one<{ r: J }>(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1936', 'the same issue, newer head', 'text/plain', 'test@take', true) AS r`, [t2b])).r;
  assert(took.ok === true && took.outcome === "inserted" && took.taken_from === t1, `p_take moves the identity to the new head and names the row it left (${JSON.stringify(took)})`);
  assert((await sourceThought("linear", "SMD-1936")) === t2b && (await q(`SELECT 1 FROM thought_sources WHERE thought_id = $1::uuid`, [t1])).length === 0, "…so the identity resolves to the new holder and the old holder has no source row");
  const afterTake = await links(t1, false);
  assert(afterTake.filter((r) => r.open).length === 1 && afterTake.filter((r) => r.open)[0].p.system === "markdown" && afterTake.filter((r) => !r.open && r.p.system === "linear").length === 4, `…its active linear links are closed (history kept), its markdown link stands (${afterTake.filter((r) => r.open).length} open, ${afterTake.filter((r) => !r.open).length} closed)`);
  const afterMentions = (await mentions(t1)).map((m) => `${m.key}:${m.name}`);
  assert(afterMentions.length === 1 && afterMentions[0] === "extract:m@p1:Alice", `…its source:linear mention is gone and the extracted one stands (${afterMentions.join(",")})`);
  assert(((await one<{ r: J }>(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1936', 'x', 'text/plain', 'test@nt') AS r`, [t1])).r).error === "IDENTITY_HELD", "…and without p_take the old holder is refused in its turn");
  assert(/does not link to itself/.test(await refused(`INSERT INTO thought_facets (thought_id, kind, payload) VALUES ($1::uuid, 'link', '{"relation":"references","system":"linear","target":"SMD-1936"}'::jsonb)`, [t2b])), "the moved identity guards the new holder against a self-link");
  const plain = (await one<{ r: J }>(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1936', 'the same issue, newer head', 'text/plain', 'test@again', true) AS r`, [t2b])).r;
  assert(plain.outcome === "unchanged" && plain.taken_from === null, "p_take with nothing to take is the plain write: unchanged, taken from nobody");
  // A NULL p_take is not a take (fourth review pass: `NOT NULL` is NULL and the guard fell through).
  const nullTake = (await one<{ r: J }>(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-1936', 'x', 'text/plain', NULL, NULL::boolean) AS r`, [t1])).r;
  assert(nullTake.ok === false && nullTake.error === "IDENTITY_HELD" && nullTake.held_by === t2b, `a NULL p_take is refused as IDENTITY_HELD, not read as a take (${JSON.stringify(nullTake)})`);
  // Closing a link is not re-judged: an identity re-pointed onto a link's
  // target since (the same thought, another identity) would otherwise make
  // the row impossible to close and every structure write on the thought fail
  // (fourth review pass, independent read).
  const tA = await put("A note", {});
  await db.query(`SELECT record_thought_source($1::uuid, 'markdown', 'a', 'A', 'text/markdown', 'r')`, [tA]);
  await recordLinks(tA, "markdown", [{ relation: "references", target: "b" }]);
  await db.query(`SELECT record_thought_source($1::uuid, 'markdown', 'b', 'A', 'text/markdown', 'r')`, [tA]);
  const closing = await recordLinks(tA, "markdown", []);
  assert(closing.ok === true && closing.closed === 1 && (await links(tA)).length === 0, `a link to what is now the thought's own identity can still be closed (${JSON.stringify(closing)})`);
  const anew = await recordLinks(tA, "markdown", [{ relation: "references", target: "b" }]);
  assert(anew.ok === true && anew.dropped === 1 && anew.added === 0, `…while stating it anew is dropped as a self-reference (${JSON.stringify(anew)})`);
  // The shortcut is exactly a close (sixth review pass — the mutant that
  // admitted any payload-unchanged UPDATE passed the suite): a re-open of the
  // closed self-link, a move of the row to another thought whose identity is
  // its target, and a kind change beside a close are all judged.
  const closedLink = (await one<{ id: string }>(`SELECT id FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'link' AND valid_until IS NOT NULL`, [tA])).id;
  assert(/does not link to itself/.test(await refused(`UPDATE thought_facets SET valid_until = NULL WHERE id = $1::uuid`, [closedLink])), "re-opening the closed link, now a self-link, is judged and refused");
  const tB = await put("B note", {});
  await db.query(`SELECT record_thought_source($1::uuid, 'markdown', 'c', 'B', 'text/markdown', 'r')`, [tB]);
  const tC = await put("C note", {});
  const onC = (await one<{ r: J }>(`SELECT record_source_links($1::uuid, 'markdown', '[{"relation":"references","target":"c"}]'::jsonb) AS r`, [tC])).r;
  const cLink = (await one<{ id: string }>(`SELECT id FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'link'`, [tC])).id;
  assert(onC.added === 1 && /does not link to itself/.test(await refused(`UPDATE thought_facets SET thought_id = $1::uuid WHERE id = $2::uuid`, [tB, cLink])), "moving a link row onto the thought whose identity it names is judged and refused");
  assert(/a facet keeps its kind: a link is not turned into a citation/.test(await refused(`UPDATE thought_facets SET kind = 'citation', valid_until = now() WHERE id = $1::uuid`, [cLink])), "a kind change beside a close is refused — since 084 no facet changes its kind ([74])");
  assert(((await one<{ r: J }>(`SELECT record_source_links($1::uuid, 'markdown', '[]'::jsonb) AS r`, [tC])).r).closed === 1, "…and the legitimate close still takes the shortcut");
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_entities`);
  // The re-apply above put 053's writer back; the shipped one is 056's.
  await restoreShipped("record_thought_entities");
}

console.log("\n[49] Migration 054: resolve_agent writes a key's row only when last_used_at is stale or the scope changed, and a revoked key is still refused (SMD-2090)");
{
  // The sequential half: which lookups write the row. A write is seen by the
  // row's xmin moving (every UPDATE makes a new row version), not only by
  // last_used_at, so a write of the same value still counts. The concurrent
  // half — a held row, a revocation committing mid-wait — needs two sessions
  // and is db/test-live.ts [24].
  type R = { ok: boolean; error?: string; agent_id?: string; created?: boolean };
  const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
  const look = async (hash: string, label: string, scope: string | null) =>
    (await one<{ r: R }>(`SELECT resolve_agent($1, $2, $3) AS r`, [hash, label, scope])).r;
  const row = async (hash: string) =>
    one<{ x: string; used: string | null; scope: string | null }>(`SELECT xmin::text AS x, last_used_at::text AS used, scope FROM ob1_agent_keys WHERE key_hash = $1`, [hash]);
  const age = (hash: string, interval: string | null) =>
    db.query(`UPDATE ob1_agent_keys SET last_used_at = ${interval === null ? "NULL" : `now() - $2::interval`} WHERE key_hash = $1`, interval === null ? [hash] : [hash, interval]);

  const src = String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'resolve_agent(text, text, text)'::regprocedure`)).s);
  assert(/ob1:stale-only-touch/.test(src), `resolve_agent's body carries the stale-only-touch sentinel (its last definer ${lastDefinerOf("resolve_agent")})`);

  const K = "a1".repeat(32);
  const first = await look(K, "touch-key", "write");
  assert(first.ok === true && first.created === true, `a first sight registers the key, as 010 did (${JSON.stringify(first)})`);
  const r0 = await row(K);
  const again = await look(K, "touch-key", "write");
  const r1 = await row(K);
  assert(again.ok === true && again.agent_id === first.agent_id && r1.x === r0.x && r1.used === r0.used,
    `a lookup of a key used moments ago, presenting the recorded scope, answers ok and writes nothing (xmin ${r0.x} → ${r1.x})`);
  assert((await look(K, "touch-key", null)).ok === true && (await row(K)).x === r0.x, "…nor does one presenting no scope");

  await age(K, "4 minutes");
  const r2 = await row(K);
  await look(K, "touch-key", "write");
  assert((await row(K)).x === r2.x, "a last use four minutes ago is fresh: no write");
  await age(K, "6 minutes");
  const r3 = await row(K);
  await look(K, "touch-key", "write");
  const r4 = await row(K);
  const moved = (await one<{ fresh: boolean }>(`SELECT last_used_at > now() - interval '1 minute' AS fresh FROM ob1_agent_keys WHERE key_hash = $1`, [K])).fresh;
  assert(r4.x !== r3.x && moved, `one six minutes ago is stale: the lookup writes last_used_at again (${r3.used} → ${r4.used})`);
  await age(K, null);
  const r5 = await row(K);
  await look(K, "touch-key", "write");
  assert((await row(K)).x !== r5.x && (await row(K)).used !== null, "a NULL last_used_at is written");
  // A use recorded in the future — a clock stepped back, a skewed restore — would never go stale; it is written.
  await db.query(`UPDATE ob1_agent_keys SET last_used_at = now() + interval '1 hour' WHERE key_hash = $1`, [K]);
  const rF = await row(K);
  await look(K, "touch-key", "write");
  const futureNow = (await one<{ ok: boolean }>(`SELECT last_used_at <= now() AS ok FROM ob1_agent_keys WHERE key_hash = $1`, [K])).ok;
  assert((await row(K)).x !== rF.x && futureNow, `a last_used_at an hour in the future is written back to now (${rF.used} → ${(await row(K)).used})`);

  // A scope change is written however fresh the use: the column shows a privilege change (010, 049).
  const r6 = await row(K);
  await look(K, "touch-key", "read");
  const r7 = await row(K);
  assert(r7.x !== r6.x && r7.scope === "read", `a key presenting another scope is written at once, fresh or not (${r6.scope} → ${r7.scope})`);
  assert((await look(K, "touch-key", "read")).ok === true && (await row(K)).x === r7.x, "…and the next lookup with that scope writes nothing");

  // A rename is still followed on a fresh key: the label lives on ob1_agents, not in the skipped write.
  const renamed = (await one<{ r: R & { label?: string } }>(`SELECT resolve_agent($1, 'touch-key-renamed', 'read') AS r`, [K])).r;
  assert(renamed.ok === true && renamed.label === "touch-key-renamed" && renamed.agent_id === first.agent_id && (await row(K)).x === r7.x,
    `a rename on a fresh key moves the label and keeps the agent, and writes no key row (${JSON.stringify(renamed)})`);

  await db.query(`SELECT revoke_agent_key($1, 'SMD-2090 schema')`, [K]);
  const revoked = await look(K, "touch-key-renamed", "read");
  assert(revoked.ok === false && revoked.error === "REVOKED" && revoked.agent_id === first.agent_id, `a revoked key is refused, its agent id attached (${JSON.stringify(revoked)})`);

  const fnComment = (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, ["resolve_agent(text, text, text)"])).c ?? "";
  const colComment = (await one<{ c: string | null }>(COLUMN_COMMENT_SQL, ["ob1_agent_keys", "last_used_at"])).c ?? "";
  assert(/five minutes/.test(fnComment) && /SMD-2090/.test(fnComment) && /REVOKED/.test(fnComment) && /to within five minutes/.test(colComment) && /SMD-2090/.test(colComment),
    "the function's comment states the stale-only write and the revocation answer, and last_used_at's states its new meaning");

  // The guard: a registry without the column the body now reads is refused by name, not left to fail at the first lookup.
  await db.query(`ALTER TABLE ob1_agent_keys RENAME COLUMN last_used_at TO last_used_gone`);
  let noColumn = "";
  try { await reapply("054"); } catch (e) { noColumn = (e as Error).message; }
  assert(/migration 054 needs 010 \(ob1_agent_keys\.last_used_at, revoked_at, scope\); this schema lacks it/.test(noColumn), `054 on a registry without last_used_at refuses by name (${noColumn.slice(0, 90)})`);
  await db.query(`ALTER TABLE ob1_agent_keys RENAME COLUMN last_used_gone TO last_used_at`);
  // …and without scope, which the body now reads beside it (review pass 1: the guard counted revoked_at, which 010's body already read).
  await db.query(`ALTER TABLE ob1_agent_keys RENAME COLUMN scope TO scope_gone`);
  let noScope = "";
  try { await reapply("054"); } catch (e) { noScope = (e as Error).message; }
  assert(/migration 054 needs 010 \(ob1_agent_keys\.last_used_at, revoked_at, scope\)/.test(noScope), `…and one without scope (${noScope.slice(0, 90)})`);
  await db.query(`ALTER TABLE ob1_agent_keys RENAME COLUMN scope_gone TO scope`);
  await reapply("054");
  assert(/ob1:stale-only-touch/.test(String((await one<{ s: string }>(`SELECT prosrc AS s FROM pg_proc WHERE oid = 'resolve_agent(text, text, text)'::regprocedure`)).s)), "…and applies again once the column is back, landing the same body");
  await db.query(`DELETE FROM ob1_agent_keys WHERE key_hash = $1`, [K]);
  await db.query(`DELETE FROM ob1_agents WHERE label = 'touch-key-renamed'`);
}

console.log("\n[50] Every recipe schema applies to a migrated brain carrying the community schemas, with no Supabase role and no auth schema present, and --grant's recipes group is what makes them usable (SMD-1810; the extensions' schemas and group went with SMD-2311)");
{
  // [40]'s model on the files check 12 reaches since SMD-1810: the fourteen
  // under extensions/ and recipes/ that carried per-user policies on
  // auth.uid(), GRANTs TO service_role or authenticated, one REFERENCES
  // auth.users and three `EXECUTE 'GRANT …'` strings. A third brain:
  // ops-views.sql reads columns enhanced-thoughts adds to `thoughts`, and its
  // two guarded views exist only over entity-extraction's tables, so the
  // community files go first and all seven views are measured.
  const contribFiles = CONTRIB_SCHEMA_FILES;
  const extensionSchemas = readdirSync(join(CONTRIB_DIR, "extensions"), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(CONTRIB_DIR, "extensions", d.name, "schema.sql"))).map((d) => `extensions/${d.name}/schema.sql`).sort();
  // None of the learning path's six: their tables are their plugins' since SMD-2311, and the extensions group is retired.
  assert(extensionSchemas.length === 0 && extensionSchemas.every((f) => contribFiles.includes(f)) && contribFiles.every((f) => existsSync(join(CONTRIB_DIR, f))),
    `no extensions/*/schema.sql is left (the six are plugins), and every file CONTRIB_SCHEMA_FILES lists exists (${extensionSchemas.length} extension schemas; ${contribFiles.length} files listed)`);
  // The rule, from inside the suite, over the whole of both trees as check 12
  // walks them — not the listed files alone, since the two directories also
  // hold SQL no brain applies as a schema, and a Supabase-ism there is as
  // much a stop for the reader who runs it. The extension template's plugin
  // migration (extensions/_template/plugin/, SMD-3747) is such SQL too: copied
  // to plugins/<name>/, it is a plugin's, which the migrator runs.
  const walkSql = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walkSql(p, out); else if (name.endsWith(".sql")) out.push(p);
    }
    return out;
  };
  const treeSql = [...walkSql(join(CONTRIB_DIR, "extensions")), ...walkSql(join(CONTRIB_DIR, "recipes"))].map((p) => p.slice(CONTRIB_DIR.length + 1));
  const treeIsms = treeSql.flatMap((f) => supabaseIsmsIn(readFileSync(join(CONTRIB_DIR, f), "utf8")).map((h) => `${f}:${h.line} ${h.rule}`));
  const unlistedSql = treeSql.filter((f) => !contribFiles.includes(f));
  assert(contribFiles.every((f) => treeSql.includes(f)) && unlistedSql.every((f) => f.startsWith("recipes/") || f.startsWith("extensions/_template/plugin/")) && treeIsms.length === 0,
    `no .sql under extensions/ or recipes/ runs a Supabase-ism — the ${contribFiles.length} listed files and the ${unlistedSql.length} a brain does not apply as a schema, all of those under recipes/ or the extension template's plugin (${treeIsms.length}: ${treeIsms.slice(0, 4).join("; ") || "none"})`);

  const xdb = await openBrain();
  for (const f of files) await xdb.exec(subst(readFileSync(join(MIGRATIONS, f), "utf8")));
  const { roles: xRoles, authSchema } = (await xdb.query<{ roles: number; authSchema: boolean }>(
    `SELECT (SELECT count(*)::int FROM pg_roles WHERE rolname IN ('authenticated', 'anon', 'service_role')) AS roles, to_regnamespace('auth') IS NOT NULL AS "authSchema"`)).rows[0];
  assert(xRoles === 0 && authSchema === false, "no Supabase role and no auth schema exist in this database — the stubs the READMEs used to give are not created");
  const tablesNow = async () => new Set((await xdb.query<{ n: string }>(`SELECT tablename AS n FROM pg_tables WHERE schemaname = 'public'`)).rows.map((r) => r.n));
  const viewsNow = async () => new Set((await xdb.query<{ n: string }>(`SELECT viewname AS n FROM pg_views WHERE schemaname = 'public'`)).rows.map((r) => r.n));
  const seqsNow = async () => new Set((await xdb.query<{ n: string }>(`SELECT c.relname AS n FROM pg_class c WHERE c.relkind = 'S' AND c.relnamespace = 'public'::regnamespace`)).rows.map((r) => r.n));
  const lockedFnsNow = async () => new Set((await xdb.query<{ sig: string }>(
    `SELECT p.oid::regprocedure::text AS sig FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND NOT has_function_privilege('ob1_contrib', p.oid, 'EXECUTE')`)).rows.map((r) => r.sig));
  await xdb.exec(`CREATE ROLE ob1_contrib NOLOGIN`);
  for (const f of communitySchemaFiles()) await xdb.exec(readFileSync(join(SCHEMAS_DIR, f), "utf8"));
  const [baseTables, baseViews, baseSeqs, baseLocked] = [await tablesNow(), await viewsNow(), await seqsNow(), await lockedFnsNow()];
  const failed: string[] = [];
  for (const f of contribFiles) {
    try {
      await xdb.exec(readFileSync(join(CONTRIB_DIR, f), "utf8"));
    } catch (e) {
      failed.push(`${f}: ${(e as Error).message.split("\n")[0]}`);
      try { await xdb.exec("ROLLBACK"); } catch { /* the file opened no transaction */ }
    }
  }
  assert(failed.length === 0, `every listed file applies after the community schemas, in that order (${failed.length} failed: ${failed.join(" | ") || "none"})`);

  // The recipes group names exactly what the files created that a grant can
  // reach: every new table and every new view, no sequence (every id is a uuid
  // or text — measured, not recalled, as [40] measured the six bigserials) and
  // no function (none is REVOKEd FROM PUBLIC).
  const GROUPS = ["recipes"] as const;
  const objects = grantedObjects([...GROUPS]);
  const presence = (await xdb.query<{ kind: string; name: string; present: boolean }>(grantPresenceSql(objects))).rows;
  const absent = presence.filter((r) => !r.present).map((r) => `${r.kind} ${r.name}`);
  assert(presence.length === objects.length && objects.length === 23 && absent.length === 0, `every object the recipes group names exists once the files are applied (${objects.length}; absent: ${absent.join(", ") || "none"})`);
  const listedTables = new Set(grantedTables([...GROUPS]));
  const listedViews = new Set(grantedViews([...GROUPS]));
  const newTables = [...(await tablesNow())].filter((t) => !baseTables.has(t)).sort();
  const newViews = [...(await viewsNow())].filter((v) => !baseViews.has(v)).sort();
  assert(newTables.length === 9 && listedTables.size === 9 && newTables.every((t) => listedTables.has(t)),
    `the files created exactly the 9 tables the recipes group lists (adaptive-capture's four are its plugin's since SMD-3320) (created: ${newTables.length}; unlisted: ${newTables.filter((t) => !listedTables.has(t)).join(", ") || "none"})`);
  assert(newTables.every((t) => !grantedTables(["community"]).includes(t)) && !(ROLE_GRANT_GROUPS as readonly string[]).includes("extensions") && Object.hasOwn(RETIRED_GRANT_GROUPS, "extensions"),
    "…none of them a community table under another name, and the extensions group out of ROLE_GRANT_GROUPS and in RETIRED_GRANT_GROUPS since SMD-2311 (test-preflight asserts --groups refusing it)");
  const opsViews = newViews.filter((v) => v.startsWith("ops_")), lintViews = newViews.filter((v) => v.startsWith("lint_"));
  assert(newViews.length === 14 && listedViews.size === 14 && newViews.every((v) => listedViews.has(v)) && opsViews.length === 7 && lintViews.length === 7,
    `…and exactly the fourteen views — seven ops_* (the ingestion summary retired with schemas/smart-ingest, SMD-2690) and seven lint_*, the guarded ones included since their tables and column are present (${newViews.join(", ")})`);
  const newSeqs = [...(await seqsNow())].filter((s) => !baseSeqs.has(s));
  const newLocked = [...(await lockedFnsNow())].filter((f) => !baseLocked.has(f));
  assert(newSeqs.length === 0 && grantedSequences([...GROUPS]).length === 0, `no sequence was created (every id is a uuid or text), so the groups list none (${newSeqs.join(", ") || "none"})`);
  assert(newLocked.length === 0 && grantedFunctions([...GROUPS]).length === 0, `no new function is REVOKEd FROM PUBLIC, so the groups list none (${newLocked.join(", ") || "none"})`);

  // The role: nothing but USAGE on the schema, then [40]'s probe — an INSERT
  // of DEFAULT VALUES answers 42501 until the table is granted and some other
  // code or success after. Every listed table and view is refused first (the
  // drop-the-mechanism mutant), none after the group's statements.
  await xdb.exec(`GRANT USAGE ON SCHEMA public TO ob1_contrib`);
  const asRole = async (sql: string): Promise<{ code: string | null; message: string }> => {
    try {
      await xdb.exec(`BEGIN; SET ROLE ob1_contrib; ${sql}; ROLLBACK;`);
      return { code: null, message: "" };
    } catch (e) {
      try { await xdb.exec("ROLLBACK"); } catch { /* already rolled back */ }
      return { code: String((e as { code?: string }).code ?? "?"), message: (e as Error).message.split("\n")[0] };
    }
  };
  const codes = async () => {
    const out = new Map<string, string | null>();
    for (const t of listedTables) out.set(t, (await asRole(`INSERT INTO ${t} DEFAULT VALUES`)).code);
    for (const v of listedViews) out.set(v, (await asRole(`SELECT 1 FROM ${v} LIMIT 0`)).code);
    return out;
  };
  const before = [...(await codes())].filter(([, c]) => c !== "42501").map(([n, c]) => `${n}=${c}`);
  assert(before.length === 0, `ungranted, the role's INSERT into every listed table and SELECT from every listed view is refused with 42501 (${listedTables.size + listedViews.size} objects; exceptions: ${before.join(", ") || "none"})`);
  const present = new Set(presence.map((r) => r.name));
  const statements = grantStatements("ob1_contrib", { groups: [...GROUPS], present });
  assert(statements.length === 23 && statements.every((s) => /^GRANT (SELECT|SELECT, INSERT, UPDATE, DELETE) ON \w+ TO "ob1_contrib";$/.test(s)) &&
         statements.includes(`GRANT SELECT ON ops_graph_coverage TO "ob1_contrib";`) && statements.includes(`GRANT SELECT ON lint_exact_duplicates TO "ob1_contrib";`) && statements.includes(`GRANT SELECT, INSERT, UPDATE, DELETE ON life_engine_habits TO "ob1_contrib";`),
    `--grant's statements for the recipes group: one per table and view (${statements.length}), no sequence or function among them, the views granted as tables are, each table its four verbs`);
  for (const s of statements) await xdb.exec(s);
  const after = [...(await codes())].filter(([, c]) => c === "42501").map(([n]) => n);
  assert(after.length === 0, `granted the group, no listed table refuses the role's INSERT and no view its SELECT (still refused: ${after.join(", ") || "none"})`);
  const verify = (await xdb.query<{ held: boolean; privilege: string; name: string }>(grantVerifySql("ob1_contrib", mergedGrants([...GROUPS], present)))).rows;
  // One row per privilege plus the schema's USAGE: 9 four-verb tables (adaptive-capture's four at three went with its
  // plugin, SMD-3320) and one SELECT per view.
  const fourVerb = listedTables.size;
  assert(fourVerb === 9 && verify.length === 1 + fourVerb * 4 + listedViews.size && verify.every((r) => r.held),
    `grantVerifySql holds every privilege of both groups (${verify.length} rows; not held: ${verify.filter((r) => !r.held).map((r) => `${r.privilege} on ${r.name}`).join(", ") || "none"})`);
  // The DELETE a four-verb table's grant gives. (adaptive-capture's tables were the narrower case, its API role unable
  // to DELETE; they are its plugin's since SMD-3320.)
  const wide = await asRole(`DELETE FROM life_engine_habits WHERE false`);
  assert(wide.code === null, `the role can DELETE from a four-verb table (${wide.code ?? "allowed"})`);
  // And a read that only the role's own SELECT on the view could allow: the
  // ops views are over `thoughts`, which the role was never granted — a view
  // runs with its owner's privileges, so the grant on the view alone suffices.
  const viewRead = await asRole(`SELECT * FROM ops_type_distribution`);
  const tableRead = await asRole(`SELECT 1 FROM thoughts LIMIT 0`);
  assert(viewRead.code === null && tableRead.code === "42501", `the role reads an ops view over thoughts (${viewRead.code ?? "allowed"}) without any grant on thoughts itself (${tableRead.code})`);
  await xdb.close();
}

// ── 51. Migration 055: the capture event carries the payload ─────────────────
//
// The three additions to 046's event (a capture's content and a backdating
// writer's created_at, an update's key move) and nothing else — one scripted
// set of writes under 046's trigger and under 055's compared on every column
// outside the three keys; 046's rules as functions the triggers call; the
// third amendment of the append-only table (the payload arm, key by key) and
// the backfill that uses it, source by source (SMD-2115, step 1 of SMD-1997).
console.log("\n[51] Migration 055: the capture event carries the payload — a capture's content and a backdating writer's created_at, an update's key move; 046's rules as functions the triggers call; the payload amendment and its backfill (SMD-2115)");
{
  type Diff = Record<string, unknown> & { content?: unknown; created_at?: string; metadata?: Record<string, unknown>; content_fingerprint?: { before: string | null; after: string | null } };
  type Ev = { id: string; action: string; diff: Diff; source: string | null; actor_name: string | null; actor_kind: string | null; trust: string | null; origin: string | null;
              stance: string | null; cites: string[] | null; valid_from: string | null; valid_until: string | null; actor_context: Record<string, unknown> | null; created_at: string; seq: number };
  const EV = "id, action, diff, source, actor_name, actor_kind, trust, origin, stance, cites, valid_from::text AS valid_from, valid_until::text AS valid_until, actor_context, created_at::text AS created_at, seq";
  const eventsOf = async (id: string) => q<Ev>(`SELECT ${EV} FROM thought_audit WHERE thought_id = $1::uuid ORDER BY created_at, seq`, [id]);
  const audits = async () => (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_audit`)).c;
  const cap = async (content: string, envelope: Record<string, unknown>, at: number) =>
    (await one<{ r: { id: string; existed: boolean } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify(envelope), unit(at)])).r;
  const edit = async (id: string, content: string | null, metadata: Record<string, unknown> | null, actor: Record<string, unknown>, vec: string | null = null) =>
    (await one<{ r: { ok: boolean; error?: string; duplicate_of?: string; fingerprint_held_by?: string } }>(
      `SELECT update_thought($1::uuid, $2::text, $3::jsonb, $5::vector, NULL, NULL, $4::jsonb, CASE WHEN $5::vector IS NULL THEN NULL ELSE 'stub-embed' END, NULL, NULL) AS r`,
      [id, content, metadata === null ? null : JSON.stringify(metadata), JSON.stringify(actor), vec])).r;
  // One transaction per attempt (the setting is transaction-local); a refusal
  // rolls it back and its message is what the assertion reads.
  const amend = async (setting: string, stmt: string) => { try { await db.transaction(async (tx) => { await tx.exec(`SELECT set_config('ob1.audit_amend', '${setting}', true)`); await tx.exec(stmt); }); return ""; } catch (err) { return (err as Error).message; } };
  const DIFF_SIG = "ob1_thought_diff(text, text, text, jsonb, jsonb, boolean, boolean, uuid, uuid, jsonb, jsonb, text, text, timestamptz)";
  const ACTOR = { name: "op-key", via: "test-door" };
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_agents`);
  await db.exec(`SELECT set_agent_kind('op-key', 'operator')`);

  // The shape: the rules as functions, the sentinels where the readers look,
  // the index, the comments.
  for (const fn of ["ob1_thought_diff", "ob1_append_thought_event", "ob1_actor_stamp_kept", "ob1_capture_payload", "backfill_thought_payloads"])
    assert((await functionsNamed(fn)) === 1, `one ${fn}`);
  assert((await functionsNamed("ob1_actor_stamp")) === 2, "two ob1_actor_stamp — 055's, and since 073 the form with the write's declared trust it calls");
  const trig = await src("thoughts_write_audit()"), diffRule = await src(DIFF_SIG), refuse = await src("thought_audit_refuse_mutation()");
  assert(/ob1:capture-event-carries-content/.test(trig) && /ob1:capture-event-carries-content/.test(diffRule), "the payload sentinel stands in the trigger and in the diff rule — what preflight's recogniser and this suite read");
  assert(/ob1:audit-amend-fills-payload-only/.test(refuse) && /ob1:audit-amend-fills-null-only/.test(refuse), "the refusal trigger carries both amendments' sentinels");
  assert(/CASE WHEN TG_OP = 'INSERT' AND NEW\.created_at IS DISTINCT FROM now\(\) THEN NEW\.created_at END/.test(trig), "the trigger passes the row's created_at only when it differs from the transaction's now() — a defaulted column says nothing the event's clock does not");
  assert((await one<{ v: string }>(`SELECT provolatile AS v FROM pg_proc WHERE oid = $1::regprocedure`, [DIFF_SIG])).v === "s", "ob1_thought_diff is STABLE, not the prototype's IMMUTABLE — a timestamptz inside jsonb renders in the session's TimeZone");
  const pidx = (await one<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'thought_audit_awaiting_payload_idx'`))?.d ?? "";
  assert(/\(created_at, seq\)/.test(pidx) && /WHERE \(\(action = 'capture'::text\) AND \(NOT COALESCE\(\(diff \? 'content'::text\), false\)\) AND \(jsonb_typeof\(COALESCE\(diff, '\{\}'::jsonb\)\) = 'object'::text\)\)/.test(pidx), `the payload index holds exactly the candidates — the capture rows without content whose diff is an object, a NULL diff among them — in (created_at, seq) order, the predicate the scan, the awaiting count and preflight's census carry clause for clause (fifth review pass) (${pidx})`);
  const since = (await one<{ v: string | null }>(`SELECT value AS v FROM ob1_config WHERE key = 'audit_seq_exact_since'`))?.v ?? null;
  assert(since !== null && new Date(since).getTime() <= Date.now() && /^\d{4}-\d{2}-\d{2}/.test(since), `055 records the boundary from which seq is exact insertion order — the apply's own time here, where no ledger names 050 (${since})`);
  const sinceMs = new Date(since!).getTime();
  const colc = (await one<{ c: string | null }>(COLUMN_COMMENT_SQL, ["thought_audit", "diff"])).c ?? "";
  assert(/since 055, the content/.test(colc) && /content_fingerprint when the key moved/.test(colc) && /backfill_thought_payloads/.test(colc), "diff's comment states the three additions and the backfill that fills the rows from before");
  assert(/two lawful amendments/.test((await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["thought_audit"])).c ?? "") && /RANGE on created_at by month/.test((await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["thought_audit"])).c ?? ""), "the table's comment counts two amendments and keeps the partition key it chose");

  // The first addition: a capture carries the content (and no created_at for a
  // row that took now()).
  const a = await cap("055: a note the log can rebuild", { metadata: { source: "mcp" }, actor: ACTOR }, 1);
  let ev = await eventsOf(a.id);
  assert(ev.length === 1 && ev[0].action === "capture" && ev[0].diff.content === "055: a note the log can rebuild" && ev[0].diff.metadata?.source === "mcp" && ev[0].diff.metadata?.actor_kind === "operator" && !("created_at" in ev[0].diff),
    `a capture's audit row carries the content beside the stamped metadata, and no created_at for a row that took now() (${JSON.stringify(ev[0]?.diff)})`);
  assert(ev[0].actor_kind === "operator" && ev[0].trust === "operator" && ev[0].origin === "test-door" && ev[0].actor_context === null, "…the kind, the ceiling and the door as 046 wrote them, now through ob1_append_thought_event");
  // The second: a raw insert with a backdated created_at carries it; one at now() does not.
  const RAW_OLD = "54545454-0001-4000-8000-000000000001", RAW_NOW = "54545454-0001-4000-8000-000000000002";
  await db.exec(`INSERT INTO thoughts (id, content, metadata, created_at) VALUES ('${RAW_OLD}', '055: a backdated raw load', '{"source": "load"}'::jsonb, '2024-01-02T03:04:05Z')`);
  await db.exec(`INSERT INTO thoughts (id, content, metadata) VALUES ('${RAW_NOW}', '055: a raw load at now()', '{"source": "load"}'::jsonb)`);
  ev = await eventsOf(RAW_OLD);
  const carried = await one<{ same: boolean }>(`SELECT (a.diff->>'created_at')::timestamptz = t.created_at AS same FROM thought_audit a JOIN thoughts t ON t.id = a.thought_id WHERE a.thought_id = $1::uuid AND a.action = 'capture'`, [RAW_OLD]);
  assert(ev.length === 1 && ev[0].diff.content === "055: a backdated raw load" && carried.same === true && ev[0].actor_name === null, "a raw insert with a backdated created_at carries it in the diff, equal to the row's — db/ingest-records.ts's path, with no actor");
  ev = await eventsOf(RAW_NOW);
  assert(ev.length === 1 && ev[0].diff.content === "055: a raw load at now()" && !("created_at" in ev[0].diff), "…and one at now() carries the content and no created_at");
  // The third: an update that moves the text carries the key's before/after;
  // one that leaves the text carries none.
  const fpA = await fpOf("055: a note the log can rebuild"), fpA2 = await fpOf("055: the note, rewritten");
  let r = await edit(a.id, "055: the note, rewritten", null, ACTOR);
  ev = await eventsOf(a.id);
  assert(r.ok === true && ev.length === 2 && ev[1].action === "update" && (ev[1].diff.content as { after: string }).after === "055: the note, rewritten" && ev[1].diff.content_fingerprint?.before === fpA && ev[1].diff.content_fingerprint?.after === fpA2,
    `an edit that moves the text carries the key's before/after beside the content (${JSON.stringify(ev[1]?.diff.content_fingerprint)})`);
  r = await edit(a.id, null, { source: "mcp", note: 1 }, ACTOR);
  ev = await eventsOf(a.id);
  assert(r.ok === true && ev.length === 3 && "metadata" in ev[2].diff && !("content_fingerprint" in ev[2].diff) && !("content" in ev[2].diff), "a metadata-only edit carries no key and no content — the diff is still only what changed");
  // A re-embed goes through update_thought with the text AND the vector
  // (021: a vector is written with content, reembed.ts passes both). The
  // rewrite above cleared the vector, so the first re-embed flips presence
  // — 008's rule, recorded — and moves no key; the second changes nothing
  // the event records and writes no row.
  r = await edit(a.id, "055: the note, rewritten", null, ACTOR, unit(7));
  ev = await eventsOf(a.id);
  assert(r.ok === true && ev.length === 4 && ev[3].diff.embedding_present === true && !("content_fingerprint" in ev[3].diff) && !("content" in ev[3].diff),
    `a re-embed of the same text records the vector's presence returning and no key move — the text did not change, so the key did not (${JSON.stringify(ev[3]?.diff)})`);
  let n = await audits();
  r = await edit(a.id, "055: the note, rewritten", null, ACTOR, unit(8));
  assert(r.ok === true && (await audits()) === n, "a re-embed onto a row that has a vector writes no audit row, as 008 decided: the key did not move and the vector's presence did not flip");
  // 018's NULL, included: a row whose stale key differs from its text, edited
  // to a text another row holds — the function sets the key NULL, and the
  // event says so (before the stale key, after NULL). A replay could not
  // re-derive that from the content it lands.
  const h = await cap("055: the text two rows will hold", { metadata: { source: "mcp" }, actor: ACTOR }, 2);
  const b = await cap("055: a note about to be rewritten by hand", { metadata: { source: "mcp" }, actor: ACTOR }, 3);
  const fpB = await fpOf("055: a note about to be rewritten by hand");
  await db.exec(`UPDATE thoughts SET content = '055: the text two rows will hold' WHERE id = '${b.id}'`);
  ev = await eventsOf(b.id);
  assert(ev.length === 2 && "content" in ev[1].diff && !("content_fingerprint" in ev[1].diff), "a raw content edit that leaves the key stale records the text's move and no key move — the log is faithful, not corrective");
  r = await edit(b.id, "055: the text  two rows will hold", null, ACTOR);
  ev = await eventsOf(b.id);
  const bKey = (await one<{ fp: string | null }>(`SELECT content_fingerprint AS fp FROM thoughts WHERE id = $1::uuid`, [b.id])).fp;
  assert(r.ok === true && r.duplicate_of === h.id && bKey === null && ev.length === 3 && ev[2].diff.content_fingerprint?.before === fpB && ev[2].diff.content_fingerprint?.after === null,
    `018's unchanged edit onto a text another row holds sets the key NULL, and the event carries the move — before the stale key, after NULL (${JSON.stringify(ev[2]?.diff.content_fingerprint)}; ${JSON.stringify(r)})`);
  // An identical re-capture writes nothing new (008's guard stands: the diff
  // rule moves no key for the same text).
  n = await audits();
  const again = await cap("055: the note, rewritten", { metadata: { source: "mcp" }, actor: ACTOR }, 1);
  const lastA = (await eventsOf(a.id)).at(-1);
  assert(again.existed === true && again.id === a.id && (await audits()) === n, `an identical re-capture writes no audit row: the key did not move, the diff is empty, 008's guard holds (${JSON.stringify(again)}; ${(await audits()) - n} row(s); last ${lastA?.action} ${JSON.stringify(lastA?.diff)})`);
  // 023's fill is a key move, and the log says so now (before 055 it wrote no
  // row: 008 diffed content, metadata and the vector's presence — [24]).
  const LEGACY = "54545454-0001-4000-8000-000000000003";
  await db.exec(`INSERT INTO thoughts (id, content, metadata, content_fingerprint) VALUES ('${LEGACY}', '055: a legacy row without a key', '{"source": "legacy"}'::jsonb, NULL)`);
  const filled = (await one<{ n: number }>(`SELECT backfill_content_fingerprints() AS n`)).n;
  ev = await eventsOf(LEGACY);
  assert(filled === 3 && ev.length === 2 && ev[1].action === "update" && Object.keys(ev[1].diff).join(",") === "content_fingerprint" && ev[1].diff.content_fingerprint?.before === null && ev[1].diff.content_fingerprint?.after === (await fpOf("055: a legacy row without a key")),
    `023's fingerprint fill (three rows: this one and the two raw loads above, none keyed by a raw INSERT) records each key's move as an update event carrying that key alone (${filled}; ${JSON.stringify(ev[1]?.diff)})`);

  // The differential against 046's trigger: one scripted set of writes under
  // 055's trigger and under 046's, every audit column outside the three keys
  // and 187's window keys equal (SMD-1999's comparableEvent is the rule). 046 re-applied by hand
  // puts its trigger and its refusal trigger back — the state preflight warns
  // about — and restoreShipped puts 055's back after.
  type Shape = Omit<Ev, "id" | "created_at" | "seq"> & { thought: string };
  const comparable = (rows: (Ev & { thought_id: string })[], names: Map<string, string>): Shape[] => rows.map(({ id: _id, created_at: _c, seq: _s, thought_id, ...e }) => {
    const diff: Diff = { ...e.diff };
    if (e.action === "capture") { delete diff.content; delete diff.created_at; for (const k of ["valid_from", "valid_until", "stated_until"]) delete diff[k as keyof Diff]; }  // 187: and the window the event states, now the row's
    if (e.action === "update") delete diff.content_fingerprint;
    return { ...e, diff, thought: names.get(thought_id) ?? "?" };
  });
  const script = async (_tag: string): Promise<{ events: Shape[]; captureDiff: Diff }> => {
    const names = new Map<string, string>();
    // The log is append-only and the raw id is reused, so this run's events
    // are the rows the identity numbers after this point — the sequence's next
    // value, not max(seq): [46] plants rows with explicit seq values beyond it
    // (OVERRIDING SYSTEM VALUE), which max(seq) would read as the bound.
    const since = Number((await one<{ s: string }>(`SELECT nextval(pg_get_serial_sequence('thought_audit', 'seq'))::text AS s`)).s);
    // The same texts and the same raw id both times: the run deletes its two
    // thoughts at the end, so the fingerprints and the id are free again.
    const c1 = await cap("055 differential: a cited page", { metadata: { source: "web" }, actor: ACTOR, event: { stance: "retrieved", cites: [h.id], valid_from: "2026-01-01T00:00:00Z", valid_until: "2026-06-01T00:00:00Z", trust: "ingested" } }, 4);
    names.set(c1.id, "c1");
    const RAW = "54545454-0002-4000-8000-000000000001";
    await db.exec(`INSERT INTO thoughts (id, content, metadata, created_at) VALUES ('${RAW}', '055 differential: a backdated record', '{"source": "load"}'::jsonb, '2024-03-04T05:06:07Z')`);
    names.set(RAW, "raw");
    await edit(c1.id, "055 differential: the page, restated", null, ACTOR);
    await edit(c1.id, null, { source: "web", reviewed: true }, ACTOR);
    await edit(c1.id, null, null, { name: "op-key", via: "test-door", claimed: { trust: "operator" } });
    await db.exec(`UPDATE thoughts SET metadata = metadata || '{"hand": true}'::jsonb WHERE id = '${RAW}'`);  // a raw metadata touch: an update event with no content
    // The deletes as raw statements under the actor: the trigger under test writes the tombstone. delete_thought
    // since 060 appends its own, so under 046's trigger it would write two; which body an earlier section's restore
    // left installed is not this differential's to depend on (SMD-1723: 139 carries 055, so that restore now
    // re-applies 060).
    for (const id of [c1.id, RAW]) {
      await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('ob1.actor', $1, true)`, [JSON.stringify(ACTOR)]);
        await tx.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [id]);
      });
    }
    const rows = await q<Ev & { thought_id: string }>(`SELECT thought_id, ${EV} FROM thought_audit WHERE thought_id IN ($1::uuid, $2::uuid) AND seq > $3::bigint ORDER BY created_at, seq`, [c1.id, RAW, since]);
    return { events: comparable(rows, names), captureDiff: rows[0]?.diff ?? {} };
  };
  const under054 = await script("under 055");
  assert(under054.events.length === 7 && "content" in under054.captureDiff, `the scripted set writes seven events under 055's trigger, the capture carrying its content (${under054.events.length})`);
  // 061's 11-argument update_thought dropped first: 046 re-applied would land
  // its 10-argument form BESIDE it, and the script's 10-argument edit below
  // would be "function is not unique"; the restore after the script re-runs
  // every file it reaches, update_thought's last definer among them, and
  // leaves the one form (SMD-1731).
  await db.exec(`DROP FUNCTION ${UPDATE_THOUGHT_SIGNATURE}`);
  const files046 = await reapply("046");
  assert(!/ob1:capture-event-carries-content/.test(await src("thoughts_write_audit()")), `${files046} re-applied by hand puts 046's trigger back — the state preflight's audit events check warns about`);
  const under046 = await script("under 046");
  assert(!("content" in under046.captureDiff) && !("created_at" in under046.captureDiff), "…under which a capture records no content and no created_at (the differential is between two different logs)");
  const restored = await restoreShipped("thoughts_write_audit", "thought_audit_refuse_mutation");
  const shippedUpdate = (await db.query<{ ok: boolean }>(`SELECT to_regprocedure($1) IS NOT NULL AS ok`, [UPDATE_THOUGHT_SIGNATURE])).rows[0].ok;
  assert(/ob1:audit-amend-redacts-forgotten-only/.test(await src("thought_audit_refuse_mutation()")) && /ob1:capture-event-carries-content/.test(await src("thoughts_write_audit()")) && /ob1:projection-checked-against-its-event/.test(await src("thoughts_write_audit()"))
      && shippedUpdate && (await functionsNamed("update_thought")) === 1
      && /ob1:recapture-keep-leaves-the-row/.test(await src("upsert_thought(text, jsonb, vector)")),
    `…and the last definers re-applied (${restored}) put the refusal trigger back with the redact arm, the audit trigger with 055's payload and the projection's check against its event, the one update_thought, of the shipped signature, and 080's capture with 'keep'`);
  const mismatches = under054.events.map((e, i) => [JSON.stringify(e), JSON.stringify(under046.events[i])]).filter(([x, y]) => x !== y);
  assert(under046.events.length === 7 && mismatches.length === 0,
    `the two logs are equal on every column outside the three additions — action, source, actor, kind, trust, door, stance, cites, window, context, the diff's other keys (${mismatches.length} mismatch(es)${mismatches.length ? `: ${mismatches[0][0].slice(0, 160)} / ${mismatches[0][1].slice(0, 160)}` : ""})`);

  // The payload amendment: a capture row from before 055 — planted in 046's
  // shape for a thought that stands (L), one whose text later moved (M), one
  // deleted (D), one with no row and no later event (U), and one whose id was
  // re-captured after a delete (R) — and the gate that admits exactly the fill
  // the backfill would make.
  // The run under 046's trigger wrote two content-less captures whose
  // thoughts are since deleted — and restoreShipped re-applied 055, whose
  // apply-time call filled them (the raw row's from its tombstone): the state
  // a brain reaches when 046 is re-applied by hand and 055 after it. What
  // still waits is earlier sections' planted capture rows (046's shape,
  // thoughts that never existed): the log is append-only, so one pass here
  // reports them as nothing to derive from, and every count below is
  // relative to them.
  const rawCaptures = await q<{ c: string | null }>(`SELECT diff->>'content' AS c FROM thought_audit WHERE thought_id = '54545454-0002-4000-8000-000000000001'::uuid AND action = 'capture' ORDER BY created_at, seq`);
  assert(rawCaptures.length === 2 && rawCaptures.every((r) => r.c === "055 differential: a backdated record"), `re-applying 055 ran its backfill: the content-less capture the 046 run wrote for the raw row carries the text now, from its tombstone (${JSON.stringify(rawCaptures)})`);
  type Bf = { ok: boolean; rows: number; from_update: number; from_tombstone: number; from_row: number; with_created_at: number; unrecoverable: number; skipped: number; awaiting: number };
  const settle = (await one<{ r: Bf }>(`SELECT backfill_thought_payloads() AS r`)).r;
  const strangers = settle.awaiting;
  assert(settle.rows === 0 && settle.awaiting === settle.unrecoverable, `what still waits is earlier sections' planted rows, which nothing derives for (${JSON.stringify(settle)})`);
  const plantRow = async (id: string, content: string, createdAt: string) => {
    await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_audit`);
    await db.exec(`INSERT INTO thoughts (id, content, metadata, created_at) VALUES ('${id}', '${content}', '{"source": "plant"}'::jsonb, '${createdAt}')`);
    await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_audit`);
  };
  const plantCapture = async (id: string, createdAt: string) =>
    (await one<{ id: string }>(`INSERT INTO thought_audit (thought_id, action, source, actor_name, diff, created_at) VALUES ($1::uuid, 'capture', 'plant', 'op-key', '{"metadata": {"source": "plant"}}'::jsonb, $2::timestamptz) RETURNING id`, [id, createdAt])).id;
  const L = "54545454-0003-4000-8000-00000000000a", M = "54545454-0003-4000-8000-00000000000b", D = "54545454-0003-4000-8000-00000000000c", U = "54545454-0003-4000-8000-00000000000d", R = "54545454-0003-4000-8000-00000000000e";
  await plantRow(L, "055: planted, still standing", "2024-05-01T00:00:00Z");
  const lRow = await plantCapture(L, "2024-05-01T00:00:01Z");  // the event a second after the row: a backdating writer's shape
  await plantRow(M, "055: planted, then moved", "2024-05-02T00:00:00Z");
  const mRow = await plantCapture(M, "2024-05-02T00:00:00Z");  // the event at the row's own time: nothing to fill for created_at
  await plantRow(D, "055: planted, then deleted", "2024-05-03T00:00:00Z");
  const dRow = await plantCapture(D, "2024-05-03T00:00:00Z");
  const uRow = await plantCapture(U, "2024-05-04T00:00:00Z");
  await plantRow(R, "055: planted, deleted, re-captured — the first text", "2024-05-05T00:00:00Z");
  const rRow = await plantCapture(R, "2024-05-05T00:00:00Z");
  // V: an edit whose transaction began before the capture's and committed
  // after it — created_at is the transaction's start, so the update event is
  // stamped EARLIER than the capture while its seq is later (run-it, first
  // review pass: reproduced with two connections on Postgres; planted here).
  // Planted since the boundary — stamped from the boundary the suite read
  // above, not from the wall clock (third review pass: a fast run could have
  // reached this section inside the plants' 25 s and put V's update before
  // the boundary, onto the clock path) — so seq decides the order and an
  // older transaction's stamp cannot mislead it.
  const past = (ms: number) => new Date(sinceMs + ms).toISOString();
  const V = "54545454-0003-4000-8000-00000000000f";
  const tV = past(10_000);
  await plantRow(V, "055: planted, edited by an older transaction — the second text", tV);
  const vRow = await plantCapture(V, tV);
  await db.exec(`INSERT INTO thought_audit (thought_id, action, diff, created_at) VALUES ('${V}', 'update', '{"content": {"before": "055: planted, edited by an older transaction — the first text", "after": "055: planted, edited by an older transaction — the second text"}}'::jsonb, '${past(5_000)}')`);
  // W: two edits after the capture, the SECOND one stamped before them all —
  // a transaction that began before the capture's and committed after the
  // first edit. Ordered by the clock it would read first and hand the first
  // edit's after-text to the capture (cold read, second review pass); by seq
  // it is second, and the capture derives the text as captured.
  const W = "54545454-0003-4000-8000-000000000011";
  const tW = past(10_000);
  await plantRow(W, "055: planted, edited twice — the third text", tW);
  const wRow = await plantCapture(W, tW);
  await db.exec(`INSERT INTO thought_audit (thought_id, action, diff, created_at) VALUES ('${W}', 'update', '{"content": {"before": "055: planted, edited twice — the first text", "after": "055: planted, edited twice — the second text"}}'::jsonb, '${past(11_000)}')`);
  await db.exec(`INSERT INTO thought_audit (thought_id, action, diff, created_at) VALUES ('${W}', 'update', '{"content": {"before": "055: planted, edited twice — the second text", "after": "055: planted, edited twice — the third text"}}'::jsonb, '${past(1_000)}')`);
  // P: a brain with pre-050 history — rows before the boundary, whose seq is
  // heap order: a PRIOR incarnation of the id (captured, then deleted) whose
  // tombstone took a seq far above the standing capture's at 050's ALTER.
  // Admitting rows by seq alone read that tombstone as this capture's edge
  // and wrote the old incarnation's text onto a standing thought (both
  // readers, second review pass); before the boundary the clock rules.
  const P = "54545454-0003-4000-8000-000000000012";
  const pPrevRow = await plantCapture(P, "2024-05-08T00:00:00Z");
  await db.exec(`INSERT INTO thought_audit (thought_id, action, diff, created_at, seq) OVERRIDING SYSTEM VALUE VALUES ('${P}', 'delete', '{"previous_content": "055: planted, a prior incarnation long deleted", "previous_metadata": {}}'::jsonb, '2024-05-08T01:00:00Z', 900000000)`);
  await plantRow(P, "055: planted, the standing text after a prior incarnation", "2024-05-08T02:00:00Z");
  const pRow = await plantCapture(P, "2024-05-08T02:00:00Z");
  // N: a capture row whose diff is NULL — a hand INSERT's shape; every
  // writer's is an object — filled by hand below; N2 the same, filled by the pass.
  const N = "54545454-0003-4000-8000-000000000010";
  await plantRow(N, "055: planted with a NULL diff", "2024-05-07T00:00:00Z");
  const nRow = (await one<{ id: string }>(`INSERT INTO thought_audit (thought_id, action, created_at) VALUES ($1::uuid, 'capture', '2024-05-07T00:00:01Z') RETURNING id`, [N])).id;
  const N2 = "54545454-0003-4000-8000-000000000013";
  await plantRow(N2, "055: planted with a NULL diff, filled by the pass", "2024-05-09T00:00:00Z");
  const n2Row = (await one<{ id: string }>(`INSERT INTO thought_audit (thought_id, action, created_at) VALUES ($1::uuid, 'capture', '2024-05-09T00:00:01Z') RETURNING id`, [N2])).id;
  r = await edit(M, "055: planted, then moved — the second text", null, ACTOR);
  assert(r.ok === true, "M's text moves through update_thought (the event's before is the text as captured)");
  await db.query(`SELECT delete_thought($1::uuid, $2::jsonb, false)`, [D, JSON.stringify(ACTOR)]);
  await db.query(`SELECT delete_thought($1::uuid, $2::jsonb, false)`, [R, JSON.stringify(ACTOR)]);
  await db.exec(`INSERT INTO thoughts (id, content, metadata) VALUES ('${R}', '055: planted, deleted, re-captured — the second text', '{"source": "load"}'::jsonb)`);
  // X: a capture row whose diff is an ARRAY — a hand INSERT's; no writer's —
  // is no candidate: not counted as waiting, not reached by the pass, refused
  // by name when a hand fills onto it (cold read, fourth review pass: it was
  // a candidate the fill could not complete, and the apply failed on it).
  const X = "54545454-0003-4000-8000-000000000014";
  await plantRow(X, "055: planted with an array for a diff", "2024-05-10T00:00:00Z");
  const xRow = (await one<{ id: string }>(`INSERT INTO thought_audit (thought_id, action, diff, created_at) VALUES ($1::uuid, 'capture', '[]'::jsonb, '2024-05-10T00:00:01Z') RETURNING id`, [X])).id;
  // Y: a created_at set by hand to no timestamp, no content: the pass fills
  // the content beside it and leaves it as it is — unchanged bytes are
  // unchanged, whatever they are (cold read, fourth review pass: the shape
  // test ran on the unchanged value and refused every fill).
  const Y = "54545454-0003-4000-8000-000000000015";
  await plantRow(Y, "055: planted beside a created_at that is no timestamp", "2024-05-11T00:00:00Z");
  const yRow = (await one<{ id: string }>(`INSERT INTO thought_audit (thought_id, action, diff, created_at) VALUES ($1::uuid, 'capture', '{"created_at": "not-a-date"}'::jsonb, '2024-05-11T00:00:01Z') RETURNING id`, [Y])).id;
  // Z: captured, deleted (a tombstone), and a row standing under the id
  // again with no capture event (a load with the trigger off): the content
  // is the tombstone's and the created_at is nobody's — the row after the
  // edge is another incarnation's (cold read, fourth review pass: the live
  // row was excluded only after a later CAPTURE, so the tombstone's text went
  // out beside the second row's time).
  const Z = "54545454-0003-4000-8000-000000000016";
  await plantRow(Z, "055: planted, deleted, standing again without a capture", "2024-05-12T00:00:00Z");
  const zRow = await plantCapture(Z, "2024-05-12T00:00:00Z");
  await db.query(`SELECT delete_thought($1::uuid, $2::jsonb, false)`, [Z, JSON.stringify(ACTOR)]);
  await plantRow(Z, "055: planted, deleted, standing again without a capture — the second row", "2024-05-12T06:00:00Z");
  // E: the first update after the capture carries a content key whose
  // `before` is JSON null (no writer's is; a planted row's) and a second
  // update follows — nothing derives, not the second update's `before`, which
  // is the text after the first edit (run-it, fourth review pass).
  const E = "54545454-0003-4000-8000-000000000017";
  await plantRow(E, "055: planted, the first edit lost its before — the third text", "2024-05-13T00:00:00Z");
  const eRow = await plantCapture(E, "2024-05-13T00:00:00Z");
  await db.exec(`INSERT INTO thought_audit (thought_id, action, diff, created_at) VALUES ('${E}', 'update', '{"content": {"before": null, "after": "055: planted, the first edit lost its before — the second text"}}'::jsonb, '2024-05-13T01:00:00Z')`);
  await db.exec(`INSERT INTO thought_audit (thought_id, action, diff, created_at) VALUES ('${E}', 'update', '{"content": {"before": "055: planted, the first edit lost its before — the second text", "after": "055: planted, the first edit lost its before — the third text"}}'::jsonb, '2024-05-13T02:00:00Z')`);
  // F: a live row whose created_at is 'infinity' — a bare timestamptz, and
  // ingest-records writes a record's own string — renders as a value the
  // gate's shape test refuses; offered, the pass could never complete on it
  // (cold read, fifth review pass). Not offered: the content fills alone.
  const F = "54545454-0003-4000-8000-000000000018";
  await plantRow(F, "055: planted with a created_at of infinity", "infinity");
  const fRow = await plantCapture(F, "2024-05-14T00:00:00Z");
  const waiting = async () => (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_audit WHERE action = 'capture' AND NOT COALESCE(diff ? 'content', false) AND jsonb_typeof(COALESCE(diff, '{}'::jsonb)) = 'object'`)).c;
  assert((await waiting()) === strangers + 15, `fifteen planted capture rows wait for their payload beside the ${strangers} stranger(s) — the two NULL diffs among them, the array not (${await waiting()})`);
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_audit WHERE id = $1::uuid AND NOT COALESCE(diff ? 'content', false)`, [xRow])).c === 1, "…the array-diff capture is without content and is not counted");
  // What each derives to — the one reading the gate and the backfill share.
  type Pay = { content: string | null; row_created_at: string | null; source: string };
  const derive = async (id: string, rowId: string) => one<Pay>(`SELECT p.content, p.row_created_at::text AS row_created_at, p.source FROM thought_audit a CROSS JOIN LATERAL ob1_capture_payload(a.thought_id, a.created_at, a.seq) p WHERE a.id = $1::uuid`, [rowId]);
  let d = await derive(L, lRow);
  assert(d.content === "055: planted, still standing" && d.source === "row" && d.row_created_at !== null && /2024-05-01/.test(d.row_created_at), `L derives from the live row, with the row's own created_at since it differs from the event's (${JSON.stringify(d)})`);
  d = await derive(M, mRow);
  assert(d.content === "055: planted, then moved" && d.source === "update" && d.row_created_at === null, `M derives from the first content-moving update's before — the text as captured, not the text that stands — and no created_at, the row's equal to the event's (${JSON.stringify(d)})`);
  d = await derive(D, dRow);
  assert(d.content === "055: planted, then deleted" && d.source === "delete" && d.row_created_at === null, `D derives from the tombstone's previous_content; its created_at is gone with the row (${JSON.stringify(d)})`);
  d = await derive(U, uRow);
  assert(d.content === null && d.source === "none", `U derives to nothing: no later event, no row (${JSON.stringify(d)})`);
  r = await edit(R, "055: planted, deleted, re-captured — the second text, edited", null, ACTOR);
  assert(r.ok === true, "R's second incarnation is edited through update_thought — an update event with a `before` that is not the first capture's text");
  d = await derive(R, rRow);
  assert(d.content === "055: planted, deleted, re-captured — the first text" && d.source === "delete", `R's first capture derives from its own tombstone — the events stop at the first later tombstone or capture, so the second incarnation's edit is not read (cold read, first review pass: the first draft derived the second text) — and never from the live row a later capture re-took the id with (${JSON.stringify(d)})`);
  d = await derive(V, vRow);
  assert(d.content === "055: planted, edited by an older transaction — the first text" && d.source === "update", `an update written after the capture but stamped before it (the transaction's start) is still this capture's — since the boundary, seq decides (run-it, first review pass) (${JSON.stringify(d)})`);
  d = await derive(W, wRow);
  assert(d.content === "055: planted, edited twice — the first text" && d.source === "update", `two edits, the second stamped before them all: the FIRST by seq gives the text as captured — the clock would have read the second and handed the first edit's after-text to the capture (cold read, second review pass) (${JSON.stringify(d)})`);
  d = await derive(P, pRow);
  assert(d.content === "055: planted, the standing text after a prior incarnation" && d.source === "row", `before the boundary the clock rules: a prior incarnation's tombstone with a heap seq far above this capture's is not this capture's, and the standing text derives from the live row (both readers, second review pass — seq alone wrote the old incarnation's text here) (${JSON.stringify(d)})`);
  d = await derive(P, pPrevRow);
  assert(d.content === "055: planted, a prior incarnation long deleted" && d.source === "delete", `…and the prior incarnation's own capture derives from its tombstone, which is its edge (${JSON.stringify(d)})`);
  d = await derive(N, nRow);
  assert(d.content === "055: planted with a NULL diff" && d.source === "row" && d.row_created_at !== null, `a capture row with a NULL diff derives like any other (${JSON.stringify(d)})`);
  d = await derive(Z, zRow);
  assert(d.content === "055: planted, deleted, standing again without a capture" && d.source === "delete" && d.row_created_at === null, `a capture with a later tombstone derives its text from the tombstone and NO created_at, though a row stands under the id — that row is after the edge, another incarnation's (cold read, fourth review pass: its time went out beside the tombstone's text) (${JSON.stringify(d)})`);
  d = await derive(E, eRow);
  assert(d.content === null && d.source === "none", `the first update carrying a content key is the evidence: a JSON-null before derives to nothing, not to the second update's before — the text after the first edit (run-it, fourth review pass) (${JSON.stringify(d)})`);
  d = await derive(Y, yRow);
  assert(d.content === "055: planted beside a created_at that is no timestamp" && d.source === "row" && d.row_created_at !== null, `Y derives from its live row like any other (${JSON.stringify(d)})`);
  d = await derive(F, fRow);
  assert(d.content === "055: planted with a created_at of infinity" && d.source === "row" && d.row_created_at === null, `a live row whose created_at is infinity lends its content and NOT its time — the gate could never read it, so it is not offered (cold read, fifth review pass: offered, the apply failed on it) (${JSON.stringify(d)})`);
  assert(/here diff must be an object before and after/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '[{"content": "x"}]'::jsonb WHERE id = '${xRow}'`)), "a fill onto an array diff is refused by name (cold read, fourth review pass)");
  assert(/here nothing is filled/.test(await amend("payload", `UPDATE thought_audit SET diff = diff WHERE id = '${n2Row}'`)), "…and a write that leaves a NULL diff NULL fills nothing (run-it, second review pass: it read as a shape complaint)");
  // The gate, condition by condition.
  assert(/append-only: UPDATE/.test(await refused(`UPDATE thought_audit SET diff = diff || '{"content": "055: planted, still standing"}'::jsonb WHERE id = $1::uuid`, [lRow])), "without the setting an UPDATE of diff is refused, as 008 refused it");
  assert(/here a column other than actor_kind, trust, origin and backfilled_at changes/.test(await amend("backfill", `UPDATE thought_audit SET diff = diff || '{"content": "055: planted, still standing"}'::jsonb WHERE id = '${lRow}'`)), "under 046's value an UPDATE of diff stays refused — the payload is not that amendment's");
  assert(/here content must be the text the log and the row derive to \(from the row\)/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "something else"}'::jsonb WHERE id = '${lRow}'`)), "under the payload value a content that is not what the row derives to is refused, the source named");
  assert(/here a column other than diff changes/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "055: planted, still standing"}'::jsonb, actor_kind = 'agent' WHERE id = '${lRow}'`)), "…a fill beside another column is refused: diff is the fifth column removed from the byte-equal compare under this value alone");
  assert(/here a key of diff other than content and created_at changes/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "055: planted, still standing", "metadata": {"source": "x"}}'::jsonb WHERE id = '${lRow}'`)), "…a fill that touches another key of diff is refused");
  assert(/here created_at must be the live row's own/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "055: planted, still standing", "created_at": "2020-01-01T00:00:00Z"}'::jsonb WHERE id = '${lRow}'`)), "…a created_at that is not the live row's is refused");
  assert(/here content must be a string/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": null}'::jsonb WHERE id = '${lRow}'`)), "…a JSON-null content is refused as a type, not as the wrong text (run-it, first review pass)");
  assert(/here created_at must be a timestamp/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "055: planted, still standing", "created_at": "not-a-date"}'::jsonb WHERE id = '${lRow}'`)), "…a created_at that is no timestamp is refused by name, not by the cast's own error (run-it, first review pass)");
  assert(/here created_at must be a timestamp/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "055: planted, still standing", "created_at": "2024-13-45T99:00:00Z"}'::jsonb WHERE id = '${lRow}'`)), "…and one shaped like a timestamp that is none — a thirteenth month — is refused by name too, not by the cast's own error (cold read, seventh review pass)");
  assert(/here only a capture row takes a payload/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "x"}'::jsonb WHERE thought_id = '${M}' AND action = 'update'`)), "…an update row takes no payload");
  assert(/here no content derives for this row/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "invented"}'::jsonb WHERE id = '${uRow}'`)), "…a row nothing derives for cannot be filled with an invented text");
  assert(/here no created_at derives for this row/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || jsonb_build_object('created_at', (SELECT created_at FROM thoughts WHERE id = '${M}')) WHERE id = '${mRow}'`)), "…a created_at equal to the event's is not a fill: nothing derives");
  assert(/here nothing is filled/.test(await amend("payload", `UPDATE thought_audit SET diff = diff WHERE id = '${lRow}'`)), "…and a write that fills nothing is refused");
  assert((await amend("payload", `UPDATE thought_audit SET diff = COALESCE(diff, '{}'::jsonb) || '{"content": "055: planted with a NULL diff"}'::jsonb WHERE id = '${nRow}'`)) === "", "the lawful fill by hand — the derived content, onto a NULL diff read as empty — goes through");
  assert((await amend("payload", `UPDATE thought_audit SET diff = diff || jsonb_build_object('created_at', (SELECT created_at FROM thoughts WHERE id = '${L}')) WHERE id = '${lRow}'`)) === "", "…and a created_at alone, before the content, from the live row");
  assert(/here nothing is filled/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"content": "055: planted with a NULL diff"}'::jsonb WHERE id = '${nRow}'`)), "…the same fill again fills nothing");
  assert(/here a content once set is never changed/.test(await amend("payload", `UPDATE thought_audit SET diff = jsonb_set(diff, '{content}', '"another text"') WHERE id = '${nRow}'`)), "…and a content once set is never changed");
  assert(/here a created_at is filled with the content or before it/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || jsonb_build_object('created_at', (SELECT created_at FROM thoughts WHERE id = '${N}')) WHERE id = '${nRow}'`)), "…a row that carries its content gains no created_at after the fact (run-it, first review pass)");
  await db.exec(`UPDATE thoughts SET created_at = '2001-02-03T04:05:06Z' WHERE id = '${a.id}'`);
  const aRow = (await one<{ id: string }>(`SELECT id FROM thought_audit WHERE thought_id = $1::uuid AND action = 'capture'`, [a.id])).id;
  assert(/here a created_at is filled with the content or before it/.test(await amend("payload", `UPDATE thought_audit SET diff = diff || '{"created_at": "2001-02-03T04:05:06+00:00"}'::jsonb WHERE id = '${aRow}'`)), "…nor does a complete 055 capture whose row's created_at was moved by hand later — no time it never had");
  assert(/append-only: DELETE/.test(await amend("payload", `DELETE FROM thought_audit WHERE id = '${lRow}'`)) && /append-only: TRUNCATE/.test(await amend("payload", `TRUNCATE thought_audit`)), "…DELETE and TRUNCATE are refused under the setting as without it");
  // The backfill: bounded, by source, idempotent, its report exact.
  assert(/p_limit must be at least 1/.test(await refused(`SELECT backfill_thought_payloads(0)`)), "backfill_thought_payloads(0) is refused as a value");
  let bf = (await one<{ r: Bf }>(`SELECT backfill_thought_payloads(1) AS r`)).r;
  assert(bf.ok && bf.rows === 1 && bf.from_row === 1 && bf.with_created_at === 0 && bf.skipped === 0 && bf.awaiting === strangers + 13,
    `p_limit bounds a pass to the oldest waiting row — L's (the planted rows predate the strangers), from the live row, its hand-filled created_at kept and not counted as this pass's (${JSON.stringify(bf)})`);
  const lDiff = (await one<{ d: Diff }>(`SELECT diff AS d FROM thought_audit WHERE id = $1::uuid`, [lRow])).d;
  const lSame = await one<{ same: boolean }>(`SELECT (a.diff->>'created_at')::timestamptz = t.created_at AS same FROM thought_audit a JOIN thoughts t ON t.id = a.thought_id WHERE a.id = $1::uuid`, [lRow]);
  assert(lDiff.content === "055: planted, still standing" && lSame.same === true && lDiff.metadata?.source === "plant", "L's row now carries the content beside the created_at the hand fill set, its other keys untouched — the pass did not re-write the time (cold read, first review pass)");
  bf = (await one<{ r: Bf }>(`SELECT backfill_thought_payloads(1) AS r`)).r;
  assert(bf.rows === 1 && bf.from_update === 1 && bf.awaiting === strangers + 12, `…the next bounded pass takes M's, from the update (${JSON.stringify(bf)})`);
  bf = (await one<{ r: Bf }>(`SELECT backfill_thought_payloads() AS r`)).r;
  assert(bf.rows === 10 && bf.from_tombstone === 4 && bf.from_update === 2 && bf.from_row === 4 && bf.unrecoverable === strangers + 2 && bf.skipped === 0 && bf.awaiting === strangers + 2 && bf.with_created_at === 1,
    `the pass fills D's, R's first, P's prior and Z's capture from their tombstones, V's and W's from the right update, P's standing, N2's NULL-diff, Y's and F's capture from the live row (N2's with the row's created_at; Y's beside the time it carries; F's with none), reports U and E (and the strangers) as unrecoverable and leaves them waiting (${JSON.stringify(bf)})`);
  const fDiff = (await one<{ d: Diff }>(`SELECT diff AS d FROM thought_audit WHERE id = $1::uuid`, [fRow])).d;
  assert(fDiff.content === "055: planted with a created_at of infinity" && !("created_at" in fDiff), `F's row carries the content and no created_at — the pass did not fail on the time it could not write (${JSON.stringify(fDiff)})`);
  const yDiff = (await one<{ d: Diff }>(`SELECT diff AS d FROM thought_audit WHERE id = $1::uuid`, [yRow])).d;
  assert(yDiff.content === "055: planted beside a created_at that is no timestamp" && (yDiff as { created_at?: string }).created_at === "not-a-date", `Y's row carries the content beside the created_at as it was set, unchanged bytes being unchanged — the pass did not fail on it (cold read, fourth review pass) (${JSON.stringify(yDiff)})`);
  const zDiff = (await one<{ d: Diff }>(`SELECT diff AS d FROM thought_audit WHERE id = $1::uuid`, [zRow])).d;
  assert(zDiff.content === "055: planted, deleted, standing again without a capture" && !("created_at" in zDiff), `Z's row carries the tombstone's text and no created_at (${JSON.stringify(zDiff)})`);
  const texts = await q<{ thought_id: string; c: string | null; k: string }>(`SELECT thought_id, diff->>'content' AS c, COALESCE(diff ? 'created_at', false)::text AS k FROM thought_audit WHERE thought_id IN ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7::uuid) AND action = 'capture' ORDER BY created_at, seq`, [M, D, U, R, V, W, P]);
  assert(texts.find((t) => t.thought_id === M)?.c === "055: planted, then moved" && texts.find((t) => t.thought_id === D)?.c === "055: planted, then deleted" && texts.find((t) => t.thought_id === U)?.c === null
    && texts.find((t) => t.thought_id === V)?.c === "055: planted, edited by an older transaction — the first text"
    && texts.find((t) => t.thought_id === W)?.c === "055: planted, edited twice — the first text"
    && texts.filter((t) => t.thought_id === P).map((t) => t.c).join(" | ") === "055: planted, a prior incarnation long deleted | 055: planted, the standing text after a prior incarnation"
    && texts.filter((t) => t.thought_id === R).map((t) => t.c).join(" | ") === "055: planted, deleted, re-captured — the first text | 055: planted, deleted, re-captured — the second text" && texts.every((t) => t.k === "false"),
    `each capture row holds the text as it was captured — M's first text, D's, R's first and second, V's first, W's first, P's prior and standing, U's none — and none gained a created_at (${JSON.stringify(texts.map((t) => t.c))})`);
  const n2Diff = (await one<{ d: Diff; same: boolean }>(`SELECT a.diff AS d, (a.diff->>'created_at')::timestamptz = t.created_at AS same FROM thought_audit a JOIN thoughts t ON t.id = a.thought_id WHERE a.id = $1::uuid`, [n2Row]));
  assert(n2Diff.d !== null && n2Diff.d.content === "055: planted with a NULL diff, filled by the pass" && n2Diff.same === true && Object.keys(n2Diff.d).sort().join(",") === "content,created_at",
    `the pass filled the NULL-diff capture onto an empty object — the content and the row's created_at, nothing else (cold read and run-it, second review pass: the mutant that dropped the COALESCE survived) (${JSON.stringify(n2Diff.d)})`);
  bf = (await one<{ r: Bf }>(`SELECT backfill_thought_payloads() AS r`)).r;
  assert(bf.rows === 0 && bf.unrecoverable === strangers + 2 && bf.skipped === 0 && bf.awaiting === strangers + 2, `a second pass fills nothing and still names the rows nothing derives for (${JSON.stringify(bf)})`);
  assert((await one<{ s: string | null }>(`SELECT current_setting('ob1.audit_amend', true) AS s`)).s === "" || (await one<{ s: string | null }>(`SELECT current_setting('ob1.audit_amend', true) AS s`)).s === null, "…and leaves the amendment setting as it found it");
  // Re-applying 055 is a no-op: the same bodies, no row moved, the pass finds nothing.
  n = await audits();
  // The audit trigger is not in the list: 055 holds a body of it that 060
  // last defines, so 055 re-applied alone puts 055's back — the state the
  // restore below repairs and preflight's audit events check names. Nor are
  // the stamp trigger and its two arms, which 073 last defines (SMD-1724):
  // the same restore puts 073's back. Nor is the refusal trigger, which 139
  // last defines with its redact arm (SMD-1723): the restore puts 139's back. Nor is ob1_append_thought_event, which
  // 188 last defines with the acquisition column (SMD-3895): the restore puts 188's back.
  const bodiesBefore = JSON.stringify(await q<{ f: string; s: string }>(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f, p.prosrc AS s FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace WHERE ns.nspname = 'public' AND p.proname IN ('ob1_thought_diff', 'ob1_capture_payload', 'backfill_thought_payloads') ORDER BY 1`));
  // An index under the name with an earlier revision's predicate — pass 4's,
  // two clauses — is what the re-apply replaces (sixth review pass's drop,
  // the seventh's test); one already carrying this file's is left standing.
  await db.exec(`DROP INDEX thought_audit_awaiting_payload_idx`);
  await db.exec(`CREATE INDEX thought_audit_awaiting_payload_idx ON thought_audit (created_at, seq) WHERE action = 'capture' AND NOT COALESCE(diff ? 'content', false)`);
  await reapply("055");
  const pidxAfter = (await one<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE indexname = 'thought_audit_awaiting_payload_idx'`))?.d ?? "";
  assert(/jsonb_typeof\(COALESCE\(diff, '\{\}'::jsonb\)\) = 'object'::text/.test(pidxAfter) && /\(created_at, seq\)/.test(pidxAfter), `re-applying 055 over an index carrying an earlier revision's two-clause predicate replaces it with this file's three-clause one, and the index stands after (${pidxAfter})`);
  assert(JSON.stringify(await q<{ f: string; s: string }>(`SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f, p.prosrc AS s FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace WHERE ns.nspname = 'public' AND p.proname IN ('ob1_thought_diff', 'ob1_capture_payload', 'backfill_thought_payloads') ORDER BY 1`)) === bodiesBefore
    && (await audits()) === n && (await waiting()) === strangers + 2, "re-applying 055 keeps every body it last defines byte for byte, writes no audit row, and its own backfill call finds nothing to fill");
  assert(!/ob1:projection-checked-against-its-event/.test(await src("thoughts_write_audit()")), "…while it puts 055's audit trigger back over 060's — the last definer's restore below repairs it, and a hand re-apply of 055 is a state preflight names (SMD-2116)");
  await restoreShipped("thoughts_write_audit", "thought_audit_refuse_mutation", "ob1_append_thought_event");
  assert(/acquisition/.test(await src("ob1_append_thought_event(uuid,text,text,jsonb,jsonb)")), "…and the restore brings back 188's append, which writes the acquisition (SMD-3895)");
  // 073's stamp functions come back too: 088 carries 073's body, and the
  // helper restores 073 beside it (review pass 5 of SMD-2744 PR 2: without
  // that, the sections after this ran on 055's stamp bodies).
  assert(/NEW\.metadata := ob1_actor_stamp\(NEW\.metadata, v_declared\)/.test(await src("ob1_stamp_actor()")), "…and the restore brings back 073's stamp trigger beside 088's update_thought");
  assert(/ob1:projection-checked-against-its-event/.test(await src("thoughts_write_audit()")), "…060's trigger stands again");
  // More candidates than one batch holds: the fill runs in batches of 1,000
  // (fourth review pass), and a pass over 1,050 fills every one and counts
  // them once.
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER thoughts_audit`);
  await db.exec(`INSERT INTO thoughts (id, content, metadata, created_at) SELECT ('54545454-0004-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid, '055: batch row ' || g, '{"source": "batch"}'::jsonb, '2024-07-01T00:00:00Z'::timestamptz + (g || ' seconds')::interval FROM generate_series(1, 1050) g`);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER thoughts_audit`);
  await db.exec(`INSERT INTO thought_audit (thought_id, action, source, diff, created_at) SELECT id, 'capture', 'plant', '{"metadata": {"source": "batch"}}'::jsonb, created_at FROM thoughts WHERE metadata->>'source' = 'batch'`);
  assert((await waiting()) === strangers + 2 + 1050, `1,050 more capture rows wait (${await waiting()})`);
  bf = (await one<{ r: Bf }>(`SELECT backfill_thought_payloads() AS r`)).r;
  assert(bf.rows === 1050 && bf.from_row === 1050 && bf.skipped === 0 && bf.unrecoverable === strangers + 2 && bf.awaiting === strangers + 2, `a pass over more candidates than one batch fills every one, from the live rows, and counts each once (${JSON.stringify(bf)})`);
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_audit a JOIN thoughts t ON t.id = a.thought_id WHERE t.metadata->>'source' = 'batch' AND a.action = 'capture' AND a.diff->>'content' = t.content`)).c === 1050, "…each batch row's capture carries its row's text");

  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_agents`);
}

console.log("\n[52] Migration 056: the entity name gate — a number or a type word is refused and an identifier-shaped person or place retyped, at the writer for every extraction and over the rows written before it, and the JavaScript twin answers alike (SMD-1935)");
{
  type J = Record<string, unknown>;
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT prune_orphan_entities()`);
  const put = async (content: string) => (await one<{ id: string }>(`INSERT INTO thoughts (content, metadata, content_fingerprint) VALUES ($1, '{}'::jsonb, content_fingerprint_of($1)) RETURNING id`, [content])).id;
  const rte = async (id: string, key: string, ents: unknown[], rels: unknown[] = []) =>
    (await one<{ r: J }>(`SELECT record_thought_entities($1::uuid, $2, $3::jsonb, $4::jsonb, NULL, NULL) AS r`, [id, key, JSON.stringify(ents), JSON.stringify(rels)])).r;
  const E = (name: string, type: string, confidence = 0.9, aliases?: string[]) => ({ name, type, confidence, ...(aliases ? { aliases } : {}) });
  const R = (from: string, to: string, relation: string) => ({ from, to, relation, confidence: 0.9 });
  const entities = async () => (await q<{ t: string; n: string }>(`SELECT entity_type AS t, name AS n FROM ob1_entities ORDER BY 1, 2`)).map((e) => `${e.t}:${e.n}`);
  const idOf = async (type: string, nname: string) => (await one<{ id: string }>(`SELECT id FROM ob1_entities WHERE entity_type = $1 AND normalized_name = $2`, [type, nname]))?.id;
  const mentionsOf = async (id: string) => (await q<{ t: string }>(`SELECT thought_id AS t FROM thought_entities WHERE entity_id = $1::uuid ORDER BY 1`, [id])).map((m) => m.t);

  // The rule, and its twin: one answer over every probe. The unit cases are
  // test-thoughts [10]'s; these add the spellings normalisation decides.
  const probes: [string, string][] = [
    ["021", "person"], ["  021  ", "tool"], ["\"021\"", "topic"], ["021.", "place"], ["#021", "project"], ["10/8", "place"], ["023/030", "person"], ["127.0.0.1:11434", "place"], ["１２３", "tool"], ["1-2", "topic"], ["10 000", "person"],
    ["person", "topic"], ["People", "tool"], ["organisations", "project"], ["Entity", "place"], ["the person", "person"],
    ["SMD-1804", "person"], ["SMD-1804", "place"], ["SMD-1804", "topic"], ["ＳＭＤ-１８０４", "person"], ["http://127.0.0.1:65536/v1", "place"], ["@hono/mcp", "person"], ["hono/mcp", "person"], ["siggymd/**", "place"], ["siggymd/test-*", "place"],
    ["host.containers.internal", "place"], ["openrouter.ai", "place"], ["open-brain_default", "place"], ["localhost:11434", "place"], ["localhost.", "place"], ["a.b", "person"],
    ["Anita", "person"], ["Nate B. Jones", "person"], ["claude-code", "person"], ["Mac mini M4 Pro", "place"], ["pg16", "tool"], ["migration 021", "topic"], ["v1.2", "tool"], ["db/README.md", "topic"], ["ob1_entities", "tool"], ["Linear", "organization"], ["x", "vegetable"],
    // Whitespace other than the space (first review pass: btrim() and \S parted the two on seven of these;
    // `a b_c`, `open_brai n`, `021\f` and `\t021\r\n` are controls).
    ["SMD-1804\n", "person"], ["SMD-1804\t", "person"], ["SMD-1804\v", "person"], ["\u3000SMD-1804", "person"], ["hono/mcp\t", "person"], ["x:80\f", "place"], ["a b_c", "person"], ["open_brai n", "place"], ["a\u00a0b_c", "place"], ["021\f", "tool"], ["\t021\r\n", "person"],
    // A leading form feed or vertical tab survives 016's strip (second review pass), and a handle's shape retypes a place, not a person.
    ["\f021", "person"], ["\vperson", "topic"], ["john.smith", "person"], ["mary_jane", "person"], ["St.Louis", "place"], ["open_brain:5432", "person"], ["open_brain:5432", "place"],
    // SMD-2300: a high-precision identifier shape overrides whatever type the model gave (a topic, a project, an organization); a short hyphen-number (GPT-4) and a dotted name (Nature.com) are left as typed.
    ["SMD-1549", "topic"], ["SMD-1549", "project"], ["worker_status", "topic"], ["OB1_METADATA_MODEL", "organization"], ["integrations/rest-api", "project"], ["origin/main", "topic"], ["thought_work_claims", "person"], ["GPT-4", "topic"], ["Llama-3", "organization"], ["Nature.com", "organization"], ["pg_class.reltuples", "topic"], ["COVID-19", "topic"],
  ];
  const parted: string[] = [];
  for (const [name, type] of probes) {
    const got = await one<{ g: string | null; n: string | null }>(`SELECT entity_type_gate($1, $2) AS g, normalize_entity_name($1) AS n`, [name, type]);
    if (got.g !== entityTypeGate(name, type)) parted.push(`${JSON.stringify(name)} as ${type}: SQL ${got.g}, JS ${entityTypeGate(name, type)}`);
    if (got.n !== normalizeEntityName(name)) parted.push(`normalise ${JSON.stringify(name)}: SQL ${got.n}, JS ${normalizeEntityName(name)}`);
  }
  assert(parted.length === 0, `entity_type_gate and entity-gate.ts answer alike, and so do the two normalisers, over ${probes.length} probes (${parted.join("; ") || "no parting"})`);
  assert((await one<{ g: string | null }>(`SELECT entity_type_gate('021', 'person') AS g`)).g === null && (await one<{ g: string }>(`SELECT entity_type_gate('SMD-1804', 'person') AS g`)).g === "project" && (await one<{ g: string }>(`SELECT entity_type_gate('hono/mcp', 'place') AS g`)).g === "tool"
    && (await one<{ g: string }>(`SELECT entity_type_gate('SMD-1804', 'topic') AS g`)).g === "project" && (await one<{ g: string }>(`SELECT entity_type_gate('worker_status', 'topic') AS g`)).g === "tool" && (await one<{ g: string }>(`SELECT entity_type_gate('GPT-4', 'topic') AS g`)).g === "topic",
    "…and the answers are the rule's: a number refused, a ticket-id a project and a path a tool whatever the model's type, snake_case a tool, and a short hyphen-number (GPT-4) left as the model typed it (SMD-2300)");
  // The twin is held to the text too, so a pattern edited on one side fails
  // even where no probe reaches the difference.
  const gateSrc = await src("entity_type_gate(text, text)");
  const gateDoor = gateSrc.indexOf("p_type NOT IN ('person', 'place')");
  const gatePlace = gateSrc.indexOf("p_type = 'place' AND (");
  assert(IDENTIFIER_SHAPES.every((s) => gateSrc.includes(`'${s.pattern}'`)) && ENTITY_VOCABULARY.every((w) => gateSrc.includes(`'${w}'`)) && gateSrc.includes(`'${NUMERIC_NAME_RE}'`) && gateSrc.includes(`'${TRIM_RE}'`) && (gateSrc.match(/'[^']*'/g) ?? []).filter((l) => l.startsWith("'^")).length === IDENTIFIER_SHAPES.length + 2 &&
    (/s\.n IN \(([^)]*)\)/.exec(gateSrc)?.[1].match(/'[^']*'/g) ?? []).length === ENTITY_VOCABULARY.length &&
    IDENTIFIER_SHAPES.every((x) => {
      const at = gateSrc.indexOf(`'${x.pattern}'`);
      // SMD-2300: the any/notPerson overrides are spelled before the type door, the person/place shapes after it, and the place-only handle shape inside the place clause.
      if (x.scope === "place") return at > gatePlace;
      if (x.scope === "personPlace") return at > gateDoor && at < gatePlace;
      return at < gateDoor;
    }),
    "the SQL rule spells every shape, every vocabulary word (no more), the numeric pattern and the trim entity-gate.ts does, no pattern beside them, and places each shape by its scope: the any and notPerson overrides before the type door, the person/place shapes after it, the place-only handle shape inside the place clause (SMD-2300)");
  const fn = await one<{ v: string; s: boolean }>(`SELECT provolatile AS v, proisstrict AS s FROM pg_proc WHERE oid = 'entity_type_gate(text, text)'::regprocedure`);
  assert(fn.v === "i" && fn.s === true, "entity_type_gate is IMMUTABLE and STRICT");
  assert(/ob1:name-gate/.test(await src("record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)")) && /ob1:structured-wins/.test(await src("record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)")),
    `record_thought_entities' live body carries the name-gate sentinel beside 053's (its last definer ${lastDefinerOf("record_thought_entities")})`);
  assert(/en\.merged_from @> ARRAY\[i\.nname\]/.test(await src("record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)")) && !/= ANY\(en\.merged_from\)/.test(await src("record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)")),
    "…and resolves a merged name with `@>`, which 016's GIN index serves, not `= ANY`");
  const passSrc = await src("apply_entity_type_gate()");
  assert(/en\.merged_from @> ARRAY\[r\.normalized_name\]/.test(passSrc) && !/= ANY\(en\.merged_from\)/.test(passSrc), "…and so does the pass's target lookup");
  const comments = await Promise.all(["entity_type_gate(text, text)", "record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)", "apply_entity_type_gate()"].map(async (sig) => (await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [sig])).c ?? ""));
  assert(comments.every((c) => /SMD-1935/.test(c)) && /refused_entities, retyped_entities/.test(comments[1]) && /Idempotent/.test(comments[2]), "each function's comment names the ticket; the writer's lists the two new counts, the pass says it is idempotent");

  // The writer. One extraction naming a migration number, a type word, a
  // package typed as a person beside itself as a tool, a ticket id as a
  // person, a host:port as a place and one real person.
  const t1 = await put("Migration 021 moved hono/mcp; Anita tracked SMD-1804 on host.containers.internal:11434.");
  // 021 and SMD-1804 twice: the counts are one per (type, name), as the insert keeps them.
  const answer = [E("021", "person"), E("021", "person", 0.7), E("person", "topic"), E("hono/mcp", "person", 0.8), E("hono/mcp", "tool", 0.95), E("SMD-1804", "person"), E("SMD-1804", "person", 0.6), E("Anita", "person"), E("host.containers.internal:11434", "place")];
  const relations = [R("021", "Anita", "works_on"), R("Anita", "SMD-1804", "works_on"), R("Anita", "hono/mcp", "uses")];
  const w1 = await rte(t1, "extract:m@p2", answer, relations);
  const after1 = await entities();
  assert(w1.ok === true && w1.refused_entities === 2 && w1.retyped_entities === 3 && w1.entities === 4 && w1.mentions === 4 && w1.edges === 2 && w1.dropped_relations === 1,
    `the writer refuses 021 and "person", retypes three, writes four, and drops the relation naming 021 (${JSON.stringify(w1)})`);
  assert(JSON.stringify(after1) === JSON.stringify(["person:Anita", "project:SMD-1804", "tool:hono/mcp", "tool:host.containers.internal:11434"]),
    `…under the gate's types: the retyped person hono/mcp is the tool, one entity (${after1.join(", ")})`);
  const w2 = await rte(t1, "extract:m@p2", answer, relations);
  assert(w2.ok === true && w2.new_entities === 0 && w2.refused_entities === 2 && JSON.stringify(await entities()) === JSON.stringify(after1), "the same answer again mints nothing and re-mints no fragment: re-extraction is idempotent");
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM ob1_entities WHERE normalized_name ~ $1`, [NUMERIC_NAME_RE])).c === 0, "no entity has a numeric name");
  // A structured pass is not gated: the source states its names (first review pass).
  const t2 = await put("SMD-1805, served from 127.0.0.1, label 2024.");
  const w3 = await rte(t2, "source:test", [E("127.0.0.1", "place", 1), E("SMD-1805", "person", 1), E("2024", "topic", 1)]);
  const structured = ["place:127.0.0.1", "person:SMD-1805", "topic:2024"];
  assert(w3.ok === true && w3.refused_entities === 0 && w3.retyped_entities === 0 && w3.entities === 3 && (await entities()).filter((e) => structured.includes(e)).length === 3,
    `a source: pass writes what the source stated, under the type it stated (${JSON.stringify(w3)})`);

  // The rows from before the gate: 053's writer stores what 056's refuses,
  // then apply_entity_type_gate() takes them in. hono/mcp the person merges
  // into the tool t1 wrote; x/y the person moves to tool, and x/y the place,
  // later, merges into that. 061's seven-argument form is dropped for the
  // stretch (beside 053's six, a six-argument call is ambiguous); 056 then
  // 061 re-applied below put the gated writer back (SMD-1731).
  await reapply("053");
  await db.exec(`DROP FUNCTION record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)`);
  const t3 = await put("pre-gate: 021 and hono/mcp on Bun, x/y too");
  const t4 = await put("pre-gate: x/y and hono/mcp, both ways");
  const p3 = await rte(t3, "extract:m@p2", [E("021", "person"), E("hono/mcp", "person", 0.9, ["@hono/mcp"]), E("Bun", "tool"), E("x/y", "person"), E("places", "topic")],
    [R("021", "Bun", "uses"), R("hono/mcp", "Bun", "related_to"), R("Bun", "hono/mcp", "depends_on"), R("x/y", "Bun", "uses")]);
  const p4 = await rte(t4, "extract:m@p2", [E("x/y", "place"), E("hono/mcp", "person"), E("hono/mcp", "tool")]);
  assert(p3.ok === true && p3.entities === 5 && p3.edges === 4 && p4.ok === true && p4.entities === 3 && !("refused_entities" in p3), `053's writer stores what the gate would refuse (${JSON.stringify(p3)})`);
  const personHono = await idOf("person", "hono mcp");
  const toolHono = await idOf("tool", "hono mcp");
  await db.query(`UPDATE ob1_entities SET first_seen_at = '2020-01-01', last_seen_at = '2030-01-01' WHERE id = $1::uuid`, [personHono]);
  // Two a human curated, a name merged into each: a place office.hq with
  // `main office`, a person 777 with `lucky sevens`. The pass leaves both as
  // they stand — retyped or refused, the names merged in would come back as
  // entities of their own, split from them (third review pass).
  const [OFFICE, SEVENS] = ["44444444-0000-4000-8000-000000000000", "55555555-0000-4000-8000-000000000000"];
  await db.query(`INSERT INTO ob1_entities (id, entity_type, name, normalized_name, merged_from) VALUES ($1::uuid, 'place', 'office.hq', 'office.hq', '{"main office"}'), ($2::uuid, 'person', '777', '777', '{"lucky sevens"}')`, [OFFICE, SEVENS]);
  // A self-edge once merged: the person joined to the tool on t4, which no writer would state.
  const [lo, hi] = [personHono, toolHono].sort();
  await db.query(`INSERT INTO ob1_entity_edges (thought_id, from_entity_id, to_entity_id, relation, confidence, extraction_key) VALUES ($1::uuid, $2::uuid, $3::uuid, 'related_to', 0.9, 'extract:m@p2')`, [t4, lo, hi]);
  // A symmetric edge whose order the merge must flip, on ids chosen so it
  // does: Zed–place p.q stored (Zed, p.q); p.q the place merges into the
  // tool p.q, whose id sorts before Zed's.
  const [TOOL_PQ, ZED, PLACE_PQ] = ["00000000-0000-4000-8000-000000000001", "88888888-0000-4000-8000-000000000000", "ffffffff-0000-4000-8000-000000000000"];
  await db.query(`INSERT INTO ob1_entities (id, entity_type, name, normalized_name) VALUES ($1::uuid, 'tool', 'p.q', 'p.q'), ($2::uuid, 'tool', 'Zed', 'zed'), ($3::uuid, 'place', 'p.q', 'p.q')`, [TOOL_PQ, ZED, PLACE_PQ]);
  await db.query(`INSERT INTO ob1_entity_edges (thought_id, from_entity_id, to_entity_id, relation, confidence, extraction_key) VALUES ($1::uuid, $2::uuid, $3::uuid, 'related_to', 0.9, 'extract:m@p2')`, [t4, ZED, PLACE_PQ]);
  // The target the writer would pick: a place q.r, where a human merged
  // `q.r` into the tool Zeta and a tool q.r also stands, goes to Zeta, as
  // the writer's merged_from rule sends the name (second review pass). The
  // tool q.r's id sorts first, so no tiebreak picks Zeta by accident (third
  // review pass).
  const [TOOL_QR, ZETA, PLACE_QR] = ["11111111-0000-4000-8000-000000000000", "22222222-0000-4000-8000-000000000000", "33333333-0000-4000-8000-000000000000"];
  await db.query(`INSERT INTO ob1_entities (id, entity_type, name, normalized_name, merged_from) VALUES ($1::uuid, 'tool', 'Zeta', 'zeta', '{q.r}'), ($2::uuid, 'tool', 'q.r', 'q.r', '{}'), ($3::uuid, 'place', 'q.r', 'q.r', '{}')`, [ZETA, TOOL_QR, PLACE_QR]);
  await db.query(`INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key) VALUES ($1::uuid, $2::uuid, 0.9, 'extract:m@p2')`, [t4, PLACE_QR]);

  // The pass as the file runs it: 056 applied over these rows, its record
  // cleared first so this run's is the one kept (fourth review pass: a
  // record written on an empty graph proved only that a row exists).
  const recorded = async () => (await q<{ v: string }>(`SELECT value AS v FROM ob1_config WHERE key = 'entity_name_gate_056'`))[0]?.v;
  await db.exec(`DELETE FROM ob1_config WHERE key = 'entity_name_gate_056'`);
  await reapply("056");
  // 061 after it: the gated writer under its shipped seven-argument form,
  // 056's six-argument one dropped (SMD-1731); 071's resolver over 053's.
  await restoreShipped("record_thought_entities", "source_thought");
  const firstRecord = await recorded();
  const pass = { r: JSON.parse(firstRecord ?? "{}") as J };
  assert(pass.r.ok === true && pass.r.refused_entities === 2 && pass.r.dropped_mentions === 2 && pass.r.dropped_edges === 1 && pass.r.moved_entities === 1 && pass.r.merged_entities === 4,
    `the file's pass refuses 021 and "places" (their two mentions, 021's edge), moves the person x/y and merges four, and ob1_config keeps exactly that (${JSON.stringify(pass.r)})`);
  const after2 = await entities();
  assert(!after2.some((e) => /^person:(021|hono\/mcp|x\/y)$|^topic:places$|^place:(x\/y|p\.q|q\.r)$/.test(e)) && after2.includes("tool:x/y") && after2.includes("tool:hono/mcp"), `…leaving no refused name and no identifier-shaped person or place (${after2.join(", ")})`);
  assert(JSON.stringify(await mentionsOf(toolHono)) === JSON.stringify([t1, t3, t4].sort()), "the tool hono/mcp now holds t1's mention, the person's t3, and one t4 — the person's duplicate there dropped");
  const toolXy = await idOf("tool", "x y");
  assert(JSON.stringify(await mentionsOf(toolXy)) === JSON.stringify([t3, t4].sort()), "the tool x/y holds the moved person's t3 and the merged place's t4");
  assert(JSON.stringify(await mentionsOf(ZETA)) === JSON.stringify([t4]) && (await mentionsOf(TOOL_QR)).length === 0, "the place q.r merged into Zeta, where a human merged its name, not into the tool of that name");
  const e3 = await q<{ relation: string; f: string; t: string }>(`SELECT relation, from_entity_id AS f, to_entity_id AS t FROM ob1_entity_edges WHERE thought_id = $1::uuid ORDER BY relation`, [t3]);
  const bun = await idOf("tool", "bun");
  assert(e3.length === 3 && e3.every((e) => e.f !== personHono && e.t !== personHono) && e3.some((e) => e.relation === "depends_on" && e.f === bun && e.t === toolHono) && e3.some((e) => e.relation === "uses" && e.f === toolXy && e.t === bun),
    `t3's edges point at the survivors (${e3.map((e) => e.relation).join(",")})`);
  const sym = e3.find((e) => e.relation === "related_to");
  assert(sym !== undefined && sym.f < sym.t && [sym.f, sym.t].sort().join() === [bun, toolHono].sort().join(), "…a symmetric relation re-pointed in the writer's order");
  const e4 = await q<{ f: string; t: string }>(`SELECT from_entity_id AS f, to_entity_id AS t FROM ob1_entity_edges WHERE thought_id = $1::uuid`, [t4]);
  assert(e4.length === 1 && e4[0].f === TOOL_PQ && e4[0].t === ZED, `on t4 the person-to-tool edge, a self-edge once merged, is dropped, and Zed–p.q is flipped to (p.q, Zed) as the survivor's id sorts first (${JSON.stringify(e4)})`);
  const hono = await one<{ aliases: string[]; f: string; l: string }>(`SELECT aliases, first_seen_at::date::text AS f, last_seen_at::date::text AS l FROM ob1_entities WHERE id = $1::uuid`, [toolHono]);
  assert(hono.aliases.includes("@hono/mcp") && !hono.aliases.includes("hono/mcp") && hono.f === "2020-01-01" && hono.l === "2030-01-01", `the survivor keeps the merged row's aliases (its own name is no alias) and the earlier first and later last sighting (${JSON.stringify(hono)})`);
  const curated = await q<{ id: string; t: string; m: string[] }>(`SELECT id, entity_type AS t, merged_from AS m FROM ob1_entities WHERE id IN ($1::uuid, $2::uuid) ORDER BY id`, [OFFICE, SEVENS]);
  assert(curated.length === 2 && curated[0].t === "place" && curated[0].m.join() === "main office" && curated[1].t === "person" && curated[1].m.join() === "lucky sevens",
    `the entities a human curated stand, type and merge kept — the place office.hq, the person 777 (${JSON.stringify(curated)})`);
  assert((await entities()).filter((e) => structured.includes(e)).length === 3, "the entities a structured pass names are left as they stand: 127.0.0.1, the person SMD-1805, the label 2024");
  const again = await one<{ r: J }>(`SELECT apply_entity_type_gate() AS r`);
  assert(again.r.refused_entities === 0 && again.r.moved_entities === 0 && again.r.merged_entities === 0 && again.r.dropped_edges === 0, `the pass is idempotent (${JSON.stringify(again.r)})`);

  // Re-applying 056 lands the gated writer again, and its own run finds nothing.
  const before = await entities();
  await reapply("056");
  // As after 053's re-apply above: 061 restored drops 056's six-argument form.
  await restoreShipped("record_thought_entities");
  assert(/ob1:name-gate/.test(await src("record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)")) && JSON.stringify(await entities()) === JSON.stringify(before), "re-applying 056 (and 061 after it) restores the gated writer and changes no row");
  const t5 = await put("The main office moved.");
  const w5 = await rte(t5, "extract:m@p2", [E("Main Office", "place")]);
  assert(w5.ok === true && w5.new_entities === 0 && JSON.stringify(await mentionsOf(OFFICE)) === JSON.stringify([t5]), `a name a human merged into the curated place still lands there, through the writer's merged_from redirect (${JSON.stringify(w5)})`);
  assert((await recorded()) === firstRecord, `a re-apply, which finds nothing, keeps the first run's record (${await recorded()})`);

  // The guard: a schema without 053 is refused by name, not left to fail later.
  await db.exec(`ALTER TABLE thought_sources RENAME TO thought_sources_gone`);
  let noSources = "";
  try { await reapply("056"); } catch (e) { noSources = (e as Error).message; }
  await db.exec(`ALTER TABLE thought_sources_gone RENAME TO thought_sources`);
  assert(/migration 056 needs 053 \(thought_sources, and its record_thought_entities body\); this schema lacks it/.test(noSources), `056 on a schema without 053 refuses by name (${noSources.slice(0, 90)})`);
  await db.exec(`ALTER TABLE ob1_entity_edges RENAME TO ob1_entity_edges_gone`);
  let noEdges = "";
  try { await reapply("056"); } catch (e) { noEdges = (e as Error).message; }
  await db.exec(`ALTER TABLE ob1_entity_edges_gone RENAME TO ob1_entity_edges`);
  assert(/migration 056 needs 016 \(ob1_entity_edges\); this schema lacks it/.test(noEdges), `…and without 016 (${noEdges.slice(0, 90)})`);
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT prune_orphan_entities()`);
}

// ── 53. A --grant role runs the entity writer, a structured pass and 056's ───
//
// Since 053 record_thought_entities upserts the mention and edge rows, and
// Postgres checks UPDATE for an INSERT … ON CONFLICT DO UPDATE each time it
// runs one, conflict or none — so a role migrate.ts --grant set up, holding
// SELECT/INSERT/DELETE there, failed every call; a structured pass also wrote
// thought_sources and `link` facets, which no group granted. The role here is
// set up exactly as
// --grant sets one up (every group, the objects present), and runs each path
// as itself; then each added privilege is revoked in turn and its path fails
// by that table's name (SMD-2216).
console.log("\n[53] A role migrate.ts --grant set up runs the entity writer (an extraction onto a structured row, a structured pass onto an extracted one), a structured pass's source row and links, and apply_entity_type_gate()'s merge (SMD-2216)");
{
  type J = Record<string, unknown>;
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT prune_orphan_entities()`);

  // The class, not only this instance: every table the migrations create is
  // named by one of the migrations' own groups, so a table a migration adds
  // without a grant row fails here, not under an operator's role.
  // thought_sources was the one (053). A migrations' group is one whose rows
  // are all dated by a migration number — not the community, extension and
  // recipe groups (dated by their files), whose table names a migration table
  // could share (`entities`). migrate.ts's ledger, which this suite's brain
  // lacks (it applies the files itself), is named too since SMD-2289: the
  // worker group reads it.
  const migrationGroups = ROLE_GRANT_GROUPS.filter((g) => ROLE_GRANTS[g].every((r) => /^\d{3}$/.test(r.since)));
  const namedTables = new Set(grantedTables(migrationGroups));
  assert(migrationGroups.includes("structure") && migrationGroups.includes("capture") && !migrationGroups.includes("community") && !namedTables.has("entities"),
    `the migrations' groups are the ones dated by migration number (${migrationGroups.join(", ")}), so a community-only table (entities) is not counted as named`);
  // Since 166 one table is the migrator's alone and named by no group: ob1_function_forms, which only the migrator's
  // grant helpers read and write (SMD-4742). Since 181, thought_forget_windows, which only the owner reads and writes,
  // through forget_thought's wrapper and ob1_forget_stripped, both SECURITY DEFINER (SMD-5472): no role needs a grant.
  const migratorTables = ["ob1_function_forms", "thought_forget_windows"];
  const publicTables = (await q<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).map((r) => r.t);
  const ungranted = publicTables.filter((t) => !namedTables.has(t) && !migratorTables.includes(t));
  assert(ungranted.length === 0 && namedTables.has("schema_migrations") && migratorTables.every((t) => publicTables.includes(t) && !namedTables.has(t)),
    `every table in the migrated schema is named by one of the migrations' ROLE_GRANTS groups, and so is migrate.ts's ledger, but for 166's ob1_function_forms, the migrator's alone, and 181's thought_forget_windows, the owner's alone, named by none (unnamed: ${ungranted.join(", ") || "none"})`);
  // The community row for 016's mention table is issued on every migrated
  // brain, so it is held to the extraction row's privileges, no wider and now
  // no narrower (grants.mjs, the schemas/entity-extraction comment).
  const mentionPrivs = (group: string) => (mergedGrants([group]).find((g) => g.name === "thought_entities")?.privileges ?? []).join(", ");
  assert(mentionPrivs("community") === mentionPrivs("extraction") && mentionPrivs("extraction") === "SELECT, INSERT, UPDATE, DELETE",
    `the community and extraction rows grant the mention table alike (${mentionPrivs("community")} / ${mentionPrivs("extraction")})`);

  const ROLE = "ob1_granted";
  await db.exec(`CREATE ROLE ${ROLE} NOLOGIN`);
  const present = new Set((await q<{ name: string; present: boolean }>(grantPresenceSql(grantedObjects()))).filter((r) => r.present).map((r) => r.name));
  for (const s of [`GRANT USAGE ON SCHEMA public TO "${ROLE}";`, ...grantStatements(ROLE, { present })]) await db.exec(s);
  const notHeld = (await q<{ name: string; privilege: string; held: boolean }>(grantVerifySql(ROLE, mergedGrants(undefined, present)))).filter((r) => !r.held);
  assert(notHeld.length === 0 && present.has("thought_sources"), `the role holds everything every group grants over the ${present.size} objects present (not held: ${notHeld.map((r) => `${r.privilege} on ${r.name}`).join(", ") || "none"})`);

  // As the role: the result, or the error's first line.
  const asRole = async (sql: string, params: unknown[] = []): Promise<{ r: J | null; err: string }> => {
    await db.exec(`SET ROLE ${ROLE}`);
    try {
      return { r: (await db.query<{ r: J }>(sql, params)).rows[0]?.r ?? null, err: "" };
    } catch (e) {
      return { r: null, err: (e as Error).message.split("\n")[0] };
    } finally {
      await db.exec(`RESET ROLE`);
    }
  };
  const put = async (content: string) => (await one<{ id: string }>(`INSERT INTO thoughts (content, metadata, content_fingerprint) VALUES ($1, '{}'::jsonb, content_fingerprint_of($1)) RETURNING id`, [content])).id;
  const rte = (id: string, key: string, ents: unknown[], rels: unknown[] = []) =>
    asRole(`SELECT record_thought_entities($1::uuid, $2, $3::jsonb, $4::jsonb, NULL, NULL) AS r`, [id, key, JSON.stringify(ents), JSON.stringify(rels)]);
  const source = (id: string, identity: string, take = false) =>
    asRole(`SELECT record_thought_source($1::uuid, 'linear', $2, $3, 'text/markdown', 'test-53', $4) AS r`, [id, identity, `canonical of ${identity} on ${id}`, take]);
  const links = (id: string, targets: string[]) =>
    asRole(`SELECT record_source_links($1::uuid, 'linear', $2::jsonb) AS r`, [id, JSON.stringify(targets.map((target) => ({ relation: "blocks", target })))]);
  const E = (name: string, type: string, confidence = 0.9) => ({ name, type, confidence });
  const R = (from: string, to: string, relation: string) => ({ from, to, relation, confidence: 0.9 });
  const keyOf = async (thought: string, name: string) => (await one<{ k: string }>(`SELECT m.extraction_key AS k FROM thought_entities m JOIN ob1_entities e ON e.id = m.entity_id WHERE m.thought_id = $1::uuid AND e.name = $2`, [thought, name]))?.k;
  const edgeKey = async (thought: string) => (await one<{ k: string }>(`SELECT extraction_key AS k FROM ob1_entity_edges WHERE thought_id = $1::uuid`, [thought]))?.k;

  const a = await put("Anita wires Hono into the server; SMD-1 blocks SMD-2.");
  const b = await put("The head row for SMD-1 moved.");
  const ents = [E("Hono", "tool"), E("Anita", "person")];
  const rels = [R("Anita", "Hono", "uses")];
  const ext1 = await rte(a, "extract:m@p1", ents, rels);
  assert(ext1.r?.ok === true && ext1.r?.mentions === 2, `an extraction runs as the role (${ext1.err || JSON.stringify(ext1.r)})`);
  const src1 = await source(a, "SMD-1");
  const lk1 = await links(a, ["SMD-2"]);
  assert(src1.r?.ok === true && src1.r?.outcome === "inserted" && lk1.r?.ok === true && lk1.r?.added === 1,
    `a structured pass records the source row and a link as the role (${src1.err || JSON.stringify(src1.r)}; ${lk1.err || JSON.stringify(lk1.r)})`);
  const str1 = await rte(a, "source:linear", ents.map((e) => ({ ...e, confidence: 1 })), rels);
  assert(str1.r?.ok === true && (await keyOf(a, "Hono")) === "source:linear" && (await edgeKey(a)) === "source:linear",
    `…and its mentions land on the extracted rows through the upsert's DO UPDATE — the structured row stands, mention and edge (${str1.err || JSON.stringify(str1.r)})`);
  const ext2 = await rte(a, "extract:m@p2", ents, rels);
  assert(ext2.r?.ok === true && (await keyOf(a, "Hono")) === "source:linear" && (await edgeKey(a)) === "source:linear",
    `an extraction onto a thought with structured rows runs as the role, and leaves them standing (${ext2.err || JSON.stringify(ext2.r)})`);
  const take = await source(b, "SMD-1", true);
  const closed = await one<{ n: number }>(`SELECT count(*)::int AS n FROM thought_facets WHERE thought_id = $1::uuid AND kind = 'link' AND valid_until IS NOT NULL`, [a]);
  assert(take.r?.ok === true && take.r?.taken_from === a && closed.n === 1 && (await keyOf(a, "Hono")) === undefined,
    `a take runs as the role: the holder's source row deleted, its link closed, its structured mentions removed (${take.err || JSON.stringify(take.r)}; closed links ${closed.n})`);

  // 056's pass, re-run by an operator as the role, on a brain with a retype
  // that merges: a place written before the gate (inserted as the owner, past
  // the writer) onto the tool of its name, a mention and an edge re-pointed.
  const ext3 = await rte(b, "extract:m@p1", [E("hono/mcp", "tool"), E("Anita", "person")]);
  const place = (await one<{ id: string }>(`INSERT INTO ob1_entities (entity_type, name, normalized_name) VALUES ('place', 'hono/mcp', normalize_entity_name('hono/mcp')) RETURNING id`)).id;
  await db.query(`INSERT INTO thought_entities (thought_id, entity_id, confidence, extraction_key) VALUES ($1::uuid, $2::uuid, 0.9, 'extract:m@p0')`, [a, place]);
  await db.query(`INSERT INTO ob1_entity_edges (thought_id, from_entity_id, to_entity_id, relation, confidence, extraction_key) SELECT $1::uuid, id, $2::uuid, 'related_to', 0.9, 'extract:m@p0' FROM ob1_entities WHERE entity_type = 'person' AND name = 'Anita'`, [a, place]);
  const gate = await asRole(`SELECT apply_entity_type_gate() AS r`);
  const merged = await one<{ n: number; t: string }>(`SELECT count(*)::int AS n, min(entity_type) AS t FROM ob1_entities WHERE normalized_name = normalize_entity_name('hono/mcp')`);
  assert(ext3.r?.ok === true && gate.r?.ok === true && gate.r?.merged_entities === 1 && merged.n === 1 && merged.t === "tool" && (await keyOf(a, "hono/mcp")) === "extract:m@p0",
    `apply_entity_type_gate() runs as the role and merges the place into the tool, its mention re-pointed (${gate.err || JSON.stringify(gate.r)})`);

  // Each privilege SMD-2216 added, taken away in turn: its path fails by that
  // table's name — so the grant, not something else, is what let it run. It
  // is given back only if --grant had given it, so the harness never grants
  // what ROLE_GRANTS omits; a privilege the role lacked answers "not held".
  const holds = async (privilege: string, table: string) =>
    (await one<{ h: boolean }>(`SELECT has_table_privilege($1, $2, $3) AS h`, [ROLE, table, privilege])).h;
  const without = async (privilege: string, table: string, run: () => Promise<{ r: J | null; err: string }>) => {
    if (!(await holds(privilege, table))) return "not held";
    await db.exec(`REVOKE ${privilege} ON ${table} FROM ${ROLE}`);
    try { return (await run()).err; } finally { await db.exec(`GRANT ${privilege} ON ${table} TO ${ROLE}`); }
  };
  const c = await put("Anita and Hono again.");
  const denied = {
    mentions: await without("UPDATE", "thought_entities", () => rte(c, "extract:m@p1", ents)),
    edges: await without("UPDATE", "ob1_entity_edges", () => rte(c, "extract:m@p1", ents, rels)),
    sources: await without("UPDATE", "thought_sources", () => source(c, "SMD-3")),
    holder: await without("DELETE", "thought_sources", () => source(c, "SMD-1", true)),
    facets: await without("INSERT", "thought_facets", () => links(b, ["SMD-4"])),
  };
  assert(/permission denied for table thought_entities/.test(denied.mentions) && /permission denied for table ob1_entity_edges/.test(denied.edges) &&
         /permission denied for table thought_sources/.test(denied.sources) && /permission denied for table thought_sources/.test(denied.holder) &&
         /permission denied for table thought_facets/.test(denied.facets),
    `without each added privilege its path is refused on that table (${Object.entries(denied).map(([k, v]) => `${k}: ${v || "ran"}`).join("; ")})`);
  const again = await rte(c, "extract:m@p1", ents, rels);
  assert(again.r?.ok === true, `…and with it back the writer runs again (${again.err || JSON.stringify(again.r)})`);

  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT prune_orphan_entities()`);
  await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);
}

// ── 54. Migration 058: node_state (SMD-2074) ──
//
// [44] reads node_state through graph-centrality and asks it directly on that
// fixture. This section holds what [44] cannot: the signatures and columns a
// second consumer (search, the ticket's second PR) is written against; the
// properties that let a caller's planner inline them; the status sets held to
// the script's; the default read needing `thoughts` alone, so a role without
// the structure group runs every mode but the dependency read; and the script
// refusing a brain without 058, or with other status sets.
console.log("\n[54] Migration 058: node_state — the five functions' columns in order, inlined into a caller's plan, the status sets graph-centrality ranks by, the default read on thoughts alone under a role without thought_sources, and the script refusing a brain without 058 or with other status sets (SMD-2074)");
{
  const run: Runner = async (text, params) => (await db.query<Record<string, unknown>>(text, params)).rows;
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT prune_orphan_entities()`);

  const fns = await q<{ sig: string; result: string; vol: string; definer: boolean; strict: boolean; config: string[] | null; lang: string; comment: string | null }>(
    `SELECT p.oid::regprocedure::text AS sig, pg_get_function_result(p.oid) AS result, p.provolatile::text AS vol, p.prosecdef AS definer, p.proisstrict AS strict,
            p.proconfig AS config, l.lanname AS lang, obj_description(p.oid, 'pg_proc') AS comment
       FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE 'node\\_%' ORDER BY 1`);
  const TS = "timestamp with time zone";
  const expected: Record<string, [string, string]> = {
    "node_dependencies()": ["s", `TABLE(system text, blocked text, blocker text, active boolean, changed_at ${TS}, gates boolean)`],
    "node_lifecycle()": ["s", `TABLE(thought_id uuid, status text, status_type text, synced_at text, created_at ${TS})`],
    "node_lifecycle_types()": ["i", "text[]"],
    "node_settled_types()": ["i", "text[]"],
    "node_state(uuid[])": ["s", `TABLE(thought_id uuid, status text, status_type text, synced_at text, created_at ${TS}, open boolean, blocked boolean, blockers text[], unknown_blockers text[], in_dependencies boolean, superseded_by uuid)`],
  };
  const off = fns.filter((f) => expected[f.sig]?.[0] !== f.vol || expected[f.sig]?.[1] !== f.result).map((f) => `${f.sig} ${f.vol} ${f.result}`);
  assert(fns.length === 5 && fns.map((f) => f.sig).join() === Object.keys(expected).join() && off.length === 0,
    `five node_* functions, each with the columns and volatility its contract states — node_state's eleven in order (${fns.map((f) => f.sig).join(", ")}; off: ${off.join("; ") || "none"})`);
  assert(fns.every((f) => f.lang === "sql" && !f.definer && !f.strict && f.config === null && (f.comment ?? "").includes("Migration 058 / SMD-2074")),
    "each is LANGUAGE sql, SECURITY INVOKER, not STRICT, with no SET — what a caller's planner needs to inline it — and its COMMENT names 058 and SMD-2074");
  const plan = async (sql: string) => (await q<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`)).map((r) => r["QUERY PLAN"]).join("\n");
  const planAll = await plan(`SELECT * FROM node_state()`);
  const planIds = await plan(`SELECT * FROM node_state('{00000000-0000-0000-0000-000000000000}'::uuid[])`);
  assert(!/Function Scan on node_/.test(planAll) && !/Function Scan on node_/.test(planIds) && /thoughts/.test(planAll),
    `node_state() and node_lifecycle() inside it are inlined: the plan scans thoughts and no node_* function, with and without ids (${planAll.split("\n")[0]})`);

  const [sets] = await q<{ known: string[]; settled: string[] }>(`SELECT node_lifecycle_types() AS known, node_settled_types() AS settled`);
  assert(sets.known.join() === LIFECYCLE_TYPES.join() && sets.settled.join() === LIFECYCLE_FILTERS.done.join() && sets.known.filter((t) => !sets.settled.includes(t)).join() === LIFECYCLE_FILTERS.open.join(),
    `058's status sets, as 105 left them, are graph-centrality's: the seven known types in order, the three settled, and known less settled is --status open (${sets.known.join()} / ${sets.settled.join()})`);

  // The read on a thought of each shape, named or not.
  // Stamped as board-sync stamps (an UPDATE of the metadata), as [44] does.
  const put = async (content: string, metadata: Record<string, unknown>) => {
    const id = (await q<{ r: { id: string } }>(`SELECT upsert_thought($1, '{}'::jsonb) AS r`, [content]))[0].r.id;
    await db.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1`, [id, JSON.stringify(metadata)]);
    return id;
  };
  const hub = await put("Open Brain runs on PostgreSQL.", { source: "linear", issue: "SMD-8001", status: "Todo", status_type: "unstarted", linear_updated_at: "2026-09-25T00:00:00.000Z" });
  const note = await put("A hand note about Open Brain.", {});
  await db.query(`SELECT record_thought_entities($1::uuid, 'extract:stub@p1', $2::jsonb, $3::jsonb, NULL, NULL)`,
    [hub, JSON.stringify([{ name: "Open Brain", type: "project", confidence: 0.9 }, { name: "PostgreSQL", type: "tool", confidence: 0.9 }]), JSON.stringify([{ from: "Open Brain", to: "PostgreSQL", relation: "depends_on", confidence: 1 }])]);
  const [counts] = await q<{ all_: number; none: number; nul: number; one: number }>(
    `SELECT (SELECT count(*) FROM node_state())::int AS all_, (SELECT count(*) FROM node_state('{}'))::int AS none, (SELECT count(*) FROM node_state('{NULL}'))::int AS nul,
            (SELECT count(*) FROM node_state(ARRAY[$1::uuid]))::int AS one`, [note]);
  const [hubRow] = await q<{ open: boolean; synced_at: string; blocked: boolean }>(`SELECT open, synced_at, blocked FROM node_state(ARRAY[$1::uuid])`, [hub]);
  assert(counts.all_ === 2 && counts.none === 0 && counts.nul === 0 && counts.one === 1 && hubRow.open === true && hubRow.synced_at === "2026-09-25T00:00:00.000Z" && hubRow.blocked === false,
    `node_state(NULL) is every thought, an empty or all-NULL list none, a named id its one row; the ticket open with its own watermark as its freshness (${JSON.stringify(counts)}, ${JSON.stringify(hubRow)})`);

  // The gate projected, as coverage reads it: its reads of the gate's table —
  // since 071 the stored mirror, ob1_source_gate, and no longer thoughts — do
  // not grow with the facets, and no subplan runs per facet (first review
  // pass: a correlated EXISTS ran once per link; second: a LATERAL aggregate
  // has no SubPlan and ran its scan once per facet; third: the scan's own loop
  // count is a property of the source rows, not the gate, so the loops are
  // compared at two facets and at four over the same source rows).
  await db.query(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-8001', 'SMD-8001', 'text/markdown')`, [hub]);
  const gateReads = async (targets: string[]) => {
    await db.query(`SELECT record_source_links($1::uuid, 'linear', $2::text::jsonb)`, [hub, JSON.stringify(targets.map((target) => ({ relation: "blocked_by", target })))]);
    const planLines = (await q<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT system, gates FROM node_dependencies()`)).map((r) => r["QUERY PLAN"]);
    const scans = planLines.filter((l) => /Scan.* on ob1_source_gate\b/.test(l));
    const loops = scans.reduce((a, l) => a + Number(/loops=(\d+)\)/.exec(l)?.[1] ?? NaN), 0);
    const [{ n }] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM node_dependencies() WHERE active`);
    return { facets: n, loops, subplan: planLines.some((l) => /SubPlan/.test(l)), thoughts: planLines.some((l) => /Scan.* on thoughts\b/.test(l)), scans: scans.map((l) => l.trim()).join(" | ") };
  };
  const atTwo = await gateReads(["SMD-8002", "SMD-8003"]);
  const atFour = await gateReads(["SMD-8002", "SMD-8003", "SMD-8004", "SMD-8005"]);
  assert(atTwo.facets === 2 && atFour.facets === 4 && atTwo.loops > 0 && atFour.loops === atTwo.loops && !atTwo.subplan && !atFour.subplan && !atTwo.thoughts && !atFour.thoughts,
    `node_dependencies()' gate is one initplan over the stored gate: its reads of ob1_source_gate are ${atTwo.loops} at two facets and ${atFour.loops} at four, none of thoughts, and no subplan runs (${atFour.scans})`);
  // The role split: every migrations' group but structure — thoughts,
  // thought_facets and the graph — with the server group's SELECT on
  // thought_sources, which it holds since 059 (search_thoughts'
  // prefer_current, SMD-2255), revoked below: graph-centrality's default
  // modes need the rest of that group (ob1_config), not the source rows.
  const ROLE = "ob1_node_reader";
  await db.exec(`CREATE ROLE ${ROLE} NOLOGIN`);
  const groups = ROLE_GRANT_GROUPS.filter((g) => g !== "structure" && ROLE_GRANTS[g].every((r) => /^\d{3}$/.test(r.since)));
  const present = new Set((await q<{ name: string; present: boolean }>(grantPresenceSql(grantedObjects()))).filter((r) => r.present).map((r) => r.name));
  for (const s of [`GRANT USAGE ON SCHEMA public TO "${ROLE}";`, ...grantStatements(ROLE, { groups, present })]) await db.exec(s);
  await db.exec(`REVOKE SELECT ON thought_sources FROM "${ROLE}"`);
  const [priv] = await q<{ sources: boolean; thoughts: boolean }>(`SELECT has_table_privilege($1, 'thought_sources', 'SELECT') AS sources, has_table_privilege($1, 'thoughts', 'SELECT') AS thoughts`, [ROLE]);
  const asRole = async (o: GraphOptions): Promise<string> => {
    await db.exec(`SET ROLE ${ROLE}`);
    try { return render(await graphReport(run, null, o)); } catch (e) { return `ERROR ${(e as Error).message.split("\n")[0]}`; } finally { await db.exec(`RESET ROLE`); }
  };
  const base: GraphOptions = { ...DEFAULT_OPTIONS, limit: 10 };
  const plainModes: GraphOptions[] = [base, { ...base, status: "open" }, { ...base, status: "active" }, { ...base, status: "done" }, { ...base, decayDone: true }];
  // One session: the modes run one after another, so a RESET ROLE never lands
  // under another mode's queries (first review pass).
  const plainOut: { o: GraphOptions; role: string; owner: string }[] = [];
  for (const o of plainModes) plainOut.push({ o, role: await asRole(o), owner: render(await graphReport(run, null, o)) });
  const startOut = await asRole({ ...base, startable: true });
  const decayOut = await asRole({ ...base, decayBlocked: true });
  assert(!priv.sources && priv.thoughts && plainOut.every((p) => p.role === p.owner) && plainOut[0].role.includes("PostgreSQL")
      && /^ERROR permission denied for table thought_sources/.test(startOut) && /^ERROR permission denied for table thought_sources/.test(decayOut),
    `a role without the structure group, and without the server group's SELECT on thought_sources, runs every mode but the dependency read, each report the owner's exactly — node_lifecycle() reads thoughts alone — and --startable and --decay-blocked are refused on thought_sources (${startOut.slice(0, 80)})`);
  await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);

  // The script's own check, on this brain as it stands, then without 058's
  // read, then with another status set.
  const startOpts = { startable: true, decayBlocked: false };
  const fine = await schemaProblem(run, DEFAULT_OPTIONS), fineStart = await schemaProblem(run, startOpts);
  await db.exec(`DROP FUNCTION node_state(uuid[])`);
  const missing = await schemaProblem(run, DEFAULT_OPTIONS);
  const missingStart = await schemaProblem(run, startOpts);
  // 058's sets alone are a brain before 105 (SMD-2935): six known, two settled.
  await reapply("058");
  const before105 = await schemaProblem(run, DEFAULT_OPTIONS);
  // Then each set apart from 105's: the known one alone, the settled one alone.
  await restoreShipped("node_lifecycle_types", "node_settled_types");
  await db.exec(`CREATE OR REPLACE FUNCTION node_lifecycle_types() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT '{triage,backlog,unstarted,started,completed,canceled,duplicate,weird}'::text[] $$`);
  const skewKnown = await schemaProblem(run, DEFAULT_OPTIONS);
  await restoreShipped("node_lifecycle_types", "node_settled_types");
  await db.exec(`CREATE OR REPLACE FUNCTION node_settled_types() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT '{completed,canceled}'::text[] $$`);
  const skewSettled = await schemaProblem(run, DEFAULT_OPTIONS);
  await db.exec(`CREATE OR REPLACE FUNCTION node_settled_types() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT '{duplicate,canceled,completed}'::text[] $$`);
  const reordered = await schemaProblem(run, DEFAULT_OPTIONS);
  await reapply("058");
  // A later migration reshapes node_state by DROP and CREATE; --reapply
  // replays 058 over that shape, which it drops first (second review pass).
  await db.exec(`DROP FUNCTION node_state(uuid[]); CREATE FUNCTION node_state(p_ids uuid[] DEFAULT NULL) RETURNS TABLE (thought_id uuid, as_of timestamptz) LANGUAGE sql STABLE AS $$ SELECT id, now() FROM thoughts $$`);
  let replayError = "";
  try { await reapply("058"); } catch (e) { replayError = (e as Error).message; }
  const [shape] = await q<{ result: string }>(`SELECT pg_get_function_result('node_state(uuid[])'::regprocedure) AS result`);
  assert(replayError === "" && shape.result === expected["node_state(uuid[])"][1],
    `058 replays over a reshaped node_state — it drops the three table functions before creating them — and leaves its own eleven columns (${replayError || "replayed"})`);
  assert(fine === null && fineStart === null
      && missing === "graph-centrality reads a thought's lifecycle through node_state: migration 058 is not applied. Run db/migrate.ts."
      && missingStart === "graph-centrality reads a thought's lifecycle and its blockers through node_state: migration 058 is not applied. Run db/migrate.ts."
      && (before105 ?? "").includes("this brain's node_lifecycle_types() and node_settled_types() (058, 105) hold triage,backlog,unstarted,started,completed,canceled (settled: completed,canceled). Update whichever is behind: the brain with db/migrate.ts (105 adds duplicate; after an older tree's --reapply, this tree's --reapply), the script with a newer checkout.")
      && (skewKnown ?? "").includes("hold triage,backlog,unstarted,started,completed,canceled,duplicate,weird (settled: completed,canceled,duplicate)")
      && (skewSettled ?? "").includes("hold triage,backlog,unstarted,started,completed,canceled,duplicate (settled: completed,canceled)") && reordered === null,
    `schemaProblem: nothing on a migrated brain; without node_state every mode is refused naming 058 (the dependency flags naming the blockers too); 058's sets alone (a brain before 105) are refused naming both sets and each remedy, as is a known set or a settled set that alone is not the script's, and the same members in another order are not (${JSON.stringify([fine, before105, skewKnown, skewSettled, reordered])})`);
  // The replays above left 058's bodies; 068 redefines two of them over its
  // projection and 071 two over its gate (node_state again, and
  // node_dependencies, which only 071 redefines), and the sections after read
  // the shipped ones — named both, as node_lifecycle's last definer is 068 and
  // node_state's 071 — and 105's status sets.
  await restoreShipped("node_state", "node_lifecycle", "node_dependencies", "node_lifecycle_types", "node_settled_types");

  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT prune_orphan_entities()`);
}

// ── 55. Migration 059: search_thoughts_current (SMD-2255, SMD-2074's second consumer) ──
//
// The hybrid with settled and superseded thoughts ranked below current ones,
// for search_thoughts' opt-in prefer_current. Every row sits at a controlled
// cosine to the query's axis ([21]'s construction), so each rank is known.
// Held here: the contract (signature, columns, settings, the weight); with
// nothing to demote, the hybrid's first N at its window, row for row over
// [21]'s grid; the rule — who is demoted and who is not, the weight exactly,
// once; ties to the current row, then the hybrid's order (a literal-only
// query's zeros); what 0.25 does to an exact-literal hit; the window and its
// exactness, both branches; the clamp; the coverage columns; node_state's
// dependency joins dropped from the plan; the grant the server group now
// holds; a replay over a reshape. The tie-break's teeth are test-live [27]'s:
// this section's small plans hand the rows to the sort in the hybrid's order,
// so a tie-break by that order is invisible here.
console.log("\n[55] Migration 059: search_thoughts_current — the hybrid with settled and superseded thoughts ranked below current ones, on request: the contract, the hybrid's rows when nothing is demoted, who is demoted and by exactly what, an exact-literal hit's cost, the window, and the server group's grant (SMD-2255)");
{
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT prune_orphan_entities()`);
  const Q = unit(0);
  const { rnd: rnd55 } = seededRandom(2255);
  const at = (cos: number) => {
    const r = Array.from({ length: 32 }, () => rnd55() - 0.5);
    const n = Math.hypot(...r);
    const s = Math.sqrt(1 - cos * cos);
    const v = new Array(EMBEDDING_DIM).fill(0);
    for (let k = 0; k < 32; k++) v[1 + k] = (r[k] / n) * s;
    v[0] = cos;
    return `[${v.join(",")}]`;
  };
  const put = async (content: string, cos: number, metadata: Record<string, unknown>, supersedes?: string) => {
    const env: Record<string, unknown> = { metadata: { type: "note", ...metadata } };
    if (supersedes) env.supersedes = supersedes;
    return (await q<{ r: { id: string } }>(`SELECT upsert_thought($1, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify(env), at(cos)]))[0].r.id;
  };
  const stamp = (id: string, keys: Record<string, unknown>) => db.query(`UPDATE thoughts SET metadata = metadata || $2::jsonb WHERE id = $1`, [id, JSON.stringify(keys)]);
  type Row = { id: string; score: number; fused: number; demoted: string[] | null; window_rows: number; window_known: number; window_demoted: number; window_synced_at: string | null; window_exact: boolean };
  const current = (text: string, threshold: number, count: number, filter: Record<string, unknown> = {}, recency = 0) =>
    q<Row>(`SELECT id::text AS id, score, fused, demoted, window_rows, window_known, window_demoted, window_synced_at, window_exact
              FROM search_thoughts_current($1::vector, $2, $3::float, $4::int, $5::jsonb, $6::float, 90.0::float)`, [Q, text, threshold, count, JSON.stringify(filter), recency]);
  const hybrid = (text: string, threshold: number, count: number, filter: Record<string, unknown> = {}, recency = 0) =>
    q<{ id: string; score: number }>(`SELECT id::text AS id, score FROM search_thoughts_hybrid($1::vector, $2, $3::float, $4::int, $5::jsonb, $6::float, 90.0::float)`, [Q, text, threshold, count, JSON.stringify(filter), recency]);

  // The contract.
  const [fn] = await q<{ result: string; vol: string; lang: string; definer: boolean; strict: boolean; config: string[] | null; comment: string | null }>(
    `SELECT pg_get_function_result(p.oid) AS result, p.provolatile::text AS vol, l.lanname AS lang, p.prosecdef AS definer, p.proisstrict AS strict, p.proconfig AS config,
            obj_description(p.oid, 'pg_proc') AS comment
       FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = to_regprocedure($1)`, [SEARCH_THOUGHTS_CURRENT_SIGNATURE]);
  const [wt] = await q<{ w: number; vol: string }>(`SELECT search_demote_weight() AS w, (SELECT provolatile::text FROM pg_proc WHERE proname = 'search_demote_weight') AS vol`);
  const hybridCols = (await q<{ r: string }>(`SELECT pg_get_function_result(to_regprocedure($1)) AS r`, [SEARCH_THOUGHTS_HYBRID_SIGNATURE]))[0].r.replace(/\)$/, "");
  assert(fn?.result === `${hybridCols}, fused double precision, demoted text[], window_rows integer, window_known integer, window_demoted integer, window_synced_at text, window_exact boolean)`
      && fn.vol === "s" && fn.lang === "plpgsql" && !fn.definer && !fn.strict && JSON.stringify(fn.config) === '["jit=off"]' && (fn.comment ?? "").includes("Migration 059 / SMD-2255")
      && wt.w === 0.25 && wt.vol === "i",
    `search_thoughts_current: the hybrid's eleven columns in order, then fused, demoted and the window's five; STABLE, LANGUAGE plpgsql since 068 (its plan cached), invoker, not strict, jit off alone; the weight IMMUTABLE and 0.25 (${fn?.result?.slice(-160)})`);

  // Nothing demotable: plain rows only (a filter keeps the demotable ones out).
  const plain: string[] = [];
  for (let i = 0; i < 24; i++) plain.push(await put(i % 5 === 0 ? `plain ${i} ERR_5501 config` : `plain ${i} about alpha`, 0.55 + 0.4 * rnd55(), { kind: "plain" }));
  // The wrapper reads the hybrid at its window W = min(100, 4N): its top N is
  // the hybrid's first N at W, row for row and score for score. Against the
  // hybrid at N it is the same for a query with no identifier; with one, a
  // literal hit the vector arm reached only at W ranks higher there (the
  // hybrid prices a literal hit's meaning only within its own window, 017),
  // so that is compared at W alone.
  let compared = 0, sameAtW = true, sameAtN = true, firstMiss = "";
  for (const threshold of [-1, 0, 0.5]) for (const count of [1, 3, 10, 25, 100]) for (const text of ["alpha beta", "ERR_5501 alpha"]) for (const recency of [0, 0.3]) {
    const hW = (await hybrid(text, threshold, Math.min(100, 4 * count), { kind: "plain" }, recency)).slice(0, count);
    const hN = await hybrid(text, threshold, count, { kind: "plain" }, recency);
    const c = await current(text, threshold, count, { kind: "plain" }, recency);
    compared++;
    const cPairs = JSON.stringify(c.map((r) => [r.id, r.score]));
    if (cPairs !== JSON.stringify(hW.map((r) => [r.id, r.score])) || c.some((r) => r.fused !== r.score || r.demoted !== null)) {
      if (sameAtW) firstMiss = `thr ${threshold} n ${count} "${text}" rec ${recency}`;
      sameAtW = false;
    }
    if (text === "alpha beta" && JSON.stringify(c.map((r) => r.id)) !== JSON.stringify(hN.map((r) => r.id))) sameAtN = false;
  }
  assert(sameAtW && sameAtN, `with nothing to demote, search_thoughts_current is the hybrid's first N at its window, row for row and score for score, over ${compared} calls (thresholds, counts 1 to 100, a needle, a recency weight), and the hybrid at N itself for a query with no identifier; fused equals score and nothing is marked demoted ${firstMiss}`);

  // The rule, on rows ranked high by meaning.
  const settled = await put("the settled ticket about alpha", 0.97, { kind: "demo" });
  await stamp(settled, { source: "linear", issue: "SMD-5501", status: "Done", status_type: "completed", linear_updated_at: "2026-09-20T00:00:00.000Z" });
  const canceled = await put("the canceled ticket about alpha", 0.965, { kind: "demo" });
  await stamp(canceled, { source: "linear", issue: "SMD-5502", status: "Canceled", status_type: "canceled", linear_updated_at: "2026-09-21T00:00:00.000Z" });
  const note = await put("a note filed under the settled ticket about alpha", 0.96, { kind: "demo" });
  await stamp(note, { ticket: "SMD-5501" });
  const oldVersion = await put("the older version of the alpha decision", 0.955, { kind: "demo" });
  const newVersion = await put("the current version of the alpha decision", 0.62, { kind: "demo" }, oldVersion);
  const bothOld = await put("a settled ticket's earlier row about alpha", 0.95, { kind: "demo" });
  await stamp(bothOld, { source: "linear", issue: "SMD-5503", status: "Done", status_type: "completed" });
  const bothHead = await put("the settled ticket's head row about alpha", 0.6, { kind: "demo" }, bothOld);
  await stamp(bothHead, { source: "linear", issue: "SMD-5503", status: "Done", status_type: "completed", linear_updated_at: "2026-09-22T00:00:00.000Z" });
  const blocked = await put("the blocked live ticket about alpha", 0.945, { kind: "demo" });
  await stamp(blocked, { source: "linear", issue: "SMD-5510", status: "Todo", status_type: "unstarted", linear_updated_at: "2026-09-23T00:00:00.000Z" });
  await db.query(`SELECT record_thought_source($1::uuid, 'linear', 'SMD-5510', 'SMD-5510', 'text/markdown')`, [blocked]);
  await db.query(`SELECT record_source_links($1::uuid, 'linear', '[{"relation": "blocked_by", "target": "SMD-5599"}]'::jsonb)`, [blocked]);
  const unknown = await put("a row with an unknown status about alpha", 0.94, { kind: "demo" });
  await stamp(unknown, { status_type: "weird" });
  const live = await put("the live ticket about alpha", 0.9, { kind: "demo" });
  await stamp(live, { source: "linear", issue: "SMD-5504", status: "In Progress", status_type: "started", linear_updated_at: "2026-09-24T00:00:00.000Z" });
  const [blockedState] = await q<{ blocked: boolean }>(`SELECT blocked FROM node_state(ARRAY[$1::uuid])`, [blocked]);
  const demoAll = { kind: "demo" };
  const c10 = await current("alpha beta", -1, 10, demoAll);
  const h40 = await hybrid("alpha beta", -1, 40, demoAll);
  const why = new Map(c10.map((r) => [r.id, r.demoted === null ? "-" : r.demoted.join("+")]));
  const demotedIds = new Set([settled, canceled, note, oldVersion, bothOld, bothHead]);
  const firstDemoted = c10.findIndex((r) => r.demoted !== null);
  const partitioned = c10.slice(0, firstDemoted).every((r) => !demotedIds.has(r.id)) && c10.slice(firstDemoted).every((r) => demotedIds.has(r.id));
  const hybridOrder = (ids: string[]) => h40.map((r) => r.id).filter((id) => ids.includes(id));
  const keptOrder = JSON.stringify(c10.filter((r) => r.demoted === null).map((r) => r.id)) === JSON.stringify(hybridOrder(c10.filter((r) => r.demoted === null).map((r) => r.id)))
    && JSON.stringify(c10.filter((r) => r.demoted !== null).map((r) => r.id)) === JSON.stringify(hybridOrder(c10.filter((r) => r.demoted !== null).map((r) => r.id)));
  const exactWeight = c10.every((r) => r.score === (r.demoted === null ? r.fused : r.fused * 0.25));
  assert(blockedState?.blocked === true && [settled, canceled, note, oldVersion, bothOld, bothHead, blocked, unknown, live, newVersion].map((id) => why.get(id)).join() === "completed,canceled,completed,superseded,completed+superseded,completed,-,-,-,-",
    `who is demoted: the completed and the canceled ticket, a note under the settled ticket (its ticket's lifecycle), the superseded version, a settled row that is superseded too (one mark each), and that ticket's head (settled itself); not a blocked ticket (node_state.blocked ${blockedState?.blocked}), an unknown status, a live ticket, or the current version of a decision (${[settled, canceled, note, oldVersion, bothOld, bothHead, blocked, unknown, live, newVersion].map((id) => why.get(id)).join()})`);
  assert(partitioned && keptOrder && exactWeight && c10.length === 10,
    "every current row ranks above every demoted one, each group in the hybrid's own order, and a demoted row's score is exactly 0.25 of its fused score — once, when it is both settled and superseded");

  // A query that is only a literal: every row without it scores 0, and 0 ×
  // 0.25 is 0 — the tie goes to the current row (first review pass: without
  // that the demoted zeros stayed among the current ones, each marked as
  // ranked below them). Four rows carry LIT_5599 and no vector, so their
  // fused scores tie and the hybrid's own order must decide among them.
  const litKeys: string[] = [];
  for (let i = 0; i < 4; i++) litKeys.push((await q<{ r: { id: string } }>(`SELECT upsert_thought($1, $2::jsonb) AS r`, [`LIT_5599 — a keyword-only note ${i}`, JSON.stringify({ metadata: { type: "note", kind: "lit" } })]))[0].r.id);
  await stamp(litKeys[1], { source: "linear", issue: "SMD-5701", status: "Done", status_type: "completed" });
  const litVec: string[] = [];
  for (const cos of [0.9, 0.8, 0.7, 0.6]) litVec.push(await put(`a lit neighbour at ${cos}`, cos, { kind: "lit" }));
  await stamp(litVec[0], { source: "linear", issue: "SMD-5702", status: "Done", status_type: "completed" });
  await stamp(litVec[2], { source: "linear", issue: "SMD-5703", status: "Done", status_type: "completed" });
  const litOn = await current("LIT_5599", -1, 8, { kind: "lit" });
  const litOff = await hybrid("LIT_5599", -1, 8, { kind: "lit" });
  const zeros = litOn.filter((r) => r.fused === 0);
  const firstDemotedZero = zeros.findIndex((r) => r.demoted !== null);
  const hybridOrderOf = (ids: string[]) => litOff.map((r) => r.id).filter((id) => ids.includes(id));
  const currentKeys = litOn.filter((r) => r.fused > 0 && r.demoted === null).map((r) => r.id);
  assert(litOn.length === 8 && zeros.length === 4 && firstDemotedZero === 2 && zeros.slice(2).every((r) => r.demoted !== null) && zeros.slice(0, 2).every((r) => r.demoted === null)
      && JSON.stringify(currentKeys) === JSON.stringify(hybridOrderOf(currentKeys)) && currentKeys.length === 3
      && litOn.findIndex((r) => r.id === litKeys[1]) === 3,
    `on a literal-only query the demoted rows that score 0 rank below the current ones that do, the three current literal hits keep the hybrid's order among their tied scores, and the demoted literal hit keeps 0.25 of its needle bonus, above every zero (${litOn.map((r) => `${r.fused > 0 ? "k" : "z"}${r.demoted ? "D" : ""}`).join(" ")})`);

  // window_exact's second branch: a full window (4 rows at N 1) with nothing
  // demoted holds N current rows, so its top N is exact though the list goes on.
  const full = await current("alpha beta", -1, 1, { kind: "plain" });
  assert(full.length === 1 && full[0].window_rows === 4 && full[0].window_demoted === 0 && full[0].window_exact === true,
    `a full window holding at least N current rows is exact: at N 1 the window is 4 of the 24 plain rows, none demoted (${JSON.stringify(full[0] && [full[0].window_rows, full[0].window_demoted, full[0].window_exact])})`);
  // The clamp is 017's: 0 and a negative count are 1, over 100 is 100.
  const clampOk = (await Promise.all([0, -5, 500].map(async (n) => (await current("alpha beta", -1, n, { kind: "plain" })).length === (await hybrid("alpha beta", -1, n, { kind: "plain" })).length))).every(Boolean);
  const [nullCount] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM search_thoughts_current($1::vector, 'alpha beta', -1, NULL, '{"kind": "plain"}'::jsonb)`, [Q]);
  assert(clampOk && nullCount.n === 10, `a count of 0, -5 or 500 returns what the hybrid returns for it, and NULL is 10 — 017's clamp, held to the hybrid's (${nullCount.n})`);

  // An exact-literal hit on a settled thought is demoted too: off, the key's
  // ticket is first; on, it sinks below the current meaning-matches.
  await db.query(`UPDATE thoughts SET content = 'SMD-5501 — ' || content WHERE id = $1`, [settled]);
  const offKey = await hybrid("what happened with SMD-5501", 0, 10, demoAll);
  const onKey = await current("what happened with SMD-5501", 0, 10, demoAll);
  const liveKey = await put("LIVE_5577 — the live ticket's key, about alpha", 0.3, { kind: "demo" });
  const onLiveKey = await current("what happened with LIVE_5577", 0, 10, demoAll);
  assert(offKey[0]?.id === settled && onKey[0]?.id !== settled && onKey.findIndex((r) => r.id === settled) > onKey.findIndex((r) => r.id === live) && onLiveKey[0]?.id === liveKey,
    `an exact hit on a settled ticket is first by default and sinks below the current meaning-matches with the flag (rank ${onKey.findIndex((r) => r.id === settled) + 1}); a current exact hit stays first`);
  await db.query(`DELETE FROM thoughts WHERE id = $1`, [liveKey]);

  // Coverage and freshness, on every row: the window's size, how many carry a
  // lifecycle, how many were demoted, the latest source watermark among them.
  const cov = c10[0];
  assert(cov.window_rows === h40.length && cov.window_demoted === 6 && cov.window_known === 7 && cov.window_synced_at === "2026-09-24T00:00:00.000Z" && cov.window_exact === true && c10.every((r) => r.window_rows === cov.window_rows),
    `the window's coverage on every row: ${cov.window_rows} rows, ${cov.window_known} with a lifecycle (the five ticket rows, the note and the settled twin; not the unknown status or the two decision versions), ${cov.window_demoted} demoted, the latest watermark ${cov.window_synced_at}, exact`);

  // The window: W = min(100, 4N). Thirty-five settled rows above ten live ones:
  // at N 10 the window (40) holds five live rows, so its top ten is not the
  // whole list re-weighted, and says so; at N 25 the window is 100 and holds all.
  for (let i = 0; i < 35; i++) {
    const id = await put(`crowd ${i} — settled, about alpha`, 0.9 + 0.09 * rnd55(), { kind: "crowd" });
    await stamp(id, { source: "linear", issue: `SMD-56${String(i).padStart(2, "0")}`, status: "Done", status_type: "completed" });
  }
  const crowdLive: string[] = [];
  for (let i = 0; i < 10; i++) crowdLive.push(await put(`crowd ${i} — live, about alpha`, 0.5 + 0.3 * rnd55(), { kind: "crowd" }));
  const narrow = await current("alpha beta", -1, 10, { kind: "crowd" });
  const wide = await current("alpha beta", -1, 25, { kind: "crowd" });
  const liveIn = (rows: Row[]) => rows.filter((r) => crowdLive.includes(r.id)).length;
  assert(narrow[0].window_rows === 40 && narrow[0].window_demoted === 35 && narrow[0].window_exact === false && liveIn(narrow) === 5
      && wide[0].window_rows === 45 && wide[0].window_exact === true && liveIn(wide) === 10 && JSON.stringify(wide.slice(0, 10).map((r) => r.id).sort()) === JSON.stringify([...crowdLive].sort()),
    `the window is min(100, 4N): at N 10 it holds 40 rows, 35 demoted, so only 5 of the 10 live rows are read and window_exact is false; at N 25 it holds all 45 and the 10 live rows lead (${narrow[0].window_rows}/${narrow[0].window_demoted}/${narrow[0].window_exact}; ${wide[0].window_rows}/${wide[0].window_exact})`);

  // node_state's dependency joins are not executed for the columns read: the
  // join shape the wrapper uses, under ANALYZE, scans no link facet and no
  // source row (the grant is still needed — privileges are checked on them).
  const joinPlan = (await q<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
      SELECT w.id, s.open, s.superseded_by, s.status_type, s.synced_at FROM (SELECT id FROM thoughts LIMIT 40) w LEFT JOIN node_state(NULL) s ON s.thought_id = w.id`)).map((r) => r["QUERY PLAN"]);
  const depScans = joinPlan.filter((l) => /on thought_(facets|sources)\b/.test(l) && !/never executed/.test(l));
  assert(depScans.length === 0 && !joinPlan.some((l) => /Function Scan on node_/.test(l)),
    `node_state(NULL) joined for open, superseded_by, status_type and synced_at is inlined and runs no scan of thought_facets or thought_sources (${depScans.map((l) => l.trim()).join(" | ") || "none"})`);

  // The grant: the server group's SELECT on thought_sources runs it; the
  // capture group alone is refused on that table.
  const asGroups = async (groups: string[]) => {
    const role = `ob1_search_${groups.join("_")}`;
    await db.exec(`CREATE ROLE ${role} NOLOGIN`);
    const present = new Set((await q<{ name: string; present: boolean }>(grantPresenceSql(grantedObjects()))).filter((r) => r.present).map((r) => r.name));
    for (const s of [`GRANT USAGE ON SCHEMA public TO "${role}";`, ...grantStatements(role, { groups: groups as never, present })]) await db.exec(s);
    await db.exec(`SET ROLE ${role}`);
    let out = "";
    try { out = `${(await current("alpha beta", 0, 5, demoAll)).length} rows`; } catch (e) { out = (e as Error).message.split("\n")[0]; } finally { await db.exec(`RESET ROLE`); }
    await db.exec(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    return out;
  };
  const withServer = await asGroups(["capture", "server"]);
  const captureOnly = await asGroups(["capture"]);
  // Since 068 the columns the wrapper reads come from its projection, and the
  // dependency subqueries that name thought_sources are removed before they
  // are planned — so their tables are not checked, and the capture group alone
  // runs it (at 059 it was refused on thought_sources; the dependency read
  // still is, [54]).
  assert(withServer === "5 rows" && captureOnly === "5 rows" && ROLE_GRANTS.server.some((r) => (r as { table?: string }).table === "thought_sources"),
    `a role with the capture and server groups runs it, and since 068 the capture group alone does too (${withServer}; ${captureOnly})`);

  // A later migration reshapes the wrapper by DROP and CREATE; --reapply
  // replays 059 over it, which drops it first.
  await db.exec(`DROP FUNCTION search_thoughts_current(vector, text, float, int, jsonb, float, float);
    CREATE FUNCTION search_thoughts_current(query_embedding vector(${EMBEDDING_DIM}), query_text text, match_threshold float DEFAULT 0.7, match_count int DEFAULT 10, filter jsonb DEFAULT '{}', recency_weight float DEFAULT 0, half_life_days float DEFAULT 90)
      RETURNS TABLE (id uuid, as_of timestamptz) LANGUAGE sql STABLE AS $$ SELECT id, now() FROM thoughts $$`);
  let replayError = "";
  try { await reapply("059"); } catch (e) { replayError = (e as Error).message; }
  const [reshaped] = await q<{ r: string }>(`SELECT pg_get_function_result(to_regprocedure($1)) AS r`, [SEARCH_THOUGHTS_CURRENT_SIGNATURE]);
  assert(replayError === "" && reshaped.r === fn?.result, `059 replays over a reshaped wrapper — it drops it first — and leaves its own columns (${replayError || "replayed"})`);
  // 059's replay put its sql body back; 068 re-creates the shipped plpgsql one.
  await restoreShipped("search_thoughts_current");

  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`SELECT prune_orphan_entities()`);
}

console.log("\n[56] Migration 060: the write functions append then project — the event first, one projector writing the row, the audit trigger the check under ob1.projecting and the writer for a raw write; the vector snapshot seeded and fed live; the five accepted deltas and the sixth the write path forced; the log replays through the same projector (SMD-2116)");
{
  // One transaction per attempt: the settings are transaction-local and a refusal rolls the attempt back.
  const refusedTx = async (stmts: string[]) => { try { await db.transaction(async (tx) => { for (const s of stmts) await tx.exec(s); }); return ""; } catch (e) { return (e as Error).message; } };
  const fnComment = async (sig: string) => String((await one<{ c: string | null }>(`SELECT obj_description($1::regprocedure, 'pg_proc') AS c`, [sig])).c ?? "");
  type Diff = Record<string, unknown> & { content?: unknown; metadata?: Record<string, unknown>; supersedes?: unknown; embedding_present?: unknown; content_fingerprint?: { before: string | null; after: string | null } };
  type Ev = { id: string; action: string; diff: Diff; actor_name: string | null; actor_kind: string | null; created_at: string; seq: number };
  const eventsOf = async (id: string) => q<Ev>(`SELECT id, action, diff, actor_name, actor_kind, created_at::text AS created_at, seq FROM thought_audit WHERE thought_id = $1::uuid ORDER BY created_at, seq`, [id]);
  const audits = async () => (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_audit`)).c;
  type Row = { content: string; fp: string | null; metadata: Record<string, unknown> | null; vec: string | null; label: string | null; supersedes: string | null; derived_from: unknown; created_at: string; updated_at: string | null };
  const rowOf = async (id: string) => one<Row>(`SELECT content, content_fingerprint AS fp, metadata, embedding::text AS vec, embedding_model AS label, supersedes::text AS supersedes, derived_from, created_at::text AS created_at, updated_at::text AS updated_at FROM thoughts WHERE id = $1::uuid`, [id]);
  const MODEL = EMBEDDING_MODEL;  // the label the suite's rows carry and ob1_config records — what a replay reads the snapshot under
  const snapshotOf = async (fp: string, model = MODEL) => one<{ vec: string; dims: number; taken_at: string }>(`SELECT embedding::text AS vec, dims, taken_at::text AS taken_at FROM ob1_embedding_snapshot WHERE content_fingerprint = $1 AND embedding_model = $2`, [fp, model]);
  const snapshots = async () => (await one<{ c: number }>(`SELECT count(*)::int AS c FROM ob1_embedding_snapshot`)).c;
  const ACTOR = { name: "op-key", via: "test-door" };
  const cap = async (content: string, at: number | null, extra: Record<string, unknown> = {}) =>
    (await one<{ r: { id: string; existed: boolean; supersedes: string | null } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`,
      [content, JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: at === null ? undefined : MODEL, ...extra }), at === null ? null : unit(at)])).r;
  type EditR = { ok: boolean; id?: string; updated_at?: string; error?: string; current_updated_at?: string; duplicate_of?: string; fingerprint_held_by?: string };
  const edit = async (id: string, content: string | null, patch: Record<string, unknown> | null, at: number | null = null, extra: { since?: string; provenance?: Record<string, unknown>; chunks?: unknown[]; event?: Record<string, unknown> } = {}) =>
    (await one<{ r: EditR }>(
      `SELECT update_thought($1::uuid, $2::text, $3::jsonb, $4::vector, $5::jsonb, $6::timestamptz, $7::jsonb, CASE WHEN $4::vector IS NULL THEN NULL ELSE $10::text END, $8::jsonb, $9::jsonb) AS r`,
      [id, content, patch === null ? null : JSON.stringify(patch), at === null ? null : unit(at), extra.chunks ? JSON.stringify(extra.chunks) : null, extra.since ?? null, JSON.stringify(ACTOR), extra.provenance ? JSON.stringify(extra.provenance) : null, extra.event ? JSON.stringify(extra.event) : null, MODEL])).r;
  type DelR = { ok: boolean; id?: string; error?: string; detached?: number; cited_by?: number };
  const del = async (id: string, detach = false) => (await one<{ r: DelR }>(`SELECT delete_thought($1::uuid, $2::jsonb, $3::boolean) AS r`, [id, JSON.stringify(ACTOR), detach])).r;
  const settings = async (tx: { query: typeof db.query }) => (await tx.query<{ p: string; t: string; r: string; am: string; cd: string; ev: string }>(
    `SELECT current_setting('ob1.projecting', true) AS p, current_setting('ob1.projecting_thought', true) AS t, current_setting('ob1.projecting_replay', true) AS r, current_setting('ob1.actor_amend', true) AS am, current_setting('ob1.cited_delete', true) AS cd, current_setting('ob1.event', true) AS ev`)).rows[0];

  await restoreShipped("upsert_thought", "update_thought", "delete_thought", "thoughts_write_audit", "update_updated_at");
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_agents`);
  await db.exec(`DELETE FROM ob1_embedding_snapshot`);
  await db.exec(`SELECT set_agent_kind('op-key', 'operator')`);

  // The shape: the functions, the sentinels where the readers look, the
  // trigger set on thoughts, the table, the comments.
  for (const fn of ["ob1_project_thought_event", "ob1_refresh_thought_vector", "ob1_snapshot_embedding", "update_thought", "delete_thought"])
    assert((await functionsNamed(fn)) === 1, `one ${fn}`);
  assert((await functionsNamed("upsert_thought")) === 3, "still exactly three upsert_thought overloads — the 4-argument form delegates (013's body, redefined by 061 for the windows' lineage row)");
  const two = await src("upsert_thought(text, jsonb)"), three = await src("upsert_thought(text, jsonb, vector)"), four = await src("upsert_thought(text, jsonb, vector, jsonb)");
  const upd = await src(UPDATE_THOUGHT_SIGNATURE), dlt = await src("delete_thought(uuid, jsonb, boolean)"), trig = await src("thoughts_write_audit()");
  const PROJECTS = /ob1:capture-appends-then-projects/;
  assert(PROJECTS.test(two) && PROJECTS.test(three) && PROJECTS.test(upd) && PROJECTS.test(dlt) && !PROJECTS.test(four), "the new sentinel stands in the three writers' four bodies and not in the delegating 4-argument form");
  assert(/ob1:capture-takes-fingerprint-lock/.test(two) && /ob1:capture-takes-fingerprint-lock/.test(three) && /ob1:capture-sets-write-event/.test(two) && /ob1:capture-sets-write-event/.test(three) && /ob1:re-capture-writes-no-provenance/.test(three) && /ob1:vector-replaces-chunks/.test(three) && /ob1:unchanged-edit-not-duplicate/.test(upd) && /ob1:supersession-review/.test(upd) && /ob1:supersession-review/.test(dlt),
    "every sentinel 033, 035, 022, 046, 018 and 036 planted in the bodies is carried");
  assert(/ob1:projection-checked-against-its-event/.test(trig) && /ob1:capture-event-carries-content/.test(trig) && /ob1:audit-event-from-the-key/.test(trig) && /ob1_append_thought_event\(/.test(trig), "the trigger carries 060's check sentinel beside 055's two, and still calls the append for a raw write");
  assert(!/UPDATE thoughts SET/.test(upd) && !/date_trunc\('milliseconds', COALESCE\(updated_at, created_at\)\)\s*<=/.test(upd) && /ob1_project_thought_event\(/.test(upd) && /ob1_refresh_thought_vector\(/.test(upd) && /ob1_append_thought_event\(/.test(upd),
    "update_thought writes no UPDATE of its own — 046's second if_unchanged_since predicate is gone with it — and appends, projects or refreshes");
  assert(/FOR NO KEY UPDATE/.test(two) && !/ON CONFLICT \(/.test(two) && !/ON CONFLICT \(/.test(three), "the 2-argument form locks the row it lands on as the 3-argument form does, and neither writes an INSERT … ON CONFLICT");
  assert(!/set_config\('ob1\.event', COALESCE/.test(two) && !/set_config\('ob1\.event', COALESCE/.test(three) && !/set_config\('ob1\.event', COALESCE/.test(upd) && (two.match(/set_config\('ob1\.event', ''/g) ?? []).length === 1 && (upd.match(/set_config\('ob1\.event', ''/g) ?? []).length === 1 && (dlt.match(/set_config\('ob1\.event', ''/g) ?? []).length === 1,
    "no body sets the event for the trigger any more; every body clears it once — 046's anti-inheritance rule");
  const trigs = (await q<{ n: string; d: string }>(`SELECT tgname AS n, pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND NOT tgisinternal ORDER BY tgname`));
  assert(trigs.map((t) => t.n).join(",") === "priority_close_on_thought_delete,thoughts_audit,thoughts_client_key_set_once,thoughts_close_relations,thoughts_delete_clears_event,thoughts_drop_derivations,thoughts_entity_extraction,thoughts_guard_citation_sources,thoughts_node_projection_delete,thoughts_node_projection_insert,thoughts_node_projection_truncate,thoughts_node_projection_update,thoughts_node_source_gate_update,thoughts_record_vector_lineage,thoughts_refuse_forgotten,thoughts_snapshot_embedding,thoughts_stamp_actor,thoughts_subject_pool,thoughts_updated_at,thoughts_window_queue",
    `twenty triggers on thoughts — 060 adds the snapshot's, 061 the vector lineage's and the drop after a delete, 068 the node_state projection's four ([62]), 071 the gate's status move ([65]), 084 the relations' close after a delete ([74]), 112 the client_key's set-once ([100]), 113 the subject pool's ([101]), 136 the priority statements' close after a delete ([123]), 139 the refusal of a forgotten text ([129]), 179 the window's queue ([162]), and none is renamed (${trigs.map((t) => t.n).join(", ")})`);
  assert(/AFTER INSERT OR UPDATE ON public\.thoughts FOR EACH ROW EXECUTE FUNCTION ob1_snapshot_embedding\(\)/.test(trigs.find((t) => t.n === "thoughts_snapshot_embedding")?.d ?? ""), `the snapshot trigger fires after every insert and update, bound to no column (a probe that drops one keeps it) (${trigs.find((t) => t.n === "thoughts_snapshot_embedding")?.d})`);
  const cols = (await q<{ c: string; t: string }>(`SELECT column_name AS c, udt_name AS t FROM information_schema.columns WHERE table_name = 'ob1_embedding_snapshot' ORDER BY ordinal_position`)).map((c) => `${c.c}:${c.t}`).join(",");
  assert(cols === "content_fingerprint:text,embedding_model:text,embedding:vector,dims:int4,taken_at:timestamptz", `the snapshot's five columns (${cols})`);
  assert(/PRIMARY KEY \(content_fingerprint, embedding_model\)/.test((await one<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'ob1_embedding_snapshot'::regclass AND contype = 'p'`)).d), "…keyed by (content_fingerprint, embedding_model) — SMD-1998's key");
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM pg_constraint WHERE conrelid = 'ob1_embedding_snapshot'::regclass AND contype = 'f'`)).c === 0, "…and no foreign key: a row outlives the thought it came from");
  assert(/Seeded once by 060/.test((await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["ob1_embedding_snapshot"])).c ?? "") && /never moves a taken_at/.test((await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["ob1_embedding_snapshot"])).c ?? ""), "the table's comment states the seed and the replay exclusion");
  const updc = await fnComment(UPDATE_THOUGHT_SIGNATURE);
  assert(!/predicate in the UPDATE/.test(updc) && /since 060 the one check/.test(updc) && /unmoved by a refresh or a no-op/.test(updc), "update_thought's comment no longer places the guard in an UPDATE and states the deltas");
  assert(/yields on thoughts for the one row ob1\.projecting_thought names/.test(await fnComment("update_updated_at()")), "001's stamp function has a comment, its first, stating the yield");
  assert(/CHECK/.test(await fnComment("thoughts_write_audit()")) && /OB002/.test(await fnComment("thoughts_write_audit()")), "the trigger's comment names the check and its SQLSTATE");

  // A capture: the event first, the row its AFTER image, the vector in the
  // snapshot; the drop-the-projector control.
  const a = await cap("060: a captured note", 1);
  let ev = await eventsOf(a.id);
  let row = await rowOf(a.id);
  assert(ev.length === 1 && ev[0].action === "capture" && ev[0].diff.content === "060: a captured note" && ev[0].diff.metadata?.actor_kind === "operator" && ev[0].actor_kind === "operator",
    `one capture event carrying the content and the stamped metadata, attributed through the key (${JSON.stringify(ev[0]?.diff)})`);
  assert(row.content === "060: a captured note" && row.fp === (await fpOf("060: a captured note")) && row.vec === unit(1) && row.label === MODEL && JSON.stringify(row.metadata) === JSON.stringify(ev[0].diff.metadata) && row.updated_at === row.created_at && row.created_at === ev[0].created_at,
    `the row is the event's AFTER image — content, key, metadata — with the caller's vector and label, stamped at the event's time (${JSON.stringify(row)})`);
  const fpA = row.fp!;
  let snap = await snapshotOf(fpA);
  assert(snap !== undefined && snap.vec === unit(1) && snap.dims === EMBEDDING_DIM && (await snapshots()) === 1, `the snapshot holds the vector under (key, model) with its width (${JSON.stringify(snap)})`);
  {
    let before = 0, mid = 0, after = 0;
    try {
      await db.transaction(async (tx) => {
        const id = "57575757-0001-4000-8000-000000000001";
        before = (await tx.query<{ c: number }>(`SELECT count(*)::int AS c FROM thoughts WHERE id = $1::uuid`, [id])).rows[0].c;
        const diff = (await tx.query<{ d: unknown }>(`SELECT ob1_thought_diff('capture', NULL, 'control text', NULL, '{"source":"mcp"}'::jsonb, false, false, NULL, NULL, NULL, NULL, NULL, content_fingerprint_of('control text')) AS d`)).rows[0].d;
        const evId = (await tx.query<{ e: string }>(`SELECT ob1_append_thought_event($1::uuid, 'capture', 'mcp', $2::jsonb, NULL) AS e`, [id, JSON.stringify(diff)])).rows[0].e;
        mid = (await tx.query<{ c: number }>(`SELECT count(*)::int AS c FROM thoughts WHERE id = $1::uuid`, [id])).rows[0].c;
        await tx.query(`SELECT ob1_project_thought_event($1::uuid)`, [evId]);
        after = (await tx.query<{ c: number }>(`SELECT count(*)::int AS c FROM thoughts WHERE id = $1::uuid`, [id])).rows[0].c;
        throw new Error("rollback");
      });
    } catch { /* rolled back on purpose */ }
    assert(before === 0 && mid === 0 && after === 1, `the drop-the-projector control: an appended event alone makes no row, the projector makes it (${before}/${mid}/${after})`);
  }
  // The 2-argument form (the 4-argument one is driven below, after the snapshot's counts).
  const b2 = (await one<{ r: { id: string } }>(`SELECT upsert_thought('060: a 2-argument capture', $1::jsonb) AS r`, [JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR })])).r;
  ev = await eventsOf(b2.id); row = await rowOf(b2.id);
  assert(ev.length === 1 && ev[0].diff.content === "060: a 2-argument capture" && row.vec === null && row.label === null && (await snapshots()) === 1, "the 2-argument form appends a capture event and projects a row without a vector; nothing enters the snapshot");
  const b4 = await cap("060: a capture the delete probe below takes", 2);

  // The deltas: an identical re-capture writes nothing; a re-capture with a
  // metadata change is an update event; a vector onto a row that has one is a
  // refresh; a vector onto a row without one is a presence flip.
  let n = await audits();
  let again = await cap("060: a captured note", 1);
  assert(again.existed === true && again.id === a.id && (await audits()) === n && (await rowOf(a.id)).updated_at === (await eventsOf(a.id))[0].created_at,
    `an identical re-capture writes no event and moves no updated_at (delta 1: 046's ON CONFLICT DO UPDATE bumped it) (${await audits()} vs ${n})`);
  again = await cap("060: a captured note", 1, { metadata: { source: "mcp", tag: "x" } });
  ev = await eventsOf(a.id); row = await rowOf(a.id);
  assert(again.existed === true && ev.length === 2 && ev[1].action === "update" && JSON.stringify(Object.keys(ev[1].diff)) === JSON.stringify(["metadata"]) && row.metadata?.tag === "x" && row.metadata?.actor_kind === "operator" && row.updated_at === ev[1].created_at,
    `a re-capture whose merge changes the metadata is an update event carrying that and nothing else, the mark kept, the stamp the event's (${JSON.stringify(ev[1]?.diff)})`);
  n = await audits();
  const stampBefore = row.updated_at, snapBefore = await snapshotOf(fpA);
  again = await cap("060: a captured note", 5);
  row = await rowOf(a.id); snap = await snapshotOf(fpA);
  assert(again.existed === true && (await audits()) === n && row.vec === unit(5) && row.updated_at === stampBefore && snap.vec === unit(5) && snap.taken_at >= snapBefore.taken_at && (await snapshots()) === 2,
    "a vector onto a row that has one is a refresh: the vector and the snapshot move, no event, no updated_at (delta 3)");
  // The 4-argument form, driven with windows (read from its source until SMD-5549: PGlite crashed on the chunk
  // INSERT). It delegates to the 3-argument body — one capture event, the row projected, its vector a third in the
  // snapshot — and writes its windows after. An edit with windows is one update event and replaces them.
  const windowsOf = async (id: string) => (await q<{ c: string }>(`SELECT content AS c FROM thought_chunks WHERE thought_id = $1::uuid ORDER BY chunk_index`, [id])).map((r) => r.c).join(",");
  const b4w = (await one<{ r: { id: string; chunks: number } }>(`SELECT upsert_thought('060: a windowed capture', $1::jsonb, $2::vector, $3::jsonb) AS r`,
    [JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: MODEL }), unit(3), JSON.stringify([{ content: "w0", embedding: unit(3) }, { content: "w1", embedding: unit(4) }])])).r;
  ev = await eventsOf(b4w.id); row = await rowOf(b4w.id);
  assert(b4w.chunks === 2 && ev.length === 1 && ev[0].action === "capture" && ev[0].diff.content === "060: a windowed capture" && row.vec === unit(3) && row.label === MODEL && (await snapshots()) === 3 && (await windowsOf(b4w.id)) === "w0,w1",
    `the 4-argument form appends one capture event, projects the row with its vector and label, and writes its windows after (${b4w.chunks} chunks, ${ev.length} event, ${await windowsOf(b4w.id)})`);
  const e4w = await edit(b4w.id, "060: a windowed capture, edited", null, 5, { chunks: [{ content: "e0", embedding: unit(5) }] });
  ev = await eventsOf(b4w.id);
  assert(e4w.ok === true && ev.length === 2 && ev[1].action === "update" && ev[1].diff.content !== undefined && (await windowsOf(b4w.id)) === "e0",
    `…and an edit with windows is one update event that replaces them (${JSON.stringify(e4w)}, ${ev.map((x) => x.action).join(",")}, ${await windowsOf(b4w.id)})`);
  await del(b4w.id);
  n = await audits();
  again = await cap("060: a 2-argument capture", 6);
  ev = await eventsOf(b2.id); row = await rowOf(b2.id);
  assert(again.existed === true && ev.length === 2 && ev[1].diff.embedding_present === true && JSON.stringify(Object.keys(ev[1].diff)) === JSON.stringify(["embedding_present"]) && row.vec === unit(6) && row.label === MODEL && (await snapshotOf(row.fp!)) !== undefined,
    `a vector onto a row without one is a presence flip — an event carrying that and nothing else (046 records the presence after, not a pair) — and enters the snapshot (${JSON.stringify(ev[1]?.diff)})`);
  // 046's late gate through the append: an unchanged re-capture whose event
  // carries only a trust the key supports records nothing, and the body,
  // handed no event id, projects nothing rather than raising.
  n = await audits();
  again = await cap("060: a captured note", 5, { event: { trust: "agent" } });
  assert(again.existed === true && (await audits()) === n, "an unchanged re-capture declaring only a lowered trust is dropped by 046's late gate and projects nothing");

  // update_thought: the event first, the row its afters; chunks and the
  // snapshot follow; every refusal leaves no event; the deltas.
  let r = await edit(a.id, "060: the note, rewritten", null, 7);
  ev = await eventsOf(a.id); row = await rowOf(a.id);
  const fpA2 = await fpOf("060: the note, rewritten");
  assert(r.ok === true && ev.length === 3 && ev[2].action === "update" && (ev[2].diff.content as { after: string }).after === "060: the note, rewritten" && ev[2].diff.content_fingerprint?.before === fpA && ev[2].diff.content_fingerprint?.after === fpA2 && !("embedding_present" in ev[2].diff),
    `a content edit is an update event carrying the text and the key's move (${JSON.stringify(ev[2]?.diff)})`);
  assert(row.content === "060: the note, rewritten" && row.fp === fpA2 && row.vec === unit(7) && row.label === MODEL && row.updated_at === ev[2].created_at && new Date(r.updated_at!).getTime() === new Date(row.updated_at!).getTime(),
    `…the row its afters with the caller's vector, stamped at the event's time, the stamp returned (${JSON.stringify(row)} vs ${r.updated_at})`);
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_chunks WHERE thought_id = $1::uuid`, [a.id])).c === 0 && (await snapshotOf(fpA2))?.vec === unit(7) && (await snapshotOf(fpA))?.vec === unit(5),
    "…the windows replaced (none arrived: none stand), the new text's vector in the snapshot beside the old text's");
  r = await edit(a.id, null, { note: 1 });
  ev = await eventsOf(a.id);
  assert(r.ok === true && ev.length === 4 && JSON.stringify(Object.keys(ev[3].diff)) === JSON.stringify(["metadata"]) && (await rowOf(a.id)).metadata?.note === 1, "a metadata patch is an update event carrying the metadata alone");
  r = await edit(a.id, null, null, null, { provenance: { supersedes: b2.id } });
  ev = await eventsOf(a.id);
  const sup = ev[4]?.diff.supersedes as { before: string | null; after: string | null } | undefined;
  assert(r.ok === true && ev.length === 5 && sup?.before === null && sup?.after === b2.id && (await rowOf(a.id)).supersedes === b2.id, `a provenance edit is an update event carrying the pointer's move (${JSON.stringify(sup)})`);
  n = await audits(); row = await rowOf(a.id);
  r = await edit(a.id, null, {});
  assert(r.ok === true && (await audits()) === n && (await rowOf(a.id)).updated_at === row.updated_at && r.updated_at !== undefined, "an edit whose patch changes nothing writes nothing — no event, no bump (delta 2: 046 bumped and recorded no row)");
  r = await edit(a.id, "060: the note, rewritten", null, 8);
  assert(r.ok === true && (await audits()) === n && (await rowOf(a.id)).updated_at === row.updated_at && (await rowOf(a.id)).vec === unit(8) && (await snapshotOf(fpA2))?.vec === unit(8),
    "the same text with a new vector — the re-embed's shape — is a refresh: the vector and the snapshot move, no event, no bump (delta 3)");
  // The stale-read guard: the one check, against the locked row.
  const stamp = (await rowOf(a.id)).updated_at!;
  r = await edit(a.id, null, { note: 2 }, null, { since: "2000-01-01T00:00:00Z" });
  assert(r.ok === false && r.error === "STALE_READ" && r.current_updated_at !== undefined && (await audits()) === n, "a stale if_unchanged_since is refused before any append, naming the current stamp");
  r = await edit(a.id, null, { note: 2 }, null, { since: stamp });
  assert(r.ok === true && (await audits()) === n + 1, "…and one equal to the row's stamp passes — the guard is the pre-check, the row it read the row it wrote");
  n = await audits();
  // 018 under the new body: DUPLICATE_CONTENT, duplicate_of, fingerprint_held_by.
  const c = await cap("060: another thought", 9);
  r = await edit(c.id, "060: the note, rewritten", null);
  assert(r.ok === false && r.error === "DUPLICATE_CONTENT" && (await audits()) === n + 1, "editing a thought into another's text is DUPLICATE_CONTENT, and only the capture before it wrote an event");
  n = await audits();
  const TWIN = "57575757-0002-4000-8000-000000000002";
  await db.exec(`INSERT INTO thoughts (id, content, metadata) VALUES ('${TWIN}', '060: another thought', '{"source":"load"}'::jsonb)`);
  await db.exec(`UPDATE thoughts SET content_fingerprint = NULL WHERE id = '${TWIN}'`);
  n = await audits();
  r = await edit(TWIN, "060: another thought", null);
  assert(r.ok === true && r.duplicate_of === c.id && (await rowOf(TWIN)).fp === null && (await audits()) === n, "an unchanged edit onto a text another row holds reports duplicate_of, leaves the key NULL and writes no event");
  await db.exec(`UPDATE thoughts SET content = '060: another thought, moved by hand' WHERE id = '${c.id}'`);
  n = await audits();
  r = await edit(TWIN, "060: another thought", null);
  assert(r.ok === true && r.fingerprint_held_by === c.id && (await audits()) === n, "…and when the holder's key is stale, fingerprint_held_by, with no event");
  n = await audits();
  const GHOST = "00000000-0000-4000-8000-000000000000";
  r = await edit(GHOST, null, { x: 1 });
  const cyc = await edit(c.id, null, null, null, { provenance: { supersedes: c.id } });
  const ghost = await edit(c.id, null, null, null, { provenance: { supersedes: GHOST } });
  assert(r.error === "NOT_FOUND" && cyc.error === "WOULD_CYCLE" && ghost.error === "SUPERSEDES_NOT_FOUND" && (await audits()) === n, "NOT_FOUND, WOULD_CYCLE and SUPERSEDES_NOT_FOUND are refused before any append");

  // delete_thought: the tombstone first, the row projected away; the cascade
  // under the projection; a refused delete leaves no event.
  const succ = await cap("060: a successor", 10, { supersedes: c.id });
  n = await audits();
  const succBefore = await rowOf(succ.id);
  let d = await del(c.id);
  ev = await eventsOf(c.id);
  const sev = await eventsOf(succ.id);
  const succAfter = await rowOf(succ.id);
  assert(d.ok === true && ev[ev.length - 1].action === "delete" && ev[ev.length - 1].diff.previous_content === "060: another thought, moved by hand" && (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thoughts WHERE id = $1::uuid`, [c.id])).c === 0,
    `the tombstone carries the previous content and the row is gone (${JSON.stringify(ev[ev.length - 1]?.diff)})`);
  const nulled = sev[1]?.diff.supersedes as { before: string | null; after: string | null } | undefined;
  assert(sev.length === 2 && sev[1].action === "update" && nulled?.before === c.id && nulled?.after === null && succAfter.supersedes === null && succAfter.updated_at! > succBefore.updated_at! && (await audits()) === n + 2,
    `the successor's pointer nulled by 025's cascade under the tombstone's projection is appended as its own update event live, and 001 bumps the cascaded row (${JSON.stringify(sev[1]?.diff)})`);
  const cited = await cap("060: a cited source", 11);
  const citer = await cap("060: the thought that cites it", 12);
  await db.query(`SELECT record_citation($1::uuid, $2::uuid, 'rests on it', 'stated')`, [citer.id, cited.id]);
  n = await audits();
  d = await del(cited.id);
  assert(d.ok === false && d.error === "CITED" && d.cited_by === 1 && (await audits()) === n && (await rowOf(cited.id)) !== undefined, "a cited delete is refused as a value, the row stands, and the tombstone rolled back with it — zero events");
  d = await del(cited.id, true);
  assert(d.ok === true && d.detached === 1 && (await audits()) === n + 1 && (await eventsOf(cited.id)).at(-1)?.action === "delete", "…and detaching, the tombstone lands and the citing row's bump under the projection is accepted as nothing");
  assert((await del(GHOST)).error === "NOT_FOUND" && (await audits()) === n + 1, "NOT_FOUND writes no event");

  // The check: a forged row under a projection is refused by name.
  const capEv = (await eventsOf(succ.id))[0].id, updEv = (await eventsOf(succ.id))[1].id;
  let msg = await refusedTx([`SELECT set_config('ob1.projecting', '${updEv}', true)`, `UPDATE thoughts SET metadata = metadata || '{"forged": true}' WHERE id = '${succ.id}'`]);
  assert(/moved a column its event does not name/.test(msg), `a move of a column the event does not name, on the event's own row, is OB002 (${msg.slice(0, 80)})`);
  // The successor's capture is not its latest event (the nulled pointer's
  // is), so the latest-event rule answers first there; a fresh thought with
  // its capture alone reaches the action rule.
  msg = await refusedTx([`SELECT set_config('ob1.projecting', '${capEv}', true)`, `UPDATE thoughts SET metadata = metadata || '{"forged": true}' WHERE id = '${succ.id}'`]);
  assert(/not the thought's latest/.test(msg), `an UPDATE under a capture event that is not the thought's latest is OB002 by the latest-event rule (${msg.slice(0, 80)})`);
  const lone = await cap("060: a thought with its capture alone", 40);
  msg = await refusedTx([`SELECT set_config('ob1.projecting', '${(await eventsOf(lone.id))[0].id}', true)`, `UPDATE thoughts SET metadata = metadata || '{"forged": true}' WHERE id = '${lone.id}'`]);
  assert(/the projected row's action is not the event's/.test(msg), `an UPDATE under a capture event that is the latest is OB002 by the action rule (${msg.slice(0, 80)})`);
  msg = await refusedTx([`SELECT set_config('ob1.projecting', '${updEv}', true)`, `UPDATE thoughts SET content = content || '!' WHERE id = '${a.id}'`]);
  assert(/a row other than the event's moved under its projection/.test(msg), `another row's content moving under the event is OB002 (${msg.slice(0, 80)})`);
  msg = await refusedTx([`SELECT set_config('ob1.projecting', 'vector', true)`, `UPDATE thoughts SET content = content || '!' WHERE id = '${a.id}'`]);
  assert(/a vector refresh changed more than the vector/.test(msg), `under the vector arm anything but the vector is OB002 (${msg.slice(0, 80)})`);
  msg = await refusedTx([`SELECT set_config('ob1.projecting', '${GHOST}', true)`, `UPDATE thoughts SET metadata = metadata WHERE id = '${a.id}'`]);
  assert(/names an event that is not in the log/.test(msg), `a setting naming no event is OB002 (${msg.slice(0, 80)})`);
  msg = await refusedTx([`SELECT set_config('ob1.projecting', 'yes', true)`, `UPDATE thoughts SET metadata = metadata WHERE id = '${a.id}'`]);
  assert(/is neither 'vector' nor an event id/.test(msg) && !/invalid input syntax/.test(msg), `a setting that is no uuid is OB002 by name, not the cast's own error (${msg.slice(0, 80)})`);
  // The vector arm holds the presence: a NULL onto a vector, or a vector onto
  // a row without one, is an event and is refused as a refresh.
  msg = await refused(`SELECT ob1_refresh_thought_vector($1::uuid, NULL, NULL)`, [a.id]);
  assert(/moved its presence/.test(msg) && (await rowOf(a.id)).vec !== null, `a refresh handing a NULL vector to a row that has one is OB002 — the vector would have vanished with no event (${msg.slice(0, 80)})`);
  const bare2 = (await one<{ r: { id: string } }>(`SELECT upsert_thought('060: a vectorless row for the refresh probe', $1::jsonb) AS r`, [JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR })])).r;
  msg = await refused(`SELECT ob1_refresh_thought_vector($1::uuid, $2::vector, $3::text)`, [bare2.id, unit(30), MODEL]);
  assert(/moved its presence/.test(msg) && (await rowOf(bare2.id)).vec === null, `…and a vector onto a row without one is refused as a refresh — that is a presence flip, an event through the functions (${msg.slice(0, 80)})`);
  // The capture check derives the key: a row claiming another key under a
  // capture's projection is refused.
  {
    let forged = "";
    try {
      await db.transaction(async (tx) => {
        const id = "57575757-0006-4000-8000-000000000006";
        const diff = (await tx.query<{ d: unknown }>(`SELECT ob1_thought_diff('capture', NULL, 'forged key text', NULL, '{"source":"mcp"}'::jsonb, false, false, NULL, NULL, NULL, NULL, NULL, content_fingerprint_of('forged key text')) AS d`)).rows[0].d;
        const evId = (await tx.query<{ e: string }>(`SELECT ob1_append_thought_event($1::uuid, 'capture', 'mcp', $2::jsonb, NULL) AS e`, [id, JSON.stringify(diff)])).rows[0].e;
        await tx.exec(`SELECT set_config('ob1.projecting', '${evId}', true), set_config('ob1.projecting_thought', '${id}', true), set_config('ob1.actor_amend', 'backfill', true)`);
        await tx.query(`INSERT INTO thoughts (id, content, content_fingerprint, metadata) VALUES ($1::uuid, 'forged key text', 'not-the-key', '{"source":"mcp"}'::jsonb)`, [id]);
      });
    } catch (e) { forged = (e as Error).message; }
    assert(/diverges from its capture event/.test(forged), `a row inserted under a capture event with a key that is not the content's is OB002 — the check derives the key as the projector does (${forged.slice(0, 80)})`);
  }
  // A zero-row update is refused, not reported applied; a tombstone for a row
  // already gone is nothing to refuse; a row projected away must be the one
  // the tombstone describes.
  {
    const gone = await cap("060: edited, then gone around the log", 31);
    await edit(gone.id, null, { k: 1 });
    const updEvGone = (await eventsOf(gone.id))[1].id;
    await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER USER`);
    await db.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [gone.id]);
    await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER USER`);
    msg = await refused(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [updEvGone]);
    assert(/names a thought with no row/.test(msg), `an update event projected onto no row is refused by name, OB003, not reported applied (${msg.slice(0, 80)})`);
    const tomb = (await one<{ e: string }>(`SELECT ob1_append_thought_event($1::uuid, 'delete', 'mcp', '{"previous_content": "060: edited, then gone around the log", "previous_metadata": {}, "previous_derived_from": null, "previous_supersedes": null}'::jsonb, NULL) AS e`, [gone.id])).e;
    msg = await refused(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [tomb]);
    assert(msg === "", `…while a tombstone for a row already gone deletes nothing and is not refused (${msg.slice(0, 80)})`);
    const stands = await cap("060: standing, with a lying tombstone", 32);
    const lie = (await one<{ e: string }>(`SELECT ob1_append_thought_event($1::uuid, 'delete', 'mcp', '{"previous_content": "not what the row holds", "previous_metadata": {}, "previous_derived_from": null, "previous_supersedes": null}'::jsonb, NULL) AS e`, [stands.id])).e;
    msg = await refused(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [lie]);
    assert(/diverges from its tombstone/.test(msg) && (await rowOf(stands.id)) !== undefined, `a row projected away that is not what its tombstone describes is OB002, and the row stands (${msg.slice(0, 80)})`);
    await del(stands.id);
    // Live, an event that is not the thought's latest is refused: a caller
    // holding the capture grants cannot roll a row back to an earlier event.
    const rb = await cap("060: a row a re-projection would roll back", 33);
    await edit(rb.id, null, { step: 1 });
    await edit(rb.id, null, { step: 2 });
    const older = (await eventsOf(rb.id))[1].id;
    msg = await refused(`SELECT ob1_project_thought_event($1::uuid)`, [older]);
    assert(/not the thought's latest/.test(msg) && (await rowOf(rb.id)).metadata?.step === 2 && (await eventsOf(rb.id)).length === 3, `a live re-projection of an earlier event is OB002 and the row stays at its latest (${msg.slice(0, 80)})`);
    msg = await refused(`SELECT ob1_project_thought_event($1::uuid)`, [(await eventsOf(rb.id))[0].id]);
    assert(/a live projection of a capture whose row stands/.test(msg) && !/duplicate key/.test(msg), `…and of the capture itself, by name rather than the primary key's own error (${msg.slice(0, 80)})`);
    // The same rollback by hand — ob1.projecting set to the older event and
    // the row written to its afters — meets the rule in the trigger, where
    // pass 1 had it in the projector alone (run-it, second review pass).
    msg = await refusedTx([`SELECT set_config('ob1.projecting', '${older}', true)`, `UPDATE thoughts SET metadata = metadata || '{"step": 1}' WHERE id = '${rb.id}'`]);
    assert(/not the thought's latest/.test(msg) && (await rowOf(rb.id)).metadata?.step === 2, `…and a raw write under a hand-set setting naming the older event is refused the same way (${msg.slice(0, 80)})`);
    msg = await refusedTx([`SELECT set_config('ob1.projecting', '${older}', true), set_config('ob1.projecting_replay', 'on', true)`, `UPDATE thoughts SET metadata = metadata || '{"step": 1}' WHERE id = '${rb.id}'`]);
    assert(msg === "" && (await rowOf(rb.id)).metadata?.step === 1, "…while the owner, claiming a replay by the setting, may — the fold's terms");
    await db.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [(await eventsOf(rb.id))[2].id]);
    msg = await refused(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [older]);
    assert(msg === "" && (await rowOf(rb.id)).metadata?.step === 1, "…and so may the owner through the projector's p_replay (and the check holds the row to that event)");
    await db.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [(await eventsOf(rb.id))[2].id]);
    // A trigger on the LOG that writes the row during a function-borne write
    // appends a later event inside the window: refused by name, captures
    // untouched (the trigger's UPDATE meets no row yet).
    await db.exec(`CREATE OR REPLACE FUNCTION ob1_test_logwatch() RETURNS trigger LANGUAGE plpgsql AS $t$ BEGIN IF NEW.action = 'update' THEN UPDATE thoughts SET metadata = metadata || '{"watched": true}' WHERE id = NEW.thought_id; END IF; RETURN NULL; END $t$`);
    await db.exec(`CREATE TRIGGER zz_logwatch AFTER INSERT ON thought_audit FOR EACH ROW EXECUTE FUNCTION ob1_test_logwatch()`);
    msg = await refused(`SELECT update_thought($1::uuid, NULL, '{"step": 3}'::jsonb, NULL, NULL, NULL, $2::jsonb, NULL, NULL, NULL)`, [rb.id, JSON.stringify(ACTOR)]);
    const watchedCap = await cap("060: captured under a log-watching trigger", 36);
    assert(/a trigger on the log wrote the row during this write/.test(msg) && (await rowOf(rb.id)).metadata?.step === 2 && !("watched" in ((await rowOf(rb.id)).metadata ?? {})) && (await eventsOf(watchedCap.id)).length === 1,
      `a trigger on thought_audit that writes the row during an edit is refused by name and the edit rolls back whole; a capture beside it is untouched (${msg.slice(0, 100)})`);
    await db.exec(`DROP TRIGGER zz_logwatch ON thought_audit; DROP FUNCTION ob1_test_logwatch()`);
    // 008's tombstone shape — content and metadata, no provenance keys — over
    // a row that carries provenance: an absent key asserts nothing.
    const prov = await cap("060: provenance under an old tombstone", 37, { supersedes: watchedCap.id });
    const oldTomb = (await one<{ e: string }>(`SELECT ob1_append_thought_event($1::uuid, 'delete', 'mcp', $2::jsonb, NULL) AS e`, [prov.id, JSON.stringify({ previous_content: "060: provenance under an old tombstone", previous_metadata: (await rowOf(prov.id)).metadata })])).e;
    msg = await refused(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [oldTomb]);
    assert(msg === "" && (await rowOf(prov.id)) === undefined, `a tombstone in 008's shape projects a row that carries 025's provenance away — a key the tombstone does not carry is not asserted (${msg.slice(0, 80)})`);
    // The payload's metadata must be an object (or the JSON null 046 kept).
    msg = await refused(`SELECT upsert_thought('060: an array for metadata', $1::jsonb, $2::vector)`, [JSON.stringify({ metadata: ["not", "an", "object"], actor: ACTOR, embedding_model: MODEL }), unit(38)]);
    const msg3 = await refused(`SELECT upsert_thought('060: a string for metadata', $1::jsonb)`, [JSON.stringify({ metadata: "nope", actor: ACTOR })]);
    assert(/p_payload\.metadata must be a JSON object, got array/.test(msg) && /p_payload\.metadata must be a JSON object, got string/.test(msg3), `both capture forms refuse a payload whose metadata is no object, as 005 refuses the payload (${msg.slice(0, 60)} | ${msg3.slice(0, 60)})`);
    const jn = (await one<{ r: { id: string } }>(`SELECT upsert_thought('060: a JSON null for metadata', $1::jsonb) AS r`, [JSON.stringify({ metadata: null, actor: ACTOR })])).r;
    assert((await one<{ t: string }>(`SELECT jsonb_typeof(metadata) AS t FROM thoughts WHERE id = $1::uuid`, [jn.id])).t === "null", "…while a JSON null stays a JSON null on the row, as 046 kept it");
    // The patch must be an object: `{} || 'null'` is an array.
    msg = await refused(`SELECT update_thought($1::uuid, NULL, 'null'::jsonb, NULL, NULL, NULL, $2::jsonb, NULL, NULL, NULL)`, [rb.id, JSON.stringify(ACTOR)]);
    assert(/p_metadata_patch must be a JSON object, got null/.test(msg) && (await one<{ t: string }>(`SELECT jsonb_typeof(metadata) AS t FROM thoughts WHERE id = $1::uuid`, [rb.id])).t === "object", `a JSON-null patch is refused as 005 refuses a non-object payload, and the row's metadata stays an object (${msg.slice(0, 80)})`);
    // 001's stamp still serves ob1_agents: an update there is bumped (the
    // yield is table-guarded, and `new.id` is read on thoughts alone).
    await db.exec(`INSERT INTO ob1_agents (label, kind) VALUES ('yield-probe', 'agent')`);
    // Backdated around the stamp (two statements in one millisecond read equal).
    await db.exec(`ALTER TABLE ob1_agents DISABLE TRIGGER ob1_agents_updated_at; UPDATE ob1_agents SET updated_at = now() - interval '1 hour' WHERE label = 'yield-probe'; ALTER TABLE ob1_agents ENABLE TRIGGER ob1_agents_updated_at`);
    const [ag0] = await q<{ u: string; id: string }>(`SELECT updated_at::text AS u, canonical_agent_id::text AS id FROM ob1_agents WHERE label = 'yield-probe'`);
    // Under a setting naming the agent row's own id: the yield is for thoughts
    // alone, so the stamp still moves, strictly (a `>=` would pass a yield
    // that fired — cold read, second review pass).
    await db.transaction(async (tx) => {
      await tx.query(`SELECT set_config('ob1.projecting_thought', $1, true)`, [ag0.id]);
      await tx.exec(`UPDATE ob1_agents SET kind = 'operator' WHERE label = 'yield-probe'`);
    });
    const [ag1] = await q<{ u: string }>(`SELECT updated_at::text AS u FROM ob1_agents WHERE label = 'yield-probe'`);
    assert(ag1.u > ag0.u, `an ob1_agents update is stamped strictly later by the shared function, even under a setting naming its own id — the yield reads new.id on thoughts alone (${ag0.u} -> ${ag1.u})`);
    await db.exec(`DELETE FROM ob1_agents WHERE label = 'yield-probe'`);
    // The raw-writer window: both capture forms catch the unique violation
    // 046's ON CONFLICT absorbed, and merge — pinned on the arm, since the
    // window cannot be widened in-suite (run-it drove it with a slowed copy).
    assert(/EXCEPTION WHEN unique_violation THEN/.test(two) && /EXCEPTION WHEN unique_violation THEN/.test(three) && /v_ev := NULL;/.test(two) && /v_ev := NULL;/.test(three),
      "both capture forms catch unique_violation on the fresh-capture arm and fall to the re-capture branch with the rolled-back event forgotten");
    // The arm's other half, driven: a 23505 that is NOT the fingerprint's — no
    // row holds the text after it — is re-raised as itself, so a genuine
    // unique failure keeps its own message rather than returning a null id
    // (cold read, second review pass). A BEFORE INSERT trigger stands in for
    // the index; the merge half needs a second connection's committed row
    // inside a microsecond window, which run-it drove with a slowed copy.
    await db.exec(`CREATE OR REPLACE FUNCTION ob1_test_23505() RETURNS trigger LANGUAGE plpgsql AS $t$ BEGIN IF NEW.content = '060: a 23505 with no twin' THEN RAISE unique_violation USING MESSAGE = 'planted 23505'; END IF; RETURN NEW; END $t$`);
    await db.exec(`CREATE TRIGGER zz_23505 BEFORE INSERT ON thoughts FOR EACH ROW EXECUTE FUNCTION ob1_test_23505()`);
    n = await audits();
    msg = await refused(`SELECT upsert_thought('060: a 23505 with no twin', $1::jsonb, $2::vector)`, [JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: MODEL }), unit(34)]);
    const msg2 = await refused(`SELECT upsert_thought('060: a 23505 with no twin', $1::jsonb)`, [JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR })]);
    assert(/planted 23505/.test(msg) && /planted 23505/.test(msg2) && (await audits()) === n && (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thoughts WHERE content = '060: a 23505 with no twin'`)).c === 0,
      `a unique violation that no landed row explains is re-raised as itself by both forms, the event rolled back with it (${msg.slice(0, 60)} | ${msg2.slice(0, 60)})`);
    await db.exec(`DROP TRIGGER zz_23505 ON thoughts; DROP FUNCTION ob1_test_23505()`);
    // 018's rule on a replay: a raw twin (the same text, a NULL key, as a raw
    // load leaves it) replays as the twin it was — a NULL key, no error from
    // the index — and the check accepts the NULL key under its capture.
    const holder = await cap("060: a text with a raw twin", 35);
    const TWIN2 = "57575757-0007-4000-8000-000000000007";
    await db.exec(`INSERT INTO thoughts (id, content, metadata) VALUES ('${TWIN2}', '060: a text with a raw twin', '{"source":"load"}'::jsonb)`);
    await db.exec(`UPDATE thoughts SET content_fingerprint = NULL WHERE id = '${TWIN2}'`);
    const twinCap = (await eventsOf(TWIN2))[0].id;
    await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER USER`);
    await db.query(`DELETE FROM thoughts WHERE id = $1::uuid`, [TWIN2]);
    await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER USER`);
    msg = await refused(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [twinCap]);
    assert(msg === "" && (await rowOf(TWIN2)).fp === null && (await rowOf(TWIN2)).content === "060: a text with a raw twin" && (await rowOf(holder.id)).fp !== null,
      `a replayed capture whose text another row holds lands with a NULL key — 018's rule, the decision's fill — instead of a bare unique violation (${msg.slice(0, 80)})`);
    // The boundary half of the order: rows before ob1_config.audit_seq_exact_since
    // sort by the clock, rows since by seq — planted either side with the two
    // orders disagreeing, read through the one copy of the rule.
    const ORD = "57575757-0008-4000-8000-000000000008";
    await db.exec(`INSERT INTO thought_audit (thought_id, action, diff, created_at, seq) OVERRIDING SYSTEM VALUE VALUES
      ('${ORD}', 'update', '{"metadata": {"before": {}, "after": {"o": "pre-b"}}}'::jsonb, (SELECT value::timestamptz - interval '2 days' FROM ob1_config WHERE key = 'audit_seq_exact_since'), 900000002),
      ('${ORD}', 'update', '{"metadata": {"before": {}, "after": {"o": "pre-a"}}}'::jsonb, (SELECT value::timestamptz - interval '1 day' FROM ob1_config WHERE key = 'audit_seq_exact_since'), 900000001),
      ('${ORD}', 'update', '{"metadata": {"before": {}, "after": {"o": "post-b"}}}'::jsonb, now(), 900000005),
      ('${ORD}', 'update', '{"metadata": {"before": {}, "after": {"o": "post-a"}}}'::jsonb, now() + interval '1 second', 900000004)`);
    const ordered = (await q<{ o: string }>(`SELECT diff->'metadata'->'after'->>'o' AS o FROM ob1_thought_events_in_order($1::uuid[])`, [[ORD]])).map((r) => r.o).join(",");
    assert(ordered === "pre-b,pre-a,post-a,post-b", `rows before the boundary order by the clock (seq 2 then 1), rows since by seq alone (4 then 5, though 5 is stamped earlier) — the one copy of the rule (${ordered})`);
    assert((await q<{ o: string }>(`SELECT diff->'metadata'->'after'->>'o' AS o FROM ob1_thought_events_in_order(NULL)`)).length === (await audits()), "…and without a list it is the whole log");
  }
  msg = await refusedTx([`SELECT set_config('ob1.projecting', '${updEv}', true)`, `UPDATE thoughts SET embedding = NULL WHERE id = '${succ.id}'`]);
  assert(/moved the vector's presence in a way its event does not name/.test(msg), `a vector dropped under an event naming no flip is OB002 live (${msg.slice(0, 80)})`);
  msg = await refusedTx([`SELECT set_config('ob1.projecting', '${updEv}', true)`, `UPDATE thoughts SET supersedes = NULL WHERE id = '${succ.id}'`]);
  assert(msg === "", "…while a re-projection of the event's own afters — the pointer already null — passes: an empty diff is a subset");

  // The settings after a function-borne write, inside the caller's transaction:
  // the three cleared, the two restored to what the caller had.
  for (const [what, call] of [["a capture", `SELECT upsert_thought('060: inside a transaction', '${JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: MODEL })}'::jsonb, '${unit(13)}'::vector)`],
                              ["an edit", `SELECT update_thought('${a.id}'::uuid, NULL, '{"note": 3}'::jsonb, NULL, NULL, NULL, '${JSON.stringify(ACTOR)}'::jsonb, NULL, NULL, NULL)`],
                              ["a delete", `SELECT delete_thought('${b4.id}'::uuid, '${JSON.stringify(ACTOR)}'::jsonb, false)`]] as const) {
    let s: Awaited<ReturnType<typeof settings>> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SELECT set_config('ob1.actor_amend', 'probe', true), set_config('ob1.cited_delete', 'detach', true)`);
        await tx.exec(call);
        s = await settings(tx);
        throw new Error("rollback");
      });
    } catch { /* rolled back on purpose */ }
    assert(s !== undefined && s.p === "" && s.t === "" && s.r === "" && s.ev === "" && s.am === "probe" && s.cd === "detach", `after ${what} the three announcing settings and ob1.event are empty, and ob1.actor_amend / ob1.cited_delete are the caller's again (${JSON.stringify(s)})`);
  }

  // Raw writes are audited as before, never refused: 046's path, and
  // db/ingest-records.ts's statement.
  n = await audits();
  const RAW = "57575757-0003-4000-8000-000000000003";
  await db.exec(`INSERT INTO thoughts (id, content, metadata, created_at) VALUES ('${RAW}', '060: a raw record', '{"source":"load"}'::jsonb, '2024-03-04T05:06:07Z')`);
  await db.exec(`UPDATE thoughts SET content = '060: a raw record, edited' WHERE id = '${RAW}'`);
  ev = await eventsOf(RAW);
  assert(ev.length === 2 && ev[0].action === "capture" && ev[0].diff.content === "060: a raw record" && "created_at" in ev[0].diff && ev[1].action === "update" && (await audits()) === n + 2, "a raw insert and a raw update are appended by the trigger, the backdated created_at and the content carried (055's path)");
  const ing = await one<{ inserted: boolean }>(`INSERT INTO thoughts (id, content, metadata, content_fingerprint, created_at) VALUES ($1::uuid, 'ingest shape', '{"source":"load"}'::jsonb, content_fingerprint_of('ingest shape'), now()) ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content RETURNING (xmax = 0) AS inserted`, [RAW]);
  assert(ing.inserted === false && (await eventsOf(RAW)).length === 3, "ingest-records' INSERT … ON CONFLICT (id) DO UPDATE … RETURNING xmax = 0 lands and is audited once");
  await db.exec(`DELETE FROM thoughts WHERE id = '${RAW}'`);
  assert((await eventsOf(RAW)).at(-1)?.action === "delete", "…and a raw delete is a tombstone");

  // A community row trigger under a projection: a sidecar writer is untouched;
  // a bump of another row is nothing; a write to the event's own row, or to
  // another row's content, is refused.
  await db.exec(`CREATE TABLE ob1_test_sidecar (thought_id uuid, n int)`);
  const other = await cap("060: a bystander", 14);
  const plant = async (body: string) => {
    await db.exec(`CREATE OR REPLACE FUNCTION ob1_test_community() RETURNS trigger LANGUAGE plpgsql AS $t$ BEGIN ${body} RETURN NULL; END $t$`);
    await db.exec(`CREATE TRIGGER zz_community AFTER INSERT ON thoughts FOR EACH ROW EXECUTE FUNCTION ob1_test_community()`);
  };
  const unplant = async () => { await db.exec(`DROP TRIGGER IF EXISTS zz_community ON thoughts`); };
  await plant(`INSERT INTO ob1_test_sidecar VALUES (NEW.id, 1);`);
  let side = await cap("060: sidecar probe", 15);
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM ob1_test_sidecar WHERE thought_id = $1::uuid`, [side.id])).c === 1 && (await eventsOf(side.id)).length === 1, "a community trigger writing a sidecar table is untouched by the check");
  await unplant();
  await plant(`UPDATE thoughts SET metadata = metadata WHERE id = '${other.id}';`);
  n = await audits();
  const bumpBefore = (await rowOf(other.id)).updated_at;
  side = await cap("060: bump probe", 16);
  assert((await eventsOf(side.id)).length === 1 && (await audits()) === n + 1 && (await rowOf(other.id)).updated_at! > bumpBefore!, "one that bumps another row (an empty diff) is accepted as nothing — 001 stamps it, no event");
  await unplant();
  await plant(`UPDATE thoughts SET metadata = metadata || '{"community": true}' WHERE id = NEW.id;`);
  msg = await refused(`SELECT upsert_thought('060: own-row probe', $1::jsonb, $2::vector)`, [JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR }), unit(17)]);
  assert(/OB002|not the event's|diverges/.test(msg) && (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thoughts WHERE content = '060: own-row probe'`)).c === 0, `one that writes the event's own row is refused and the capture rolls back (${msg.slice(0, 80)})`);
  await unplant();
  await plant(`UPDATE thoughts SET content = content || ' (edited by a trigger)' WHERE id = '${other.id}';`);
  msg = await refused(`SELECT upsert_thought('060: other-row probe', $1::jsonb, $2::vector)`, [JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR }), unit(18)]);
  assert(/a row other than the event's moved under its projection/.test(msg) && (await rowOf(other.id)).content === "060: a bystander", `one that edits another row's content is refused (${msg.slice(0, 80)})`);
  await unplant();
  await db.exec(`DROP FUNCTION ob1_test_community(); DROP TABLE ob1_test_sidecar`);

  // The replay: the rows wiped around the triggers, every event of these
  // thoughts projected in the log's order with p_replay, the rows
  // equal on every column — the vector from the snapshot — nothing appended,
  // no taken_at moved; a content-less capture refused.
  const p = await cap("060: replay P", 20);
  await edit(p.id, "060: replay P, edited", null, 21);
  await edit(p.id, null, { k: "v" });
  const s2 = await cap("060: replay S", 22);
  await edit(s2.id, null, { only: "metadata" });
  const rr = await cap("060: replay R", 23, { supersedes: p.id });
  await del(p.id);
  const ids = [p.id, s2.id, rr.id];
  const image = async () => JSON.stringify(await q(`SELECT id, content, content_fingerprint, metadata, embedding::text AS vec, embedding_model, derived_from, supersedes, created_at::text AS c, updated_at::text AS u FROM thoughts WHERE id = ANY($1::uuid[]) ORDER BY id`, [ids]));
  const before = await image();
  // The log's order (055's rule, one copy in 060): seq since the boundary,
  // (created_at, seq) before it — never the clock alone, which inverts a
  // row's history when an older transaction wins the row lock later
  // (test-live [28] makes one).
  const evs = await q<{ id: string }>(`SELECT id FROM ob1_thought_events_in_order($1::uuid[])`, [ids]);
  n = await audits();
  const takenBefore = JSON.stringify(await q(`SELECT content_fingerprint, taken_at::text AS t FROM ob1_embedding_snapshot ORDER BY 1`));
  await db.exec(`ALTER TABLE thoughts DISABLE TRIGGER USER`);
  await db.query(`DELETE FROM thoughts WHERE id = ANY($1::uuid[])`, [ids]);
  await db.exec(`ALTER TABLE thoughts ENABLE TRIGGER USER`);
  assert((await audits()) === n && (await image()) === "[]", `the rows are gone around the triggers, the log untouched (${evs.length} events to replay)`);
  for (const e of evs) await db.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [e.id]);
  assert((await image()) === before, `the replay rebuilds every column of every row — the vector from the snapshot, the stamps from the events, the pointer the tombstone nulled (${before === (await image()) ? "equal" : `before ${before}\nafter ${await image()}`})`);
  assert((await audits()) === n && JSON.stringify(await q(`SELECT content_fingerprint, taken_at::text AS t FROM ob1_embedding_snapshot ORDER BY 1`)) === takenBefore, "a replay appends nothing — the cascaded pointer's event is skipped — and moves no taken_at");
  const bare = (await one<{ e: string }>(`SELECT ob1_append_thought_event('57575757-0004-4000-8000-000000000004'::uuid, 'capture', 'mcp', '{"metadata": {"source": "mcp"}}'::jsonb, NULL) AS e`)).e;
  msg = await refused(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [bare]);
  assert(/carries no content \(008's shape\)/.test(msg) && (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thoughts WHERE id = '57575757-0004-4000-8000-000000000004'`)).c === 0, `a capture event without content is refused by name, OB003 (${msg.slice(0, 80)})`);

  // The seed: rows planted with key, model and vector before a re-apply are
  // in the snapshot after it; the trigger's own row wins (ON CONFLICT DO NOTHING).
  const SEED = "57575757-0005-4000-8000-000000000005";
  await db.exec(`INSERT INTO thoughts (id, content, metadata, embedding, embedding_model, content_fingerprint) VALUES ('${SEED}', '060: seeded by hand', '{"source":"load"}'::jsonb, '${unit(24)}'::vector, 'other-model', content_fingerprint_of('060: seeded by hand'))`);
  await db.exec(`DELETE FROM ob1_embedding_snapshot WHERE embedding_model = 'other-model'`);
  const snapN = await snapshots();
  await reapply("060");
  const seeded = await snapshotOf(await fpOf("060: seeded by hand"), "other-model");
  assert(seeded !== undefined && seeded.vec === unit(24) && (await snapshots()) === snapN + 1, "a re-apply seeds the row the trigger had not (a row planted around the triggers) and nothing else");
  await reapply("060");
  assert((await snapshots()) === snapN + 1 && (await snapshotOf(fpA2))?.vec === unit(8), "…and a second re-apply is a no-op: the live rows keep the trigger's vectors");
  // 060 re-applied by hand recreates its 10-argument update_thought beside
  // 061's eleven; the shipped file restored drops it again (SMD-1731). It
  // also put back 060's ob1_thought_events_in_order, which 095 redefines:
  // restored too, so every later section reads the shipped order (SMD-2540).
  await restoreShipped("update_thought", "ob1_thought_events_in_order");
  assert((await functionsNamed("update_thought")) === 1, "…and 061 restored after it leaves one update_thought again");

  // The grants: a role holding the capture group — and what 016's extraction
  // trigger reads and writes on every capture beside it (the server's
  // ob1_config read, the worker's claim row), which preflight's write
  // privileges check requires conditionally — captures with a vector through
  // the trigger's snapshot write and the check's read of the event; short of
  // either of 060's two, the write fails inside the trigger.
  await db.exec(`CREATE ROLE ob1_test_capture NOLOGIN`);
  // Granted as --grant grants, only what is there: the worker group names the migrator's ledger, which this schema, applied without the migrator, has not (SMD-2289).
  const captureGroups = ["capture", "server", "worker"];
  const capturePresent = new Set((await db.query<{ name: string; present: boolean }>(grantPresenceSql(grantedObjects(captureGroups)))).rows.filter((r) => r.present).map((r) => r.name));
  for (const s of grantStatements("ob1_test_capture", { groups: captureGroups, present: capturePresent })) await db.exec(s);
  const asCapture = async (): Promise<string> => {
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ob1_test_capture`);
        await tx.query(`SELECT upsert_thought('060: as the capture role', $1::jsonb, $2::vector)`, [JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: MODEL }), unit(25)]);
        await tx.query(`SELECT update_thought((SELECT id FROM thoughts WHERE content = '060: as the capture role'), '060: as the capture role, edited', NULL, $1::vector, NULL, NULL, $2::jsonb, $3::text, NULL, NULL)`, [unit(26), JSON.stringify(ACTOR), MODEL]);
        await tx.query(`SELECT delete_thought((SELECT id FROM thoughts WHERE content = '060: as the capture role, edited'), $1::jsonb, false)`, [JSON.stringify(ACTOR)]);
        throw new Error("rollback");
      });
      return "";
    } catch (e) { return (e as Error).message === "rollback" ? "" : (e as Error).message; }
  };
  assert((await asCapture()) === "", `the capture group as db/grants.mjs states it (with the extraction trigger's reads beside) captures, edits and deletes through the projector (${await asCapture()})`);
  await db.exec(`REVOKE INSERT, UPDATE ON ob1_embedding_snapshot FROM ob1_test_capture`);
  msg = await asCapture();
  assert(/permission denied for table ob1_embedding_snapshot/.test(msg), `without the snapshot writes the capture fails inside the trigger (${msg.slice(0, 80)})`);
  await db.exec(`GRANT INSERT, UPDATE ON ob1_embedding_snapshot TO ob1_test_capture`);
  await db.exec(`REVOKE SELECT ON thought_audit FROM ob1_test_capture`);
  msg = await asCapture();
  assert(/permission denied for table thought_audit/.test(msg), `without SELECT on thought_audit the check cannot read the event and the write fails (${msg.slice(0, 80)})`);
  await db.exec(`GRANT SELECT ON thought_audit TO ob1_test_capture`);
  // A replay is the owner's: the same role may not pass p_replay, nor claim
  // it by the setting — under which its raw write reads as live and meets
  // the latest-event rule (run-it, second review pass).
  {
    const rp = await cap("060: a row the capture role would replay", 39);
    await edit(rp.id, null, { step: 1 });
    const olderEv = (await eventsOf(rp.id))[0].id;
    let asReplay = "", byClaim = "";
    try { await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ob1_test_capture`); await tx.query(`SELECT ob1_project_thought_event($1::uuid, NULL, NULL, true)`, [olderEv]); }); } catch (e) { asReplay = (e as Error).message; }
    try { await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ob1_test_capture`); await tx.exec(`SELECT set_config('ob1.projecting', '${olderEv}', true), set_config('ob1.projecting_replay', 'on', true)`); await tx.query(`UPDATE thoughts SET metadata = metadata - 'step' WHERE id = $1::uuid`, [rp.id]); }); } catch (e) { byClaim = (e as Error).message; }
    assert(/a replay is the owner's/.test(asReplay) && /not the thought's latest/.test(byClaim) && (await rowOf(rp.id)).metadata?.step === 1,
      `a role that is not the owner may neither pass p_replay nor claim a replay by the setting — the row stays at its latest (${asReplay.slice(0, 60)} | ${byClaim.slice(0, 60)})`);
  }
  await db.exec(`DROP OWNED BY ob1_test_capture; DROP ROLE ob1_test_capture`);
  await db.exec(`DELETE FROM thoughts`);
}

console.log("\n[57] Migration 061: lineage for every derived artifact — one derivations table every producer writes in its artifact's transaction: the vector's row by a trigger on the row store, the tags' from the capture's envelope, the extraction's with the fingerprint it checked, the proposal's with both; a replaced set's row goes with the set, a deleted thought's or proposal's rows with it; an artifact standing without a row is backfilled and marked legacy (SMD-1731)");
{
  const MODEL = EMBEDDING_MODEL;
  const ACTOR = { name: "op-key", via: "test-door" };
  type Lin = { id: string; kind: string; artifact: string; inputs: string[]; fps: string[]; by: string; recipe: Record<string, unknown>; at: string; agent: string | null };
  const rowsOf = async (artifact: string) => q<Lin>(`SELECT id::text AS id, artifact_kind AS kind, artifact_id::text AS artifact, input_ids::text[] AS inputs, input_fingerprints AS fps, produced_by AS by, recipe, produced_at::text AS at, canonical_agent_id::text AS agent FROM derivations WHERE artifact_id = $1::uuid ORDER BY artifact_kind, produced_by`, [artifact]);
  const rowOf = async (artifact: string, kind: string) => (await rowsOf(artifact)).find((r) => r.kind === kind);
  const kinds = async (artifact: string) => (await rowsOf(artifact)).map((r) => r.kind).join();
  const lineageCount = async () => (await one<{ c: number }>(`SELECT count(*)::int AS c FROM derivations`)).c;
  const fp = async (content: string) => (await one<{ f: string }>(`SELECT content_fingerprint_of($1) AS f`, [content])).f;
  // jsonb stores an object's keys in its own order (by length, then bytes), so a
  // recipe read back is compared key by key, not by its text.
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  const sameJson = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
  const cap = async (content: string, at: number | null, extra: Record<string, unknown> = {}) =>
    (await one<{ r: { id: string; fingerprint: string; existed: boolean } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`,
      [content, JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: at === null ? undefined : MODEL, ...extra }), at === null ? null : unit(at)])).r;
  const META = { deterministic: false, model: "stub-meta", prompt_version: 1, prompt_hash: "sha256:0061" };
  type EditR = { ok: boolean; error?: string };
  // The 11-argument call: the write event NULL (this suite declares none), the lineage envelope last.
  const edit = async (id: string, content: string | null, patch: Record<string, unknown> | null, at: number | null = null, lineage: Record<string, unknown> | null = null) =>
    (await one<{ r: EditR }>(`SELECT update_thought($1::uuid, $2::text, $3::jsonb, $4::vector, NULL::jsonb, NULL::timestamptz, $5::jsonb, CASE WHEN $4::vector IS NULL THEN NULL ELSE $6::text END, NULL::jsonb, NULL::jsonb, $7::jsonb) AS r`,
      [id, content, patch === null ? null : JSON.stringify(patch), at === null ? null : unit(at), JSON.stringify(ACTOR), MODEL, lineage === null ? null : JSON.stringify(lineage)])).r;
  const rte = async (id: string, key: string, ents: unknown[], fingerprint: string | null, recipe: Record<string, unknown> | null) =>
    (await one<{ r: { ok: boolean; error?: string; mentions?: number } }>(`SELECT record_thought_entities($1::uuid, $2::text, $3::jsonb, '[]'::jsonb, $4::text, NULL::uuid, $5::jsonb) AS r`,
      [id, key, JSON.stringify(ents), fingerprint, recipe === null ? null : JSON.stringify(recipe)])).r;

  await restoreShipped("upsert_thought", "update_thought", "record_thought_entities", "record_supersession_proposal");
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_agents`);
  await db.exec(`DELETE FROM derivations`);
  await db.exec(`SELECT set_agent_kind('op-key', 'operator')`);

  // The shape: the table, its constraints and indexes, the functions, the
  // sentinels where the readers look, the triggers, the comments.
  const cols = (await q<{ c: string; t: string }>(`SELECT column_name AS c, udt_name AS t FROM information_schema.columns WHERE table_name = 'derivations' ORDER BY ordinal_position`)).map((c) => `${c.c}:${c.t}`).join(",");
  assert(cols === "id:uuid,artifact_kind:text,artifact_id:uuid,input_ids:_uuid,input_fingerprints:_text,produced_by:text,recipe:jsonb,produced_at:timestamptz,canonical_agent_id:uuid,stale_since:timestamptz,stale_reason:text", `the table's nine columns, and 063's two for the rebuild's mark (${cols})`);
  const cons = (await q<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'derivations'::regclass ORDER BY contype, conname`)).map((x) => x.d);
  assert(cons.some((d) => /UNIQUE \(artifact_kind, artifact_id, produced_by\)/.test(d)) && cons.some((d) => /array_position\(input_fingerprints, NULL/.test(d)) && cons.some((d) => /deterministic/.test(d) && /COALESCE/.test(d)) && !cons.some((d) => /FOREIGN KEY/.test(d)),
    `keyed by (kind, artifact, pass); parallel arrays with no NULL fingerprint; a boolean deterministic required through COALESCE (a missing key is NULL, and a NULL CHECK passes); no foreign key (${cons.join(" | ")})`);
  const idx = (await q<{ d: string }>(`SELECT indexdef AS d FROM pg_indexes WHERE tablename = 'derivations' ORDER BY indexname`)).map((x) => x.d);
  assert(idx.length === 3 && idx.some((d) => /USING gin \(input_ids\)/.test(d)) && idx.some((d) => /UNIQUE INDEX .* \(artifact_kind, artifact_id, produced_by\)/.test(d)) && !idx.some((d) => /\(artifact_kind, artifact_id\)$/.test(d)),
    `three indexes — the primary key, the UNIQUE (kind, artifact, pass) which serves the artifact's own rows, and the GIN on input_ids for the forward walk; no separate btree on the prefix (${idx.join(" | ")})`);
  for (const fn of ["ob1_record_derivation", "ob1_actor_agent_id", "ob1_record_vector_lineage", "ob1_drop_thought_derivations", "ob1_drop_proposal_derivation", "record_thought_entities", "record_supersession_proposal", "update_thought"])
    assert((await functionsNamed(fn)) === 1, `one ${fn} — the older arity dropped where it moved`);
  assert((await functionsNamed("upsert_thought")) === 3, "three upsert_thought overloads still");
  // 061 redefines none of delete_thought, the audit trigger, the projector
  // and the refresh.
  const RECORDS = /ob1:derivation-recorded-with-its-artifact/;
  const RTE7 = "record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)", RSP11 = "record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text, jsonb)";
  const two = await src("upsert_thought(text, jsonb)"), three = await src("upsert_thought(text, jsonb, vector)"), four = await src("upsert_thought(text, jsonb, vector, jsonb)");
  const upd = await src(UPDATE_THOUGHT_SIGNATURE), rteSrc = await src(RTE7), rspSrc = await src(RSP11), vt = await src("ob1_record_vector_lineage()");
  assert([three, four, upd, rteSrc, rspSrc, vt].every((b) => RECORDS.test(b)) && !RECORDS.test(two), "the sentinel stands in the five redefined bodies and the vector trigger's, and not in the 2-argument form 061 leaves");
  assert(/ob1:capture-appends-then-projects/.test(three) && /ob1:capture-appends-then-projects/.test(upd) && !/ob1:capture-appends-then-projects/.test(four) && /ob1:vector-replaces-chunks/.test(three) && /ob1:name-gate/.test(rteSrc) && /ob1:structured-wins/.test(rteSrc) && /ob1:unchanged-edit-not-duplicate/.test(upd),
    "060's, 022's, 018's, 056's and 053's sentinels are carried in the bodies 061 redefines");
  // The windows' row, driven (read from the bodies until SMD-5549: PGlite crashed on the chunk INSERT; test-live [30]
  // still drives it through Bun.sql with lineage.ts's recipe). The 4-argument form delegates and records the set it
  // writes, from the envelope's recipe or the label alone marked undeclared; an edit with windows records its set under
  // 'edit' at the new text; an edit of the text without windows, and a re-capture at another label, drop the row with
  // the windows.
  {
    const W = (n: number) => JSON.stringify(Array.from({ length: n }, (_, k) => ({ content: `w${k}`, embedding: unit(k) })));
    const capW = async (content: string, at: number, n: number, chunks: Record<string, unknown> | null) =>
      (await one<{ r: { id: string; fingerprint: string; chunks: number } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector, $4::jsonb) AS r`,
        [content, JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: MODEL, ...(chunks ? { lineage: { chunks } } : {}) }), unit(at), W(n)])).r;
    const editW = async (id: string, content: string, at: number, n: number) =>
      (await one<{ r: EditR }>(`SELECT update_thought($1::uuid, $2::text, NULL::jsonb, $3::vector, $4::jsonb, NULL::timestamptz, $5::jsonb, $6::text) AS r`,
        [id, content, unit(at), n > 0 ? W(n) : null, JSON.stringify(ACTOR), MODEL])).r;
    // What a drop leaves: the windows' row, by whom, and the windows.
    const left = async (id: string) =>
      `${(await rowOf(id, "chunks"))?.by ?? "no row"}, ${(await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_chunks WHERE thought_id = $1::uuid`, [id])).c} windows`;
    const RECIPE = { deterministic: true, params: { tokens: 300, overlap: 37 } };
    const d = await capW("061: a windowed capture, its recipe declared", 1, 2, RECIPE);
    const dRow = await rowOf(d.id, "chunks");
    assert(d.chunks === 2 && dRow?.by === "capture" && JSON.stringify(dRow.inputs) === JSON.stringify([d.id]) && JSON.stringify(dRow.fps) === JSON.stringify([d.fingerprint]) && sameJson(dRow.recipe, { ...RECIPE, count: 2 }),
      `the 4-argument form records the window set it writes, under 'capture', from the envelope's recipe with the count (${JSON.stringify(dRow)})`);
    const u = await capW("061: a windowed capture, no recipe declared", 2, 1, null);
    const uRow = await rowOf(u.id, "chunks");
    assert(u.chunks === 1 && uRow?.by === "capture" && sameJson(uRow.recipe, { deterministic: true, declared: false, model: MODEL, count: 1 }),
      `…and with none declared, the label alone, marked undeclared (${JSON.stringify(uRow?.recipe)})`);
    const e = await editW(d.id, "061: a windowed capture, its recipe declared, edited", 3, 3);
    const eRow = await rowOf(d.id, "chunks");
    assert(e.ok === true && eRow?.by === "edit" && JSON.stringify(eRow.fps) === JSON.stringify([await fp("061: a windowed capture, its recipe declared, edited")]) && sameJson(eRow.recipe, { deterministic: true, declared: false, model: MODEL, count: 3 }),
      `an edit with windows records its set under 'edit' at the new text (${JSON.stringify(eRow)})`);
    const bare = await editW(d.id, "061: a windowed capture, edited again, no windows", 4, 0);
    const dLeft = await left(d.id);
    assert(bare.ok === true && dLeft === "no row, 0 windows", `…an edit of the text without windows drops the windows and their row (${dLeft})`);
    await cap("061: a windowed capture, no recipe declared", 5, { embedding_model: "061-another-model" });
    const uLeft = await left(u.id);
    assert(uLeft === "no row, 0 windows", `…and so does a re-capture under another label, through the 3-argument form (022) (${uLeft})`);
    // The 4-argument form with an empty set, at the row's own label: the 3-argument body keeps the windows (022), and
    // the 4-argument form's own DELETEs take them and their row; a set with windows would replace the row whatever.
    const same = await capW("061: a windowed capture, no recipe declared", 6, 1, null);
    const before = await left(same.id);
    const emptied = await capW("061: a windowed capture, no recipe declared", 6, 0, null);
    const sameLeft = await left(same.id);
    assert(before === "capture, 1 windows" && emptied.chunks === 0 && sameLeft === "no row, 0 windows",
      `…and a 4-argument re-capture with no windows at the same label drops the windows and their row (${before}; ${emptied.chunks} chunks written; then ${sameLeft})`);
    await db.query(`DELETE FROM thoughts WHERE id = ANY($1::uuid[])`, [[d.id, u.id]]);
  }
  const trigs = (await q<{ n: string; d: string }>(`SELECT tgname AS n, pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND NOT tgisinternal AND tgname IN ('thoughts_record_vector_lineage', 'thoughts_drop_derivations') ORDER BY tgname`));
  assert(trigs.length === 2 && /AFTER DELETE ON public\.thoughts FOR EACH ROW EXECUTE FUNCTION ob1_drop_thought_derivations\(\)/.test(trigs[0].d) && /AFTER INSERT OR UPDATE ON public\.thoughts FOR EACH ROW EXECUTE FUNCTION ob1_record_vector_lineage\(\)/.test(trigs[1].d),
    `the two triggers on thoughts: the drop after a delete, the vector's after every insert and update, bound to no column (${trigs.map((t) => t.d).join(" | ")})`);
  const ptrig = await one<{ d: string }>(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgrelid = 'supersession_proposals'::regclass AND tgname = 'supersession_proposals_drop_derivation'`);
  assert(/AFTER DELETE ON public\.supersession_proposals FOR EACH ROW EXECUTE FUNCTION ob1_drop_proposal_derivation\(\)/.test(ptrig?.d ?? ""), "the proposals' drop trigger, after a delete");
  const tblc = (await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["derivations"])).c ?? "";
  assert(/SMD-1731/.test(tblc) && /No foreign key/.test(tblc) && /stale/.test(tblc) && /deterministic/.test(tblc), "the table's comment names the ticket, the no-FK rule, what stale means and the flag the rebuild reads");
  for (const sig of ["upsert_thought(text, jsonb, vector)", "upsert_thought(text, jsonb, vector, jsonb)", UPDATE_THOUGHT_SIGNATURE, RTE7, RSP11])
    assert(/061/.test((await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [sig])).c ?? ""), `${sig}'s comment names 061 (a DROP+CREATE loses the comment; each is re-issued)`);

  // A capture with a vector and the extractor's recipe: the vector's row (the
  // trigger's) and the tags' row (the envelope's), both at the capture's key.
  const a = await cap("061: a captured note", 1, { lineage: { metadata: META } });
  assert((await kinds(a.id)) === "metadata,vector", `two rows for the capture: the tags' and the vector's (${await kinds(a.id)})`);
  const vecRow = (await rowOf(a.id, "vector"))!, metaRow = (await rowOf(a.id, "metadata"))!;
  assert(vecRow.by === "thoughts_record_vector_lineage" && vecRow.recipe.deterministic === true && vecRow.recipe.model === MODEL && vecRow.recipe.dims === EMBEDDING_DIM && vecRow.inputs.join() === a.id && vecRow.fps.join() === a.fingerprint && vecRow.agent === null,
    `the vector's row: the trigger's, deterministic, model and width, the thought at its fingerprint (${JSON.stringify(vecRow.recipe)})`);
  assert(metaRow.by === "metadata" && sameJson(metaRow.recipe, META) && metaRow.fps.join() === a.fingerprint, `the tags' row: the envelope's recipe as sent, at the capture's fingerprint (${JSON.stringify(metaRow.recipe)})`);
  // An identical re-capture writes nothing and moves nothing; one whose merge
  // moves the metadata re-records the tags at the same key — one row, upserted.
  let again = await cap("061: a captured note", 1, { lineage: { metadata: META } });
  assert(again.existed === true && (await kinds(a.id)) === "metadata,vector" && (await rowOf(a.id, "metadata"))!.at === metaRow.at && (await rowOf(a.id, "vector"))!.at === vecRow.at, "an identical re-capture writes no row and moves no produced_at");
  again = await cap("061: a captured note", 1, { metadata: { source: "mcp", type: "idea" }, lineage: { metadata: { ...META, prompt_version: 2 } } });
  assert((await kinds(a.id)) === "metadata,vector" && (await rowOf(a.id, "metadata"))!.recipe.prompt_version === 2 && (await rowOf(a.id, "metadata"))!.at >= metaRow.at, "a re-capture whose merge moves the metadata re-records the tags under the new recipe — one row, upserted, produced_at moved");
  // No envelope: no tags' row — a caller's own tags are not a derivation; the vector's row still.
  // The text moved under the extractor's recipe and the tags came out the same
  // — the board sync sends no patch then — so the row moves to the text the
  // tags were computed from, a false stale otherwise (cold read, third review
  // pass); the same edit without the recipe leaves it.
  const moved = await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, '061: a captured note, rewritten', NULL, $4::vector, NULL, NULL, $2::jsonb, $5::text, NULL, NULL, $3::jsonb) AS r`, [a.id, JSON.stringify(ACTOR), JSON.stringify({ metadata: META }), unit(1), MODEL]);
  const movedFp = (await one<{ f: string }>(`SELECT content_fingerprint AS f FROM thoughts WHERE id = $1::uuid`, [a.id])).f;
  assert(moved.r.ok === true && (await rowOf(a.id, "metadata"))!.fps.join() === movedFp && movedFp !== a.fingerprint, "an edit that moves the text under the extractor's recipe re-records the tags' row at the new text, though the tags did not change");
  const movedAt = (await rowOf(a.id, "metadata"))!.at;
  await one(`SELECT update_thought($1::uuid, '061: a captured note, rewritten again', NULL, $3::vector, NULL, NULL, $2::jsonb, $4::text, NULL, NULL, NULL) AS r`, [a.id, JSON.stringify(ACTOR), unit(1), MODEL]);
  assert((await rowOf(a.id, "metadata"))!.fps.join() === movedFp && (await rowOf(a.id, "metadata"))!.at === movedAt, "…and the same edit without a recipe leaves the row where it was — the census counts it stale, which it is");
  await one(`SELECT update_thought($1::uuid, '061: a captured note', NULL, $4::vector, NULL, NULL, $2::jsonb, $5::text, NULL, NULL, $3::jsonb) AS r`, [a.id, JSON.stringify(ACTOR), JSON.stringify({ metadata: META }), unit(1), MODEL]);
  const b = await cap("061: a caller's own tags", 2, { metadata: { source: "mcp", type: "task" } });
  assert((await kinds(b.id)) === "vector", `a capture without a lineage envelope records the vector's row only (${await kinds(b.id)})`);
  // A vector-only re-capture (a refresh) moves the vector's row and not the tags'.
  const metaAt = (await rowOf(a.id, "metadata"))!.at, vecAt0 = (await rowOf(a.id, "vector"))!.at;
  again = await cap("061: a captured note", 3);
  assert(again.existed === true && (await rowOf(a.id, "metadata"))!.at === metaAt && (await rowOf(a.id, "vector"))!.at >= vecAt0 && (await rowOf(a.id, "vector"))!.at !== vecAt0, "a refresh moves the vector's row — the vector moved — and not the tags'");
  // A metadata-only edit moves neither (every UPDATE reaches the trigger; the
  // no-move guard); an edit with content and no vector clears the vector (021)
  // and drops its row; an edit with a vector, a patch and the extractor's
  // recipe records the tags anew at the new text.
  const vecAt = (await rowOf(a.id, "vector"))!.at;
  let e = await edit(a.id, null, { note: "x" });
  assert(e.ok === true && (await rowOf(a.id, "vector"))!.at === vecAt && (await rowOf(a.id, "metadata"))!.at === metaAt, "a metadata-only edit moves no vector row and no tags' row (the patch is the caller's)");
  e = await edit(a.id, "061: a captured note, edited without a vector", null);
  assert(e.ok === true && (await kinds(a.id)) === "metadata", `an edit with content and no vector clears the vector (021) and drops its row; the tags' row stands, stale (${await kinds(a.id)})`);
  const staleMeta = (await rowOf(a.id, "metadata"))!;
  assert(staleMeta.fps.join() === a.fingerprint && staleMeta.fps.join() !== (await fp("061: a captured note, edited without a vector")), "…stale: its fingerprint is the text it was computed from, not the row's — the read preflight counts, not a trigger");
  e = await edit(a.id, "061: a captured note, edited again", { type: "reference" }, 4, { metadata: { ...META, model: "stub-meta-2" } });
  const fpA2 = await fp("061: a captured note, edited again");
  const rowsA = await rowsOf(a.id);
  assert(e.ok === true && rowsA.map((r) => r.kind).join() === "metadata,vector" && rowsA.every((r) => r.fps.join() === fpA2) && rowsA.find((r) => r.kind === "metadata")!.recipe.model === "stub-meta-2",
    `an edit with a vector, a patch and the extractor's recipe: the vector's row and the tags' row, both at the new text (${JSON.stringify(rowsA.map((r) => [r.kind, r.fps[0] === fpA2]))})`);
  e = await edit(a.id, null, { type: "task" }, null, { metadata: META });
  assert(e.ok === true && (await rowOf(a.id, "metadata"))!.recipe.model === "stub-meta" && (await rowOf(a.id, "metadata"))!.fps.join() === fpA2, "a metadata-only edit carrying the extractor's recipe re-records the tags at the row's current text — the event's metadata diff is the gate, not the content");
  // 148 (SMD-2298): a patch that moves nothing records nothing under the recipe the row already names, on its text;
  // under another recipe the row is settled to it (a re-tag that came out the same), with no event.
  const settledAt = (await rowOf(a.id, "metadata"))!.at;
  e = await edit(a.id, null, { type: "task" }, null, { metadata: META });
  assert(e.ok === true && (await rowOf(a.id, "metadata"))!.at === settledAt, "…and a patch that moves nothing under the recipe the row names records nothing (148: no churn)");
  e = await edit(a.id, null, { type: "task" }, null, { metadata: { ...META, model: "stub-meta-3" } });
  assert(e.ok === true && (await rowOf(a.id, "metadata"))!.recipe.model === "stub-meta-3" && (await rowOf(a.id, "metadata"))!.fps.join() === fpA2,
    "…and under another recipe it settles the row to that recipe at the row's text (148: a re-tag that came out the same)");
  // Every older arity resolves through the defaults: the ten-argument call
  // (every caller from before 061), the nine-argument one (before 046).
  const ten = await one<{ r: EditR }>(`SELECT update_thought($1::uuid, NULL, '{"n": 1}'::jsonb, NULL, NULL, NULL, $2::jsonb, NULL, NULL, NULL) AS r`, [a.id, JSON.stringify(ACTOR)]);
  const nine = await one<{ r: EditR }>(`SELECT update_thought($1::uuid, NULL, '{"n": 2}'::jsonb, NULL, NULL, NULL, $2::jsonb, NULL, NULL) AS r`, [a.id, JSON.stringify(ACTOR)]);
  assert(ten.r.ok === true && nine.r.ok === true, "ten- and nine-argument positional calls resolve through the defaulted eleventh (and tenth)");
  // Refusals, each before any write: the envelopes' shapes, the writer's rules.
  assert(/p_lineage must be a JSON object, got string/.test(await refused(`SELECT update_thought($1::uuid, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '"x"'::jsonb)`, [a.id])), "update_thought refuses a scalar lineage envelope (005's guard, for this parameter)");
  assert(/p_payload\.lineage must be a JSON object, got array/.test(await refused(`SELECT upsert_thought('061: a bad envelope', $1::jsonb, NULL::vector)`, [JSON.stringify({ metadata: { source: "mcp" }, lineage: [1] })])), "upsert_thought refuses a non-object lineage envelope");
  assert((await q(`SELECT 1 FROM thoughts WHERE content = '061: a bad envelope'`)).length === 0, "…before any row is written");
  assert(/p_payload\.lineage\.metadata must be a JSON object carrying a boolean "deterministic", got \{"model": "x"\}/.test(await refused(`SELECT upsert_thought('061: a bad recipe', $1::jsonb, NULL::vector)`, [JSON.stringify({ metadata: { source: "mcp" }, lineage: { metadata: { model: "x" } } })]))
      && /p_payload\.lineage\.chunks must be a JSON object carrying a boolean "deterministic", got 99/.test(await refused(`SELECT upsert_thought('061: a bad recipe', $1::jsonb, NULL::vector)`, [JSON.stringify({ metadata: { source: "mcp" }, lineage: { chunks: 99 } })]))
      && /p_lineage\.metadata must be a JSON object carrying a boolean "deterministic"/.test(await refused(`SELECT update_thought($1::uuid, NULL, '{"n": 3}'::jsonb, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '{"metadata": 7}'::jsonb)`, [a.id])),
    "a recipe that is not an object with a boolean deterministic — a scalar, or an object without the key — is refused by the key's name in the write function, not three frames down (run-it, first review pass)");
  const badRecipe = await refused(`SELECT ob1_record_derivation('vector', gen_random_uuid(), ARRAY[gen_random_uuid()], ARRAY['x'], 'p', '{"model": "m"}'::jsonb)`);
  const badLength = await refused(`SELECT ob1_record_derivation('vector', gen_random_uuid(), ARRAY[gen_random_uuid()], ARRAY['x', 'y'], 'p', '{"deterministic": true}'::jsonb)`);
  const badNull = await refused(`SELECT ob1_record_derivation('vector', gen_random_uuid(), ARRAY[gen_random_uuid()], ARRAY[NULL::text], 'p', '{"deterministic": true}'::jsonb)`);
  const badKind = await refused(`SELECT ob1_record_derivation('facet', gen_random_uuid(), ARRAY[gen_random_uuid()], ARRAY['x'], 'p', '{"deterministic": true}'::jsonb)`);
  const badPass = await refused(`SELECT ob1_record_derivation('vector', gen_random_uuid(), ARRAY[gen_random_uuid()], ARRAY['x'], '', '{"deterministic": true}'::jsonb)`);
  assert(/boolean "deterministic"/.test(badRecipe) && /one non-NULL fingerprint per input \(1 inputs, 2 fingerprints\)/.test(badLength) && /one non-NULL fingerprint per input/.test(badNull) && /artifact_kind must be chunks, entities, proposal, vector, metadata, section, relation, subject or part, got 'facet'/.test(badKind) && /produced_by must name the pass/.test(badPass),
    `the writer refuses a recipe without a boolean deterministic, unequal arrays, a NULL fingerprint, an unknown kind and an empty pass (${[badRecipe, badLength, badNull, badKind, badPass].map((m) => m.slice(0, 60)).join(" | ")})`);
  const direct = await refused(`INSERT INTO derivations (artifact_kind, artifact_id, input_ids, input_fingerprints, produced_by, recipe) VALUES ('vector', gen_random_uuid(), ARRAY[gen_random_uuid()], ARRAY['x'], 'p', '{"model": "m"}'::jsonb)`);
  assert(/violates check constraint/.test(direct), "…and the table's CHECK refuses the same recipe written around the writer — a missing key answers NULL, and COALESCE makes it false");

  // The extraction: the fingerprint it checked, stored; the pass's own
  // replacement rule; an empty pass; a stale one; the six-argument call.
  const t = await cap("061: Alice works on Open Brain", 5);
  const E_RECIPE = { deterministic: false, model: "stub-extract", prompt_version: 2, prompt_hash: "sha256:e", windows: 1 };
  let er = await rte(t.id, "extract:stub@p2", [{ name: "Alice", type: "person", confidence: 0.9 }], t.fingerprint, E_RECIPE);
  let en = await rowOf(t.id, "entities");
  assert(er.ok === true && en !== undefined && en.by === "extract:stub@p2" && en.fps.join() === t.fingerprint && sameJson(en.recipe, E_RECIPE), `the extraction's row: the pass, the recipe as sent, the fingerprint it CHECKED stored — the graph's half a key made whole (${JSON.stringify(en)})`);
  er = await rte(t.id, "source:test", [{ name: "Open Brain", type: "project", confidence: 1 }], null, null);
  let ens = (await rowsOf(t.id)).filter((r) => r.kind === "entities");
  assert(er.ok === true && ens.length === 2 && ens.find((r) => r.by === "source:test")!.recipe.deterministic === true && ens.find((r) => r.by === "source:test")!.recipe.declared === false && ens.find((r) => r.by === "source:test")!.fps.join() === t.fingerprint,
    "a structured pass without a recipe records the key alone, deterministic, marked undeclared, at the thought's current fingerprint — beside the extraction's row");
  er = await rte(t.id, "extract:other@p2", [{ name: "Bob", type: "person", confidence: 0.9 }], null, null);
  ens = (await rowsOf(t.id)).filter((r) => r.kind === "entities");
  assert(ens.map((r) => r.by).join() === "extract:other@p2,source:test", `an extraction under another key replaces the extracted row and leaves the structured one (${ens.map((r) => r.by).join()})`);
  const sAt = ens.find((r) => r.by === "source:test")!.at;
  er = await rte(t.id, "source:test", [{ name: "Open Brain", type: "project", confidence: 1 }], null, null);
  assert(er.ok === true && (await rowsOf(t.id)).find((r) => r.by === "source:test")!.at === sAt, "a structured pass restating its set writes no row and moves no produced_at, as it moves no last_seen_at");
  er = await rte(t.id, "source:test", [], null, null);
  ens = (await rowsOf(t.id)).filter((r) => r.kind === "entities");
  assert(er.ok === true && ens.length === 1 && ens[0].by === "extract:other@p2", "an empty structured pass leaves no rows under its key and drops its lineage row — no artifact, no lineage");
  er = await rte(t.id, "extract:other@p2", [{ name: "2024", type: "person", confidence: 0.9 }], t.fingerprint, null);
  assert(er.ok === true && !(await rowsOf(t.id)).some((r) => r.kind === "entities"), "an extraction the gate refuses whole leaves no rows standing and drops its row too");
  // The rows align to what STANDS, not to the pass's key (cold read, third
  // review pass: two extractions racing under different keys leave the
  // first's mentions standing — 016's race — and a delete by key took their
  // lineage row, a start refused; test-live [30] runs the race). A lineage
  // row under a key with nothing standing goes on the next pass, whatever
  // its key: an extracted-class ghost swept by a STRUCTURED pass alone,
  // which the delete by key never reached (fourth review pass: the tooth
  // that ran an extraction first passed on the old body too); one whose
  // rows stand survives a pass under another class.
  await one(`SELECT ob1_record_derivation('entities', $1::uuid, ARRAY[$1::uuid], ARRAY['stale-fp'], 'extract:ghost@p1', '{"deterministic": false}'::jsonb) AS r`, [t.id]);
  er = await rte(t.id, "source:test", [{ name: "Open Brain", type: "project", confidence: 1 }], null, null);
  ens = (await rowsOf(t.id)).filter((r) => r.kind === "entities");
  assert(er.ok === true && ens.map((r) => r.by).join() === "source:test", `a lineage row with nothing standing under its key is swept by the next pass of EITHER class (${ens.map((r) => r.by).join()})`);
  er = await rte(t.id, "extract:standing@p1", [{ name: "Alice", type: "person", confidence: 0.9 }], t.fingerprint, null);
  ens = (await rowsOf(t.id)).filter((r) => r.kind === "entities");
  assert(er.ok === true && ens.map((r) => r.by).sort().join() === "extract:standing@p1,source:test", `…and a row whose mentions stand survives a pass of the other class (${ens.map((r) => r.by).join()})`);
  await one(`SELECT record_thought_entities($1::uuid, 'source:test', '[]'::jsonb, '[]'::jsonb, NULL, NULL) AS r`, [t.id]);
  await one(`SELECT record_thought_entities($1::uuid, 'extract:standing@p1', '[]'::jsonb, '[]'::jsonb, NULL, NULL) AS r`, [t.id]);
  assert(!(await rowsOf(t.id)).some((r) => r.kind === "entities"), "…and each class emptied leaves no row");
  const stale = await rte(t.id, "extract:other@p2", [{ name: "Carol", type: "person", confidence: 0.9 }], "not-the-fingerprint", null);
  assert(stale.ok === false && stale.error === "STALE_CONTENT" && !(await rowsOf(t.id)).some((r) => r.kind === "entities"), "a stale extraction is refused before any lineage is written");
  const six = await one<{ r: { ok: boolean } }>(`SELECT record_thought_entities($1::uuid, 'extract:six@p2', '[{"name": "Dan", "type": "person", "confidence": 0.9}]'::jsonb, '[]'::jsonb, NULL, NULL) AS r`, [t.id]);
  assert(six.r.ok === true && (await rowOf(t.id, "entities"))!.recipe.declared === false && (await rowOf(t.id, "entities"))!.recipe.deterministic === false, "a six-argument call — every caller from before 061 — resolves through the default and records the key alone, undeclared");
  assert(/record_thought_entities: p_recipe must be a JSON object carrying a boolean "deterministic", got \[\]/.test(await refused(`SELECT record_thought_entities($1::uuid, 'extract:x@p2', '[]'::jsonb, '[]'::jsonb, NULL, NULL, '[]'::jsonb)`, [t.id]))
      && /record_thought_entities: p_recipe must be a JSON object carrying a boolean "deterministic", got \{"model": "m"\}/.test(await refused(`SELECT record_thought_entities($1::uuid, 'extract:x@p2', '[]'::jsonb, '[]'::jsonb, NULL, NULL, '{"model": "m"}'::jsonb)`, [t.id])),
    "…and a non-object recipe, or one without a boolean deterministic, is refused up front by the key's name (run-it, second review pass)");

  // The proposal: both inputs at the fingerprints the judge saw, as the row
  // takes them; a repeat pair records nothing; the ten-argument call resolves.
  const older = await cap("061: an older claim", 6), newer = await cap("061: a newer claim", 7);
  const P_RECIPE = { deterministic: false, model: "stub-judge", prompt_version: 3, prompt_hash: "sha256:p", similarity: 0.8 };
  const pid = (await one<{ id: string | null }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.9, 'because', 0.8, 'consolidate:stub@p3', NULL, NULL, NULL, $3::jsonb) AS id`, [older.id, newer.id, JSON.stringify(P_RECIPE)])).id!;
  const pr = (await rowsOf(pid))[0];
  const sp = await one<{ o: string; n: string }>(`SELECT older_fingerprint AS o, newer_fingerprint AS n FROM supersession_proposals WHERE id = $1::uuid`, [pid]);
  assert(pr !== undefined && pr.kind === "proposal" && pr.inputs.join() === `${older.id},${newer.id}` && pr.fps.join() === `${older.fingerprint},${newer.fingerprint}` && pr.fps.join() === `${sp.o},${sp.n}` && pr.by === "consolidate:stub@p3" && sameJson(pr.recipe, P_RECIPE),
    `the proposal's row: both thoughts at the fingerprints the row took, the judge's key and recipe (${JSON.stringify(pr)})`);
  const dup = await one<{ id: string | null }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'conflict_undirected', 0.5, NULL, 0.8, 'consolidate:other@p3') AS id`, [older.id, newer.id]);
  assert(dup.id === null && (await q(`SELECT 1 FROM derivations WHERE artifact_kind = 'proposal'`)).length === 1, "a pair already judged records nothing — through a seven-argument call, resolving by the defaults");
  assert(/record_supersession_proposal: p_recipe must be a JSON object carrying a boolean "deterministic", got "x"/.test(await refused(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'conflict_undirected', 0.5, NULL, 0.8, 'consolidate:x@p3', NULL, NULL, NULL, '"x"'::jsonb)`, [newer.id, older.id]))
      && /got \{"model": "j"\}/.test(await refused(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'conflict_undirected', 0.5, NULL, 0.8, 'consolidate:x@p3', NULL, NULL, NULL, '{"model": "j"}'::jsonb)`, [newer.id, older.id])),
    "…and a non-object recipe, or one without a boolean deterministic, is refused up front by the key's name");

  // Deletes: a thought's rows go with it; the proposal 029's cascade removes takes its own.
  const del = await one<{ r: { ok: boolean } }>(`SELECT delete_thought($1::uuid, $2::jsonb, false) AS r`, [newer.id, JSON.stringify(ACTOR)]);
  assert(del.r.ok === true && (await rowsOf(newer.id)).length === 0 && (await rowsOf(pid)).length === 0 && (await rowsOf(older.id)).length === 1, "a deleted thought's rows go with it, the proposal 029's cascade removes takes its own row, and the other thought's rows stand");

  // The trigger covers every writer: a raw INSERT with a vector records the
  // vector's row with the text hashed; a raw write clearing it drops the row;
  // under ob1.projecting_replay nothing is recorded — a fold is not a live derivation.
  const RAW = "57575757-0061-4000-8000-00000000aaaa";
  await db.query(`INSERT INTO thoughts (id, content, metadata, embedding, embedding_model) VALUES ($1::uuid, '061: a raw row', '{"source": "load"}'::jsonb, $2::vector, $3)`, [RAW, unit(8), MODEL]);
  const rawRow = await rowOf(RAW, "vector");
  assert(rawRow !== undefined && rawRow.fps.join() === (await fp("061: a raw row")) && rawRow.recipe.model === MODEL, "a raw INSERT with a vector records the vector's row, the text hashed — the trigger covers every writer, a community schema's included");
  const bAt = (await rowOf(b.id, "vector"))!.at;
  await db.transaction(async (tx) => {
    await tx.exec(`SELECT set_config('ob1.projecting_replay', 'on', true)`);
    await tx.query(`UPDATE thoughts SET embedding = $1::vector WHERE id = $2::uuid`, [unit(9), b.id]);
  });
  assert((await rowOf(b.id, "vector"))!.at === bAt, "under ob1.projecting_replay a vector's write records no lineage — the fold copies this table beside the snapshot (SMD-2117)");
  // A raw content edit that leaves the vector standing leaves its row naming
  // the text the vector came from — stale, which is what the census reads;
  // the first shape re-recorded it at the new text and hid that (run-it,
  // first review pass).
  const rawFp0 = rawRow!.fps[0];
  await db.query(`UPDATE thoughts SET content = '061: a raw row, rewritten', content_fingerprint = content_fingerprint_of('061: a raw row, rewritten') WHERE id = $1::uuid`, [RAW]);
  const rawAfter = await rowOf(RAW, "vector");
  assert(rawAfter !== undefined && rawAfter.fps[0] === rawFp0 && rawAfter.fps[0] !== (await fp("061: a raw row, rewritten")) && rawAfter.at === rawRow!.at,
    "a raw content edit that leaves the vector standing leaves its row at the text the vector came from — stale, as the census reads it — and moves no produced_at");
  await db.query(`UPDATE thoughts SET embedding_model = 'relabelled' WHERE id = $1::uuid`, [RAW]);
  const relabelled = await rowOf(RAW, "vector");
  assert(relabelled !== undefined && relabelled.recipe.model === "relabelled" && relabelled.fps[0] === rawFp0 && relabelled.at !== rawRow!.at,
    "a label moved alone re-records the model and keeps the fingerprint the vector was computed from — a stale row stays stale (run-it, second review pass)");
  const nullEnv = await one<{ r: EditR }>(`SELECT update_thought($1::uuid, NULL, '{"n": 4}'::jsonb, NULL, NULL, NULL, $2::jsonb, NULL, NULL, NULL, 'null'::jsonb) AS r`, [a.id, JSON.stringify(ACTOR)]);
  assert(nullEnv.r.ok === true, "a JSON null lineage envelope on an edit is no envelope, as it is on a capture");
  await db.query(`UPDATE thoughts SET embedding = NULL WHERE id = $1::uuid`, [RAW]);
  assert((await rowsOf(RAW)).length === 0, "a raw write clearing the vector drops its row");

  // The agent a write names, read from ob1.actor as the write functions set it.
  await db.transaction(async (tx) => {
    const read = async () => (await tx.query<{ a: string | null }>(`SELECT ob1_actor_agent_id()::text AS a`)).rows[0].a;
    await tx.exec(`SELECT set_config('ob1.actor', '{"name": "k", "agent_id": "57575757-0061-4000-8000-000000000001"}', true)`);
    const withId = await read();
    await tx.exec(`SELECT set_config('ob1.actor', 'bare-name', true)`);
    const bare = await read();
    await tx.exec(`SELECT set_config('ob1.actor', '{"name": "k", "agent_id": "nope"}', true)`);
    const malformed = await read();
    await tx.exec(`SELECT set_config('ob1.actor', '', true)`);
    const unset = await read();
    assert(withId === "57575757-0061-4000-8000-000000000001" && bare === null && malformed === null && unset === null, `ob1_actor_agent_id reads the canonical id and nothing else — a bare name, a malformed id and no actor are NULL (${[withId, bare, malformed, unset].join(", ")})`);
  });

  // The backfill, re-applied: nothing for an artifact that has its row; a row
  // marked legacy, at the thought's current text, for one that lacks it.
  const n = await lineageCount();
  await restoreShipped("record_thought_entities");
  assert((await lineageCount()) === n, `re-applying 061 re-seeds nothing when every artifact standing has its row (${n})`);
  await db.query(`DELETE FROM derivations WHERE artifact_kind = 'vector' AND artifact_id = $1::uuid`, [b.id]);
  await restoreShipped("record_thought_entities");
  const back = await rowOf(b.id, "vector");
  assert(back !== undefined && back.recipe.legacy === true && back.recipe.deterministic === true && back.recipe.model === MODEL && back.recipe.dims === EMBEDDING_DIM && back.fps.join() === b.fingerprint && back.by === "thoughts_record_vector_lineage",
    `…and an artifact without a row gains one from the backfill, marked legacy, at the thought's current text, under the trigger's name (${JSON.stringify(back?.recipe)})`);
  await db.query(`DELETE FROM derivations WHERE artifact_kind = 'proposal'`);
  const p2 = (await one<{ id: string | null }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'conflict_undirected', 0.5, NULL, 0.7, 'test:1731', NULL, NULL, NULL) AS id`, [older.id, a.id])).id!;
  await db.query(`DELETE FROM derivations WHERE artifact_kind = 'proposal'`);
  await restoreShipped("record_thought_entities");
  const backP = (await rowsOf(p2))[0];
  assert(backP !== undefined && backP.recipe.legacy === true && backP.recipe.key === "test:1731" && !("model" in backP.recipe) && !("prompt_version" in backP.recipe) && backP.fps.length === 2,
    `a backfilled proposal under a key of another shape carries the key and no model — absent, not null (${JSON.stringify(backP?.recipe)})`);
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM derivations`);
}

console.log("\n[58] Migration 063: rebuild_derived — the walk over the lineage table and the primitive that acts on it: a vector re-derived from the snapshot, the rest handed to the workers' pools with the reason marked on the row, a stale proposal set stale and judged again, orphans deleted, the forget arm, the prose children reported as irreproducible (SMD-1732)");
{
  const MODEL = EMBEDDING_MODEL;
  const ACTOR = { name: "op-key", via: "test-door" };
  type Lin = { id: string; kind: string; artifact: string; inputs: string[]; fps: string[]; by: string; recipe: Record<string, unknown>; at: string; since: string | null; why: string | null; agent: string | null };
  const rowsOf = async (artifact: string) => q<Lin>(`SELECT id::text AS id, artifact_kind AS kind, artifact_id::text AS artifact, input_ids::text[] AS inputs, input_fingerprints AS fps, produced_by AS by, recipe, produced_at::text AS at, stale_since::text AS since, stale_reason AS why, canonical_agent_id::text AS agent FROM derivations WHERE artifact_id = $1::uuid ORDER BY artifact_kind, produced_by`, [artifact]);
  const rowOf = async (artifact: string, kind: string, by?: string) => (await rowsOf(artifact)).find((r) => r.kind === kind && (by === undefined || r.by === by));
  const fp = async (content: string) => (await one<{ f: string }>(`SELECT content_fingerprint_of($1) AS f`, [content])).f;
  const cap = async (content: string, at: number | null, extra: Record<string, unknown> = {}) =>
    (await one<{ r: { id: string; fingerprint: string; existed: boolean } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`,
      [content, JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: at === null ? undefined : MODEL, ...extra }), at === null ? null : unit(at)])).r;
  // The same capture with n windows, through the 4-argument form: it writes them and records their set.
  const capW = async (content: string, at: number, n: number, extra: Record<string, unknown> = {}) =>
    (await one<{ r: { id: string; fingerprint: string; existed: boolean; chunks: number } }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector, $4::jsonb) AS r`,
      [content, JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: MODEL, ...extra }), unit(at),
       JSON.stringify(Array.from({ length: n }, (_, k) => ({ content: `w${k}`, embedding: unit(at) })))])).r;
  const rte = async (id: string, key: string, ents: unknown[], fingerprint: string | null = null, recipe: Record<string, unknown> | null = { deterministic: false, model: "stub" }) =>
    (await one<{ r: { ok: boolean; error?: string; pruned_entities?: number } }>(`SELECT record_thought_entities($1::uuid, $2::text, $3::jsonb, '[]'::jsonb, $4::text, NULL::uuid, $5::jsonb) AS r`,
      [id, key, JSON.stringify(ents), fingerprint, recipe === null ? null : JSON.stringify(recipe)])).r;
  type Report = { ok: boolean; error?: string; walked: number; depth: number; at_cap: boolean; rebuilt: number; enqueued: number; deleted: number; marked: number; unqueued: number; stale_proposals: number; kept: number; current: number; legacy: number; irreproducible: string[]; cascading: { proposals: number; lineage_rows: number }; pools: string[] };
  const rebuild = async (id: string, reason: string, gone = false, fps: string[] | null = null, force = false, orphansOnly = false) =>
    (await one<{ r: Report }>(`SELECT rebuild_derived($1::uuid, $2::text, $3::boolean, $4::text[], $5::boolean, $6::boolean) AS r`, [id, reason, gone, fps, force, orphansOnly])).r;
  const counts = (r: Report) => `rebuilt ${r.rebuilt} enqueued ${r.enqueued} deleted ${r.deleted} marked ${r.marked} unqueued ${r.unqueued} stale_proposals ${r.stale_proposals} kept ${r.kept} current ${r.current} legacy ${r.legacy} irreproducible ${r.irreproducible.join()} pools ${r.pools.join()} cascading ${JSON.stringify(r.cascading)}`;
  const claimsOf = async (id: string) => (await q<{ w: string; s: string }>(`SELECT work_type AS w, status AS s FROM thought_work_claims WHERE thought_id = $1::uuid ORDER BY work_type`, [id])).map((c) => `${c.w}:${c.s}`).join();
  const cands = async (id: string) => (await q<{ o: string }>(`SELECT older_id::text AS o FROM consolidation_candidates($1::uuid, 5, 0)`, [id])).map((c) => c.o).join();
  const proposal = async (id: string) => one<{ status: string; judge_key: string; reviewed_at: string | null }>(`SELECT status, judge_key, reviewed_at::text AS reviewed_at FROM supersession_proposals WHERE id = $1::uuid`, [id]);
  const snapshotHas = async (f: string) => (await q(`SELECT 1 FROM ob1_embedding_snapshot WHERE content_fingerprint = $1`, [f])).length > 0;

  await restoreShipped("ob1_record_derivation", "consolidation_candidates", "record_supersession_proposal", "rebuild_derived");
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM ob1_agents`);
  await db.exec(`DELETE FROM derivations`);
  await db.exec(`DELETE FROM ob1_entities`);
  await db.exec(`DELETE FROM ob1_embedding_snapshot`);
  await db.exec(`SELECT set_agent_kind('op-key', 'operator')`);
  const CUR_KEY = "extract:cur@p2", OLD_KEY = "extract:old@p1", JUDGE = "consolidate:stub@p1";
  await db.exec(`DELETE FROM ob1_config WHERE key = 'entity_extraction_key'`);
  const cfg = Object.fromEntries((await q<{ key: string; value: string }>(`SELECT key, value FROM ob1_config WHERE key IN ('embedding_model', 'embedding_dim')`)).map((r) => [r.key, r.value]));
  const REEMBED = `reembed:${cfg.embedding_model}@${cfg.embedding_dim}`;

  // The shape: two columns, the widened CHECKs, the functions, the sentinels,
  // the comments.
  const cols = (await q<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'derivations' AND column_name IN ('stale_since', 'stale_reason') ORDER BY 1`)).map((c) => c.c).join();
  assert(cols === "stale_reason,stale_since", `the mark's two columns (${cols})`);
  const pcons = (await q<{ n: string; d: string }>(`SELECT conname AS n, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'supersession_proposals'::regclass AND contype = 'c' ORDER BY conname`)).map((x) => `${x.n}=${x.d}`);
  assert(pcons.some((d) => /supersession_proposals_status_check=.*'pending'.*'accepted'.*'rejected'.*'stale'/.test(d)) && pcons.some((d) => /supersession_proposals_unreviewed_check=.*'pending'.*'stale'.*reviewed_at IS NULL/.test(d))
      && !pcons.some((d) => /\(status = 'pending'::text\) = \(reviewed_at IS NULL\)/.test(d)) && pcons.filter((d) => /status = ANY/.test(d) && !/reviewed_at/.test(d)).length === 1,
    `029's two status CHECKs replaced by 063's named pair: four statuses, and unreviewed = pending or stale (${pcons.join(" | ")})`);
  assert((await functionsNamed("record_supersession_proposal")) === 1, `one record_supersession_proposal (its last definer ${lastDefinerOf("record_supersession_proposal")})`);
  // The walk's last definer is the settled parts' file (SMD-4446: 063's body, a part beside the proposal in its kind
  // order); the assertions below read 063's sentinel and shape in it, and [136] the part's place.
  assert((await functionsNamed("derivation_descendants")) === 1, `one derivation_descendants (its last definer ${lastDefinerOf("derivation_descendants")})`);
  assert((await functionsNamed("consolidation_candidates")) === 1,
    `one consolidation_candidates (its last definer ${lastDefinerOf("consolidation_candidates")})`);
  assert((await functionsNamed("ob1_record_derivation")) === 1 && /ob1:rerun-clears-the-mark/.test(await src("ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)")),
    `one ob1_record_derivation, the mark's clearing and its sentinel kept (its last definer ${lastDefinerOf("ob1_record_derivation")})`);
  // rebuild_derived's last definer is the settled parts' file (SMD-4446: 150's body, which is 067's with the tags' arm
  // feeding the re-tag pool, SMD-2298, and the part beside the proposal); [61] asserts 067's arm in it, [135] the tags'
  // and [136] the part's.
  assert((await functionsNamed("rebuild_derived")) === 1, `one rebuild_derived (its last definer ${lastDefinerOf("rebuild_derived")})`);
  const REBUILD_SIG = "rebuild_derived(uuid, text, boolean, text[], boolean, boolean)", WALK_SIG = "derivation_descendants(uuid, int, int)";
  assert(/ob1:rebuild-acts-on-a-held-frontier/.test(await src(REBUILD_SIG)) && /pg_advisory_xact_lock\(hashtext\('ob1:supersession-review'\)\)/.test(await src(REBUILD_SIG)) && /FOR NO KEY UPDATE/.test(await src(REBUILD_SIG)),
    "the primitive carries its sentinel, takes the supersession lock and the row lock in delete_thought's order");
  assert(/ob1:derivation-walk-bounded/.test(await src(WALK_SIG)) && !/WITH RECURSIVE/i.test(await src(WALK_SIG)) && /input_ids && v_frontier/.test(await src(WALK_SIG)), "the walk carries 026's sentinel, is iterative (no recursive CTE) and probes the GIN with && per level");
  assert(/ob1:rerun-clears-the-mark/.test(await src("ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)")) && /stale_since\s+= NULL/.test(await src("ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)")), "the writer's upsert clears the mark, and says so by a sentinel");
  assert(/p\.status <> 'stale'/.test(await src("consolidation_candidates(uuid, int, float)")) && /WHERE supersession_proposals\.status = 'stale'/.test(await src("record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text, jsonb)")) && /ob1:derivation-recorded-with-its-artifact/.test(await src("record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text, jsonb)")),
    "the candidate filter lets a stale pair through, the writer replaces a stale row and keeps 061's sentinel");
  for (const sig of [REBUILD_SIG, WALK_SIG, "consolidation_candidates(uuid, int, float)", "record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text, jsonb)", "ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)"])
    assert(/063/.test((await one<{ c: string | null }>(FUNCTION_COMMENT_SQL, [sig])).c ?? ""), `${sig}'s comment names 063`);
  assert(/063/.test((await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["derivations"])).c ?? "") && /stale_since/.test((await one<{ c: string | null }>(TABLE_COMMENT_SQL, ["derivations"])).c ?? ""), "the table's comment, re-issued, names 063 and the mark");

  // The fixture: an older thought B and a newer A sharing Alice (B captured
  // three days earlier, so 029's candidate rule admits the pair), Bob on A
  // alone, a structured pass on A, a window set on A (captured with it, through
  // the 4-argument form), the extractor's tags on A, a pending proposal on the
  // pair, a child C derived from A.
  const META = { deterministic: false, model: "stub-meta", prompt_version: 1, prompt_hash: "sha256:0063" };
  // B's capture names its agent (010's id, which ob1_actor_agent_id reads
  // from the actor's agent_id), so its vector row carries one — the tooth
  // on the forced re-record keeping the writer's agent would otherwise
  // compare NULL with NULL (fourth review pass, cold read and mutant).
  const AGENT = (await one<{ id: string }>(`SELECT canonical_agent_id::text AS id FROM ob1_agents WHERE label = 'op-key'`)).id;
  const B = await cap("063: the older note about Alice", 1, { metadata: { source: "mcp", type: "note" }, actor: { ...ACTOR, agent_id: AGENT }, lineage: { metadata: META } });
  await db.query(`UPDATE thoughts SET created_at = now() - interval '3 days' WHERE id = $1::uuid`, [B.id]);
  const A = await capW("063: the newer note about Alice and Bob", 2, 2, { metadata: { source: "mcp", type: "note", topics: ["people"] }, lineage: { metadata: META } });
  const C = await cap("063: a synthesis of the newer note", 3, { derived_from: [A.id] });
  assert(A.chunks === 2, `A is captured with its two windows (${A.chunks})`);
  assert((await rte(B.id, OLD_KEY, [{ name: "Alice", type: "person", confidence: 0.9 }])).ok && (await rte(A.id, OLD_KEY, [{ name: "Alice", type: "person", confidence: 0.9 }, { name: "Bob", type: "person", confidence: 0.9 }])).ok
      && (await rte(A.id, "source:test", [{ name: "Open Brain", type: "project", confidence: 1 }], null, { deterministic: true, system: "test" })).ok, "the extractions stand");
  const pid = (await one<{ id: string | null }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.9, 'because', 0.8, $3::text, NULL, NULL, NULL, '{"deterministic": false, "model": "stub-judge"}'::jsonb) AS id`, [B.id, A.id, JUDGE])).id!;
  assert(pid !== null && (await cands(A.id)) === "", "a pending proposal holds the pair out of the candidates (029)");
  // The configured extraction key, set AFTER the captures: 016's trigger
  // enqueues a capture and a content move under it, and the teeth below read
  // the rebuild's enqueue alone.
  await db.exec(`INSERT INTO ob1_config (key, value) VALUES ('entity_extraction_key', '${CUR_KEY}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  // The FIRST rebuild in this session walks a thought whose only row is a
  // proposal: a record variable assigned on no earlier row has no shape, and
  // the first expression naming its field raised "record is not assigned
  // yet" (run-it, first review pass) — this call must come before any other.
  const P0 = await cap("063: a vectorless older note", null, { metadata: { source: "mcp" } });
  await db.query(`UPDATE thoughts SET created_at = now() - interval '4 days' WHERE id = $1::uuid`, [P0.id]);
  const Q0 = await cap("063: a vectorless newer note", null, { metadata: { source: "mcp" } });
  const p0 = (await one<{ id: string | null }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'conflict_undirected', 0.5, 'first', 0.5, $3::text) AS id`, [P0.id, Q0.id, JUDGE])).id!;
  const first = await rebuild(Q0.id, "first");
  assert(first.ok === true && first.walked === 1 && first.current === 1 && (await rowsOf(Q0.id)).length === 0 && (await rowsOf(p0)).length === 1,
    `the session's first rebuild, on a thought whose only row is a proposal, runs (${first.ok ? counts(first) : first.error})`);

  // (a) The walk: one row per artifact at depth 1 in the primitive's order,
  // the child as prose, the self-loop expanded once; the clamps.
  const walk = await q<{ kind: string; by: string; depth: number; prose: boolean; artifact: string }>(`SELECT artifact_kind AS kind, produced_by AS by, depth, prose, artifact_id::text AS artifact FROM derivation_descendants($1::uuid)`, [A.id]);
  assert(walk.map((w) => `${w.kind}/${w.by}@${w.depth}${w.prose ? "!" : ""}`).join() === `vector/thoughts_record_vector_lineage@1,chunks/capture@1,entities/${OLD_KEY}@1,entities/source:test@1,proposal/${JUDGE}@1,metadata/metadata@1,thought/derived_from@1!`
      && walk[6].artifact === C.id,
    `the walk yields the six rows the input fed, in kind order, then the derived_from child as prose, all at depth one — the input's own rows name it and are not walked again (${walk.map((w) => `${w.kind}/${w.by}@${w.depth}`).join()})`);
  assert((await q(`SELECT 1 FROM derivation_descendants($1::uuid, 1, 3)`, [A.id])).length === 3 && (await q(`SELECT 1 FROM derivation_descendants(NULL::uuid)`)).length === 0 && (await q(`SELECT 1 FROM derivation_descendants($1::uuid, 99, 5000)`, [A.id])).length === 7,
    "the node cap truncates in order, a NULL input walks nothing, and the clamps hold 026's bounds");

  // (b) Nothing moved: every count zero but current, the child listed.
  let r = await rebuild(A.id, "noop");
  assert(r.ok === true && r.walked === 7 && r.depth === 1 && r.at_cap === false && r.current === 6 && r.rebuilt + r.enqueued + r.deleted + r.marked + r.kept === 0 && r.irreproducible.join() === C.id && r.pools.length === 0,
    `nothing moved: six rows current, the derived_from child reported as irreproducible, nothing enqueued (${counts(r)})`);
  assert((await claimsOf(A.id)) === "" && (await proposal(pid)).status === "pending", "…and nothing was written");

  // (c) A raw text move on A (a function-borne edit leaves no stale vector or
  // windows — this is the raw writer's case, the one the census reads): the
  // vector's snapshot row at the new key holds the vector the row already
  // carries (060's trigger copies it on a key move), so it is NOT a rebuild;
  // the vector and the windows share one reembed claim; the extraction goes
  // to the CONFIGURED key, not the row's; the structured pass is kept; the
  // pending proposal goes stale and the pair is requeued under the judge's
  // key; the tags are marked with no pool.
  await db.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [A.id, "063: the newer note about Alice and Bob, rewritten"]);
  const movedFp = await fp("063: the newer note about Alice and Bob, rewritten");
  assert(await snapshotHas(movedFp), "060's snapshot trigger recorded the standing vector under the moved key (the raw writer's copy)");
  assert((await claimsOf(A.id)) === `${CUR_KEY}:pending`, "016's trigger requeued the moved text under the configured key already");
  await db.query(`DELETE FROM thought_work_claims WHERE thought_id = $1::uuid`, [A.id]);
  r = await rebuild(A.id, "edit");
  assert(r.ok === true && r.rebuilt === 0 && r.enqueued === 3 && r.marked === 4 && r.stale_proposals === 1 && r.unqueued === 1 && r.kept === 1 && r.current === 0 && r.deleted === 0 && r.pools.slice().sort().join() === [REEMBED, CUR_KEY, JUDGE].sort().join(),
    `a raw text move: nothing rebuilt (the snapshot's copy is not the text's vector), three pools fed, four rows marked, one with no pool, one proposal set stale, the structured pass kept (${counts(r)})`);
  assert((await claimsOf(A.id)) === `${JUDGE}:pending,${CUR_KEY}:pending,${REEMBED}:pending`, `one claim per pool on A — the reembed pool once for the vector and the windows, the extraction under the configured key, the judge's under the proposal's (${await claimsOf(A.id)})`);
  const marks = (await rowsOf(A.id)).map((x) => `${x.kind}/${x.by}:${x.why ?? "-"}`).join();
  assert(marks === `chunks/capture:edit,entities/${OLD_KEY}:edit,entities/source:test:-,metadata/metadata:edit,vector/thoughts_record_vector_lineage:edit`, `the reason on every row handed on or waiting, none on the kept one (${marks})`);
  assert((await rowOf(pid, "proposal"))!.why === null && (await proposal(pid)).status === "stale" && (await proposal(pid)).reviewed_at === null, "the pending proposal is stale, unreviewed — its status is the mark, its lineage row left alone (a reviewer's decision would leave a row mark standing for ever)");
  assert((await cands(A.id)) === B.id, "…and the pair is a candidate again");
  assert((await q(`SELECT 1 FROM list_supersession_proposals('stale', 20) WHERE id = $1::uuid`, [pid])).length === 1 && (await q(`SELECT 1 FROM list_supersession_proposals('pending', 20) WHERE id = $1::uuid`, [pid])).length === 0, "the queue lists it under 'stale' and not under 'pending'");
  assert(/check constraint/.test(await refused(`UPDATE supersession_proposals SET reviewed_at = now() WHERE id = $1::uuid`, [pid])) && /check constraint/.test(await refused(`UPDATE supersession_proposals SET status = 'bogus' WHERE id = $1::uuid`, [pid])),
    "the widened CHECKs: a stale row is unreviewed, and a fifth status is refused");
  const rev = await one<{ r: { ok: boolean; error?: string } }>(`SELECT review_supersession_proposal($1::uuid, 'accept', NULL, NULL, $2::jsonb, false) AS r`, [pid, JSON.stringify(ACTOR)]);
  assert(rev.r.ok === false && rev.r.error === "EDITED_SINCE" && (await proposal(pid)).status === "stale", "a reviewer accepting a stale row without p_force is refused as a pending one is — the texts moved");
  // The judge's next pass replaces the stale row in place: same id, back to
  // pending, the new key, one lineage row, the mark cleared; a third call on
  // the pending row records nothing.
  const pid2 = (await one<{ id: string | null }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'conflict_undirected', 0.6, 'again', 0.8, 'consolidate:stub@p2', NULL, NULL, NULL, '{"deterministic": false, "model": "stub-judge-2"}'::jsonb) AS id`, [B.id, A.id])).id;
  const p2 = await proposal(pid);
  assert(pid2 === pid && p2.status === "pending" && p2.judge_key === "consolidate:stub@p2" && (await rowsOf(pid)).length === 1 && (await rowOf(pid, "proposal"))!.by === "consolidate:stub@p2" && (await rowOf(pid, "proposal"))!.why === null && (await rowOf(pid, "proposal"))!.fps[1] === movedFp,
    `the re-judgement replaces the stale row: same id, pending, the new key, one lineage row at the moved text, the mark cleared (${JSON.stringify(p2)})`);
  assert((await one<{ id: string | null }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'conflict_undirected', 0.5, 'third', 0.8, 'consolidate:stub@p3') AS id`, [B.id, A.id])).id === null && (await proposal(pid)).judge_key === "consolidate:stub@p2",
    "a third judgement on the now-pending pair records nothing — the first judgement stands (061's rule, kept)");

  // (d) The mark clears on the producer's write: the extractor's pass under
  // the configured key replaces the old key's rows (its row swept, nothing
  // standing under it) and records a clean row; a snapshot row holding a
  // DIFFERENT vector at the moved text is the one re-derivation the
  // database owns — the refresh, the trigger re-recording the row, no mark.
  assert((await rte(A.id, CUR_KEY, [{ name: "Alice", type: "person", confidence: 0.9 }, { name: "Bob", type: "person", confidence: 0.9 }], movedFp)).ok
      && (await rowsOf(A.id)).filter((x) => x.kind === "entities").map((x) => `${x.by}:${x.why ?? "-"}`).join() === `${CUR_KEY}:-,source:test:-`,
    "the worker's pass under the configured key leaves a clean row and sweeps the marked one");
  await db.query(`UPDATE ob1_embedding_snapshot SET embedding = $2::vector WHERE content_fingerprint = $1 AND embedding_model = $3`, [movedFp, unit(7), MODEL]);
  const vecBefore = (await rowOf(A.id, "vector"))!;
  const auditN = (await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_audit WHERE thought_id = $1::uuid`, [A.id])).c;
  r = await rebuild(A.id, "edit again");
  const vecAfter = (await rowOf(A.id, "vector"))!;
  assert(r.rebuilt === 1 && vecAfter.fps.join() === movedFp && vecAfter.since === null && vecAfter.at > vecBefore.at && (await one<{ v: string }>(`SELECT embedding::text AS v FROM thoughts WHERE id = $1::uuid`, [A.id])).v === unit(7),
    `a snapshot row with the text's own vector at the model re-derives the vector: the refresh writes it, the trigger re-records the row at the moved text and the mark is gone (${counts(r)})`);
  assert(r.enqueued === 1 && r.marked === 2 && (await claimsOf(A.id)).includes(`${REEMBED}:pending`), `…the windows still wait for the reembed pool, the tags for none (${counts(r)})`);
  assert((await rowOf(A.id, "chunks"))?.why === "edit" && (await rowOf(A.id, "metadata"))?.why === "edit", "…and a second request leaves the first's reason on the rows already marked (the sweep would otherwise rename an edit)");
  await rebuild(A.id, "once more");
  assert((await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_audit WHERE thought_id = $1::uuid`, [A.id])).c === auditN, "neither the refresh (060's projection refresh) nor a rebuild that only enqueues and marks appends an event");

  // (e) Orphans go before anything else: a window set deleted raw leaves its
  // row, which the rebuild deletes; a vector cleared under a replay leaves
  // the vector's row on a NULL embedding — deleted, never refreshed (OB002
  // would roll a forget back).
  await db.query(`DELETE FROM thought_chunks WHERE thought_id = $1::uuid`, [A.id]);
  r = await rebuild(A.id, "sweep");
  assert(r.deleted === 1 && (await rowOf(A.id, "chunks")) === undefined, `a lineage row whose windows are gone is deleted and counted (${counts(r)})`);
  await db.transaction(async (tx) => {
    await tx.exec(`SELECT set_config('ob1.projecting_replay', 'on', true)`);
    await tx.query(`UPDATE thoughts SET embedding = NULL, embedding_model = NULL WHERE id = $1::uuid`, [A.id]);
  });
  assert((await rowOf(A.id, "vector")) !== undefined, "a vector cleared under a replay leaves its lineage row (061's trigger returns before its NULL arm)");
  r = await rebuild(A.id, "sweep again");
  assert(r.ok === true && r.deleted === 1 && (await rowOf(A.id, "vector")) === undefined, `…which the rebuild deletes as an orphan instead of refreshing a vector onto a row without one (${counts(r)})`);

  // (f) Force and legacy: a current row is re-run on --force; a legacy row
  // reads current and is counted.
  await db.query(`UPDATE derivations SET recipe = recipe || '{"legacy": true}'::jsonb WHERE artifact_id = $1::uuid AND artifact_kind = 'vector'`, [B.id]);
  r = await rebuild(B.id, "count");
  assert(r.current === 4 && r.legacy === 1 && r.enqueued === 0, `B's four rows — the vector, the tags, the extraction, the proposal it is the older side of — are current, one of them legacy (${counts(r)})`);
  // …with the extraction key set to '' — unset, as 016's trigger reads it —
  // so the extraction goes under the row's own key (cold read, first review
  // pass: '' reached the claims' CHECK and the whole rebuild raised).
  await db.exec(`UPDATE ob1_config SET value = '' WHERE key = 'entity_extraction_key'`);
  const bVecBefore = (await rowOf(B.id, "vector"))!;
  r = await rebuild(B.id, "force", false, null, true);
  const bVec = (await rowOf(B.id, "vector"))!;
  assert(r.current === 0 && r.rebuilt === 1 && r.enqueued === 2 && r.marked === 2 && r.stale_proposals === 1 && r.unqueued === 1 && (await claimsOf(B.id)) === `${OLD_KEY}:pending` && (await claimsOf(A.id)).includes("consolidate:stub@p2:pending") && (await proposal(pid)).status === "stale",
    `--force re-runs every row: the vector, current by fingerprint, re-RECORDED rather than sent to a pool that could not clear its mark, the extraction to the row's own key (the configured one is empty, so unset), the tags marked, the proposal stale and its newer side requeued under the judge's key (${counts(r)})`);
  assert(bVec.recipe.legacy === undefined && bVec.since === null && bVec.at > bVecBefore.at && bVec.fps.join() === B.fingerprint && bVec.recipe.model === MODEL && bVec.recipe.dims === EMBEDDING_DIM && bVecBefore.agent === AGENT && bVec.agent === AGENT,
    `…the re-recorded vector row: no longer legacy, unmarked, produced_at moved, the same fingerprint, the recipe as the trigger writes it, the writer's agent kept when the session sets no actor (${JSON.stringify(bVec.recipe)}; agent ${bVecBefore.agent} → ${bVec.agent})`);
  // A vector at ANOTHER model than the configured one — a corpus mid-switch
  // — is not re-recorded under force: the pool re-embeds it under the
  // configured model, the label moves and the trigger records (third review
  // pass, cold read: the re-record left such rows at the old model, called
  // rebuilt). The label moved raw here; 061's trigger re-records the row at
  // the old label first.
  await db.query(`UPDATE thoughts SET embedding_model = 'old-model' WHERE id = $1::uuid`, [B.id]);
  assert((await rowOf(B.id, "vector"))!.recipe.model === "old-model", "the label move re-recorded the vector row at the old model (061's trigger)");
  r = await rebuild(B.id, "force mid-switch", false, null, true);
  assert(r.rebuilt === 0 && (await claimsOf(B.id)).includes(`${REEMBED}:pending`) && (await rowOf(B.id, "vector"))!.why === "force mid-switch",
    `under force a vector at another model than the configured one goes to the reembed pool, marked, not re-recorded at the old model (${counts(r)})`);
  // …and an UNLABELLED vector (a raw write took the label): the row's own
  // model is none, not the configured one, so the pool moves the label and
  // the trigger records; a re-record would have named a model nothing did
  // (fourth review pass).
  await db.query(`UPDATE thoughts SET embedding_model = NULL WHERE id = $1::uuid`, [B.id]);
  await db.query(`DELETE FROM thought_work_claims WHERE thought_id = $1::uuid AND work_type = $2`, [B.id, REEMBED]);
  assert((await rowOf(B.id, "vector"))!.recipe.model === undefined, "the label cleared raw re-recorded the vector row without a model (061's trigger)");
  r = await rebuild(B.id, "force unlabelled", false, null, true);
  assert(r.rebuilt === 0 && (await claimsOf(B.id)).includes(`${REEMBED}:pending`) && (await rowOf(B.id, "vector"))!.recipe.model === undefined,
    `under force an unlabelled vector goes to the reembed pool and is not re-recorded under the configured model (${counts(r)})`);
  await db.query(`UPDATE thoughts SET embedding_model = $2 WHERE id = $1::uuid`, [B.id, MODEL]);
  await db.query(`DELETE FROM thought_work_claims WHERE thought_id = $1::uuid AND work_type = $2`, [B.id, REEMBED]);
  // The session's word wins when it sets one: a rebuild under an actor
  // re-records the row as that agent.
  const other = await db.transaction(async (tx) => {
    await tx.exec(`SELECT set_config('ob1.actor', '{"name": "other", "agent_id": "00000000-0000-4000-8000-00000000063a"}', true)`);
    await tx.query(`SELECT rebuild_derived($1::uuid, 'force as other', false, NULL, true, false)`, [B.id]);
    return (await tx.query<{ a: string | null }>(`SELECT canonical_agent_id::text AS a FROM derivations WHERE artifact_kind = 'vector' AND artifact_id = $1::uuid`, [B.id])).rows[0].a;
  });
  assert(other === "00000000-0000-4000-8000-00000000063a", `…and under a session that names an agent the re-record takes it (${other})`);
  r = await rebuild(B.id, "force again", false, null, true);
  assert(r.rebuilt === 1 && r.stale_proposals === 0 && (await proposal(pid)).status === "stale" && (await rowOf(B.id, "entities"))!.why === "force", `a second force re-records the vector again, requeues the already-stale proposal without counting it again, and leaves the first reason on the marked rows (${counts(r)})`);
  await db.exec(`UPDATE ob1_config SET value = '${CUR_KEY}' WHERE key = 'entity_extraction_key'`);

  // (g) The forget arm (SMD-1723 calls it BEFORE the row delete): the
  // windows and the input's graph go — Bob and Open Brain, mentioned by A
  // alone, pruned; Alice, mentioned by B, kept — with their lineage rows;
  // the snapshot rows at the input's fingerprints go, an older one the
  // caller passes included, while a fingerprint a standing thought holds
  // stays; the proposal and the vector's and tags' rows are counted for the
  // cascade; the child is irreproducible; the row still stands.
  const reW = await capW("063: the newer note about Alice and Bob, rewritten", 2, 1, { metadata: { source: "mcp", type: "note", topics: ["people"] } });
  assert(reW.id === A.id && reW.existed === true && reW.fingerprint === movedFp && reW.chunks === 1, `A re-captured at its moved text with one window (${JSON.stringify(reW)})`);
  await db.query(`INSERT INTO ob1_embedding_snapshot (content_fingerprint, embedding_model, embedding, dims) VALUES ('063-old-fp', $1, $2::vector, $3)`, [MODEL, unit(4), EMBEDDING_DIM]);
  // B's text moves raw AFTER the proposal recorded it, so the proposal row
  // carries B's OLD fingerprint at B's position and no standing thought holds
  // it: only the own-position rule keeps that snapshot row through A's forget
  // (cold read + mutant, first review pass: with B unmoved the standing-thought
  // filter kept the row under the every-position mutant too). B's NEW
  // fingerprint, passed in, is held by B and survives by the other rule.
  await db.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [B.id, "063: the older note about Alice, moved"]);
  const newBFp = await fp("063: the older note about Alice, moved");
  assert((await snapshotHas(movedFp)) && (await snapshotHas(B.fingerprint)) && (await snapshotHas(newBFp)) && (await rowOf(pid, "proposal"))!.fps[0] === B.fingerprint && (await rowOf(A.id, "vector")) !== undefined && (await rowsOf(A.id)).length === 5,
    "the fixture before the forget: a vector row, a window set, two extractions, the tags; snapshot rows at the input's text, at B's old text (held by no thought, recorded at B's position on the proposal row) and at B's new one");
  r = await rebuild(A.id, "forget", true, ["063-old-fp", newBFp]);
  const ents = (await q<{ n: string }>(`SELECT name AS n FROM ob1_entities ORDER BY name`)).map((e) => e.n).join();
  assert(r.ok === true && r.deleted === 6 && r.cascading.proposals === 1 && r.cascading.lineage_rows === 2 && r.irreproducible.join() === C.id && r.enqueued === 0 && r.marked === 0,
    `the forget arm: the windows' row, two extraction rows and three snapshot rows deleted — the current text's, the one the structured pass recorded (the first text's) and the caller's; the proposal and two lineage rows left to the cascade; the child reported (${counts(r)})`);
  assert(!(await snapshotHas(A.fingerprint)), "the first text's snapshot row went too: it was recorded on the input's own lineage row");
  assert((await q(`SELECT 1 FROM thought_chunks WHERE thought_id = $1::uuid`, [A.id])).length === 0 && (await q(`SELECT 1 FROM thought_entities WHERE thought_id = $1::uuid`, [A.id])).length === 0 && ents === "Alice",
    `the windows and the input's mentions are gone; Bob and Open Brain pruned, Alice (B's) kept (${ents})`);
  assert(!(await snapshotHas(movedFp)) && !(await snapshotHas("063-old-fp")) && (await snapshotHas(B.fingerprint)) && (await snapshotHas(newBFp)),
    "the snapshot rows at the input's current and passed fingerprints are gone; B's old one stays by the own-position rule (the proposal row names it at B's position, not A's), B's new one because a standing thought holds it");
  assert((await rowsOf(A.id)).map((x) => x.kind).join() === "metadata,vector" && (await proposal(pid)).status === "stale" && (await q(`SELECT 1 FROM thoughts WHERE id = $1::uuid`, [A.id])).length === 1, "the vector's and the tags' rows and the proposal (stale since the force above) stand for the cascade; the row itself is the caller's to delete");
  const del = await one<{ r: { ok: boolean } }>(`SELECT delete_thought($1::uuid, $2::jsonb, false) AS r`, [A.id, JSON.stringify(ACTOR)]);
  assert(del.r.ok === true && (await rowsOf(A.id)).length === 0 && (await q(`SELECT 1 FROM supersession_proposals WHERE id = $1::uuid`, [pid])).length === 0 && (await rowsOf(pid)).length === 0, "…and the row delete takes them: no lineage row, no proposal");

  // (h) Refusals as values, and one RAISE.
  assert(/rebuild_derived: p_reason must say why/.test(await refused(`SELECT rebuild_derived($1::uuid, '')`, [B.id])) && /p_reason must say why/.test(await refused(`SELECT rebuild_derived($1::uuid, NULL)`, [B.id])), "an empty reason is refused before any lock");
  assert((await rebuild(A.id, "gone")).error === "NOT_FOUND", "an input with no row is NOT_FOUND");
  assert(/p_input_gone and p_orphans_only exclude each other/.test(await refused(`SELECT rebuild_derived($1::uuid, 'x', true, NULL, false, true)`, [B.id])), "a leaving input and an orphans-only sweep exclude each other, refused before any lock");
  const claimsBefore = await claimsOf(B.id), rowsBefore = JSON.stringify(await rowsOf(B.id));
  const replay = await db.transaction(async (tx) => {
    await tx.exec(`SELECT set_config('ob1.projecting_replay', 'on', true)`);
    return (await tx.query<{ r: Report }>(`SELECT rebuild_derived($1::uuid, 'fold') AS r`, [B.id])).rows[0].r;
  });
  assert(replay.ok === false && replay.error === "REPLAYING" && (await claimsOf(B.id)) === claimsBefore && JSON.stringify(await rowsOf(B.id)) === rowsBefore, "under ob1.projecting_replay the rebuild answers REPLAYING and moves nothing — the fold copies the table (SMD-2117)");

  // (i) A decided proposal is kept, whatever moved.
  const D = await cap("063: a note to decide", 5, { metadata: { source: "mcp", type: "note" } });
  await db.query(`UPDATE thoughts SET created_at = now() - interval '2 days' WHERE id = $1::uuid`, [D.id]);
  const E = await cap("063: a newer note to decide", 6, { metadata: { source: "mcp", type: "note" } });
  const pd = (await one<{ id: string }>(`SELECT record_supersession_proposal($1::uuid, $2::uuid, 'newer_supersedes_older', 0.9, 'decide', 0.8, $3::text) AS id`, [D.id, E.id, JUDGE])).id;
  assert((await one<{ r: { ok: boolean } }>(`SELECT review_supersession_proposal($1::uuid, 'reject', 'no', NULL, $2::jsonb, false) AS r`, [pd, JSON.stringify(ACTOR)])).r.ok === true, "the proposal is rejected");
  await db.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [E.id, "063: a newer note to decide, rewritten"]);
  r = await rebuild(E.id, "edit");
  assert(r.kept === 1 && (await proposal(pd)).status === "rejected" && (await rowOf(pd, "proposal"))!.why === null, `a rejected proposal is kept as decided: no status move, no mark (${counts(r)})`);

  // (j) The forget arm reaches mentions that have no lineage row (a producer
  // from before 061, a raw writer, an entities row swept as an orphan): the
  // graph goes with the input whatever the walk held (run-it, first review
  // pass: the graph block sat inside the entities row's branch). And the
  // orphans-only mode, the sweep's: an orphan deleted, a stale row left with
  // its own reason unwritten.
  const F = await cap("063: a note whose extraction has no lineage row", 8, { metadata: { source: "mcp", type: "note" } });
  assert((await rte(F.id, OLD_KEY, [{ name: "Gina", type: "person", confidence: 0.9 }])).ok, "F's extraction stands");
  await db.query(`DELETE FROM derivations WHERE artifact_kind = 'entities' AND artifact_id = $1::uuid`, [F.id]);
  await db.query(`UPDATE thoughts SET content = $2, content_fingerprint = content_fingerprint_of($2) WHERE id = $1::uuid`, [F.id, "063: a note whose extraction has no lineage row, moved"]);
  r = await rebuild(F.id, "sweep", false, null, false, true);
  assert(r.ok === true && r.deleted === 0 && r.enqueued === 0 && r.marked === 0 && r.current === 1 && (await rowOf(F.id, "vector"))!.why === null,
    `orphans only over a thought with a stale row and no orphan: nothing deleted, nothing handed on, no reason written (${counts(r)})`);
  r = await rebuild(F.id, "forget", true);
  assert(r.ok === true && Number((await one<{ c: number }>(`SELECT count(*)::int AS c FROM thought_entities WHERE thought_id = $1::uuid`, [F.id])).c) === 0 && (await q(`SELECT 1 FROM ob1_entities WHERE name = 'Gina'`)).length === 0,
    `the forget arm takes the mentions and prunes Gina though no entities row stood in the walk (${counts(r)})`);

  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM derivations`);
  await db.exec(`DELETE FROM ob1_entities`);
  await db.exec(`DELETE FROM ob1_embedding_snapshot`);
  await db.exec(`DELETE FROM ob1_config WHERE key = 'entity_extraction_key'`);
}

console.log("\n[59] Migration 064: the page store — a page is a thought whose text is its render, written through update_thought; a machine's regeneration leaves a human-owned section byte-identical and parks its draft; the revisions reconstruct any prior state byte for byte; a generated section records its lineage and a human's drops it; the pages grant group (SMD-1812)");
{
  const MODEL = EMBEDDING_MODEL;
  const ACTOR = { name: "op-key", via: "test-door" };
  type Cap = { id: string; fingerprint: string; existed: boolean };
  type R = { page_id?: string; created?: boolean; section_id?: string; action?: string };
  type Row = { content: string; derived_from: string[] | null; supersedes: string | null; metadata: Record<string, unknown>; novec: boolean; label: string | null };
  type Sec = { id: string; origin: string; locked: boolean; body_md: string; heading: string | null; display_order: number; evidence: string[]; source: Record<string, unknown>; pending: string | null; pending_evidence: string[] | null; pending_fps: string[] | null; pending_source: Record<string, unknown> | null; pending_at: string | null; updated_by: string };
  type Rev = { seq: number; body_md: string; heading: string | null; display_order: number; origin: string; actor: string; at: string };
  type Lin = { inputs: string[]; fps: string[]; by: string; recipe: Record<string, unknown>; at: string };
  const cap = async (content: string, at: number) => (await one<{ r: Cap }>(`SELECT upsert_thought($1::text, $2::jsonb, $3::vector) AS r`, [content, JSON.stringify({ metadata: { source: "mcp" }, actor: ACTOR, embedding_model: MODEL }), unit(at)])).r;
  const rowOf = async (id: string) => one<Row>(`SELECT content, derived_from, supersedes::text AS supersedes, metadata, embedding IS NULL AS novec, embedding_model AS label FROM thoughts WHERE id = $1::uuid`, [id]);
  const secOf = async (id: string) => one<Sec>(`SELECT id::text AS id, origin, locked, body_md, heading, display_order, evidence_thought_ids::text[] AS evidence, generation_source AS source, pending_body_md AS pending, pending_evidence_thought_ids::text[] AS pending_evidence, pending_evidence_fingerprints AS pending_fps, pending_generation_source AS pending_source, pending_at::text AS pending_at, updated_by FROM page_sections WHERE id = $1::uuid`, [id]);
  const revsOf = async (id: string) => q<Rev>(`SELECT seq::int AS seq, body_md, heading, display_order, origin, actor, created_at::text AS at FROM page_section_revisions WHERE section_id = $1::uuid ORDER BY seq`, [id]);
  const linOf = async (id: string) => one<Lin>(`SELECT input_ids::text[] AS inputs, input_fingerprints AS fps, produced_by AS by, recipe, produced_at::text AS at FROM derivations WHERE artifact_kind = 'section' AND artifact_id = $1::uuid`, [id]);
  const eventsOf = async (id: string) => q<{ action: string; c: boolean; d: boolean }>(`SELECT action, diff ? 'content' AS c, diff ? 'derived_from' AS d FROM thought_audit WHERE thought_id = $1::uuid ORDER BY seq`, [id]);
  const render = async (id: string, at: string | null = null) => (await one<{ r: string | null }>(`SELECT render_page($1::uuid, $2::timestamptz) AS r`, [id, at])).r;
  // A write at the mark's own instant would read as at or before it (PGlite's
  // millisecond clock gave one, the build's run-it), so the mark waits for the
  // clock to move before the next write.
  const now = async () => { const t = (await one<{ t: string }>(`SELECT clock_timestamp()::text AS t`)).t; await new Promise((r) => setTimeout(r, 5)); return t; };
  const count = async (sql: string, params: unknown[] = []) => Number((await one<{ c: number }>(sql, params)).c);
  const page = async (slug: string, title: string, kind = "topic", meta: Record<string, unknown> = {}, actor: string | null = null, sup: string | null = null) =>
    (await one<{ r: R }>(`SELECT upsert_page($1, $2, $3, $4::jsonb, $5, $6::uuid) AS r`, [slug, title, kind, JSON.stringify(meta), actor, sup])).r;
  type W = { heading?: string | null; source?: unknown; evidence?: string[] | null; order?: number | null; actor?: string | null };
  const writeSql = `SELECT write_page_section($1::uuid, $2, $3, $4, $5, $6::jsonb, $7::uuid[], $8::int, $9) AS r`;
  const wargs = (p: string, key: string, body: string | null, origin: string, o: W = {}) => [p, key, body, origin, o.heading ?? null, o.source === undefined ? "{}" : JSON.stringify(o.source), o.evidence ?? null, o.order ?? null, o.actor ?? null];
  const write = async (p: string, key: string, body: string | null, origin: string, o: W = {}) => (await one<{ r: R }>(writeSql, wargs(p, key, body, origin, o))).r;
  const writeRefused = (p: string, key: string, body: string | null, origin: string, o: W = {}) => refused(writeSql, wargs(p, key, body, origin, o));
  const accept = async (id: string, actor: string | null = null) => (await one<{ r: R }>(`SELECT accept_page_section($1::uuid, $2) AS r`, [id, actor])).r;
  const release = async (id: string, actor: string | null = null) => (await one<{ r: R }>(`SELECT release_page_section($1::uuid, $2) AS r`, [id, actor])).r;
  const reject = async (id: string, actor: string | null = null) => (await one<{ r: R }>(`SELECT reject_page_section($1::uuid, $2) AS r`, [id, actor])).r;
  const lock = async (id: string, locked: boolean | null, actor: string | null = null) => (await one<{ r: R }>(`SELECT lock_page_section($1::uuid, $2::boolean, $3) AS r`, [id, locked, actor])).r;
  const del = async (id: string, actor: string | null = null) => (await one<{ r: R & { section_key?: string } }>(`SELECT delete_page_section($1::uuid, $2) AS r`, [id, actor])).r;

  await restoreShipped("upsert_thought", "update_thought", "ob1_record_derivation");
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM derivations`);
  await db.exec(`DELETE FROM ob1_agents`);
  await db.exec(`SELECT set_agent_kind('op-key', 'operator')`);
  // The session's envelope, as a server sets it before a write: the page
  // thought's stamp comes from it (050), never from p_actor. Reset at the end.
  await db.exec(`SELECT set_config('ob1.actor', '${JSON.stringify(ACTOR)}', false)`);

  // The shape.
  const pcols = (await q<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'pages' ORDER BY ordinal_position`)).map((c) => c.c).join(",");
  assert(pcols === "id,slug,title,page_kind,status,metadata,created_at,updated_at,created_by,updated_by", `pages' ten columns (${pcols})`);
  const scols = (await q<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'page_sections' ORDER BY ordinal_position`)).map((c) => c.c).join(",");
  assert(scols === "id,page_id,section_key,heading,display_order,origin,locked,body_md,generation_source,evidence_thought_ids,pending_body_md,pending_at,pending_generation_source,pending_evidence_thought_ids,pending_evidence_fingerprints,created_at,updated_at,created_by,updated_by", `page_sections' nineteen columns, the pending buffer carrying its own evidence, the evidence's fingerprints and recipe (${scols})`);
  const rcols = (await q<{ c: string; ident: string }>(`SELECT column_name AS c, is_identity AS ident FROM information_schema.columns WHERE table_name = 'page_section_revisions' ORDER BY ordinal_position`)).map((c) => `${c.c}${c.ident === "YES" ? "*" : ""}`).join(",");
  assert(rcols === "seq*,section_id,body_md,heading,display_order,origin,actor,created_at", `page_section_revisions' eight columns — everything the render reads — under an identity seq (${rcols})`);
  const fks = (await q<{ d: string; t: string }>(`SELECT pg_get_constraintdef(c.oid) AS d, c.conrelid::regclass::text AS t FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid::regclass::text IN ('pages', 'page_sections', 'page_section_revisions') ORDER BY t`)).map((x) => `${x.t}: ${x.d}`);
  assert(fks.length === 3 && fks.some((f) => /^pages: FOREIGN KEY \(id\) REFERENCES thoughts\(id\) ON DELETE CASCADE/.test(f)) && fks.some((f) => /^page_sections: .*REFERENCES pages\(id\) ON DELETE CASCADE/.test(f)) && fks.some((f) => /^page_section_revisions: .*REFERENCES page_sections\(id\) ON DELETE CASCADE/.test(f)),
    `a page's id IS its thought's (cascade), the sections the page's, the revisions the section's (${fks.join(" | ")})`);
  const kindCheck = (await one<{ d: string }>(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'derivations_artifact_kind_check'`)).d;
  assert(/'section'/.test(kindCheck) && /'chunks'/.test(kindCheck) && /'metadata'/.test(kindCheck), `061's kind CHECK admits the sixth kind, section, beside the five (${kindCheck})`);
  const RD = "ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)";
  assert((await functionsNamed("ob1_record_derivation")) === 1 && /'section'/.test(await src(RD)) && /ON CONFLICT \(artifact_kind, artifact_id, produced_by\) DO UPDATE/.test(await src(RD)),
    "ob1_record_derivation — 061's body, one form, the section kind admitted (and since 084 the relation kind, since 111 the subject kind, since the settled parts' file the part kind), the upsert kept");
  for (const fn of ["upsert_page", "write_page_section", "accept_page_section", "reject_page_section", "release_page_section", "lock_page_section", "delete_page_section", "render_page", "page_sections_as_of", "ob1_render_page_thought", "ob1_page_actor", "ob1_page_lock", "ob1_page_evidence", "ob1_page_recipe", "page_section_revisions_refuse_mutation", "ob1_drop_section_derivations"]) assert((await functionsNamed(fn)) === 1, `one ${fn}`);
  const immutableDef = (await one<{ d: string }>(`SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname = 'page_section_revisions_immutable'`))?.d ?? "";
  assert(/BEFORE (UPDATE OR DELETE|DELETE OR UPDATE) ON (public\.)?page_section_revisions FOR EACH ROW/.test(immutableDef), `the revisions' row trigger refuses UPDATE and DELETE (${immutableDef})`);
  assert(/NOT EXISTS \(SELECT 1 FROM page_sections WHERE id = OLD\.section_id\)/.test(await src("page_section_revisions_refuse_mutation()")) && /FOR NO KEY UPDATE/.test(await src("ob1_page_lock(uuid, text)")) && /pg_advisory_xact_lock\(hashtext\('ob1:supersession-review'\)\)/.test(await src("upsert_page(text, text, text, jsonb, text, uuid)")) && [await src("write_page_section(uuid, text, text, text, text, jsonb, uuid[], integer, text)"), await src("accept_page_section(uuid, text)"), await src("reject_page_section(uuid, text)"), await src("release_page_section(uuid, text)"), await src("lock_page_section(uuid, boolean, text)"), await src("delete_page_section(uuid, text)")].every((b) => /ob1_page_lock\(/.test(b)) && /FROM thoughts WHERE id = v_id FOR NO KEY UPDATE/.test(await src("upsert_page(text, text, text, jsonb, text, uuid)")),
    "the DELETE refusal reads whether the section stands (a cascade passes), every section writer takes ob1_page_lock — the thought FOR NO KEY UPDATE, then the page — upsert_page takes the same two by hand (a page gone while it waited is the create path), and takes 029's supersession lock before any row");
  assert(/ob1:page-regen-guard/.test(await src("write_page_section(uuid, text, text, text, text, jsonb, uuid[], integer, text)")) && /ob1:page-render/.test(await src("render_page(uuid, timestamptz)")) && /ob1:derivation-recorded-with-its-artifact/.test(await src("accept_page_section(uuid, text)")),
    "the sentinels stand where the readers look: the guard in write_page_section, the render in render_page, 061's in accept_page_section");
  const trig = (await q<{ t: string }>(`SELECT tgname AS t FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('page_sections'::regclass, 'page_section_revisions'::regclass) ORDER BY 1`)).map((x) => x.t).join();
  assert(trig === "page_section_revisions_immutable,page_section_revisions_immutable_truncate,page_sections_drop_derivations", `the three triggers: the revisions' two refusals, the sections' lineage drop (${trig})`);
  const kindMsg = await refused(`SELECT ob1_record_derivation('bogus', gen_random_uuid(), ARRAY[gen_random_uuid()], ARRAY['f'], 'p', '{"deterministic": true}'::jsonb)`);
  assert(/chunks, entities, proposal, vector, metadata, section, relation, subject or part, got 'bogus'/.test(kindMsg), `the writer's refusal names the nine kinds — 084 added relation, 111 subject, the settled parts' file part (${kindMsg.slice(0, 120)})`);
  const chk = (await q<{ n: string; d: string }>(`SELECT conname AS n, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = 'derivations'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%artifact_kind%'`));
  assert(chk.length === 1 && chk[0].n === "derivations_artifact_kind_check" && !/NOT VALID/.test(chk[0].d), `one CHECK on artifact_kind stands, validated (${chk.map((c) => c.n).join()})`);

  // The evidence, and the page: a thought, its render its content.
  const e1 = await cap("evidence one: the deploy runs at 02:00", 1);
  const e2 = await cap("evidence two: the rollback is one command", 2);
  const e3 = await cap("evidence three: the pager is silent after", 3);
  const p = await page("runbook", "Deploy runbook", "topic", { team: "ops" }, "alice");
  assert(p.created === true && typeof p.page_id === "string", `upsert_page creates the page (${JSON.stringify(p)})`);
  const P = p.page_id!;
  let t = await rowOf(P);
  assert(t.content === "# Deploy runbook" && t.derived_from === null && t.novec === true && t.label === null && !("type" in t.metadata) && t.metadata.source === "pages" && t.metadata.slug === "runbook" && t.metadata.page_kind === "topic" && t.metadata.actor_kind === "operator" && t.metadata.actor_name === "op-key",
    `the page IS a thought: the title line as content, no vector, the store's metadata (source, slug, kind — no type: the extractor's key is not the store's), 050's stamp from the session's envelope and not from p_actor (${JSON.stringify(t)})`);
  const prow = await one<{ slug: string; kind: string; status: string; meta: Record<string, unknown>; by: string }>(`SELECT slug, page_kind AS kind, status, metadata AS meta, created_by AS by FROM pages WHERE id = $1::uuid`, [P]);
  assert(prow.slug === "runbook" && prow.kind === "topic" && prow.status === "active" && prow.meta.team === "ops" && prow.by === "alice", `…and the page row: slug, kind, active, metadata, the name p_actor gave (${JSON.stringify(prow)})`);
  // 003's one text, one row — for a page too, by name rather than by a merge:
  // an empty page's render is its title line, which this page holds now.
  const twinTitle = await refused(`SELECT upsert_page('runbook-2', 'Deploy runbook')`);
  assert(new RegExp(`another thought \\(${P}\\) holds this page's exact text \\('# Deploy runbook'\\)`).test(twinTitle) && (await count(`SELECT count(*)::int AS c FROM pages`)) === 1,
    `a second empty page with this page's title is refused by name, naming this page's thought, and leaves no page behind (${twinTitle.slice(0, 100)})`);

  // THE ASSERTION THE STORE EXISTS FOR, first: a generated section, a human's
  // edit, the machine's regeneration — the human's text byte-identical after.
  const T0 = await now();
  const s = await write(P, "steps", "Run the deploy at 02:00.", "generated", { heading: "Steps", source: { model: "stub", prompt_hash: "sha256:00" }, evidence: [e1.id, e2.id], order: 10, actor: "gen-bot" });
  assert(s.action === "created", `a generated section is created (${JSON.stringify(s)})`);
  const S = s.section_id!;
  const T1 = await now();
  const HUMAN = "Run the deploy at 02:00 — but page Sam first.\n\nNever on a Friday.";
  const h = await write(P, "steps", HUMAN, "manual", { actor: "alice" });
  let sec = await secOf(S);
  assert(h.action === "updated" && sec.origin === "manual" && sec.body_md === HUMAN && sec.evidence.join() === [e1.id, e2.id].join() && sec.updated_by === "alice" && JSON.stringify(sec.source) === "{}", `a manual write takes ownership, keeps the evidence it did not re-cite and empties the recipe — the text is no longer a machine's (${JSON.stringify([h, sec.origin, sec.evidence.length, sec.source])})`);
  const T2 = await now();
  const renderBefore = await render(P), thoughtBefore = (await rowOf(P)).content, eventsBefore = (await eventsOf(P)).length, revsBefore = (await revsOf(S)).length;
  const regen = await write(P, "steps", "MACHINE REWRITE, version 3.", "generated", { source: { model: "stub", prompt_hash: "sha256:03" }, evidence: [e3.id] });
  sec = await secOf(S);
  assert(regen.action === "pending" && sec.body_md === HUMAN && Buffer.from(sec.body_md, "utf8").equals(Buffer.from(HUMAN, "utf8")) && sec.origin === "manual",
    `THE REGEN GUARD: the machine's write onto the human-owned section parks — the live body is the human's, byte for byte (${JSON.stringify(regen)})`);
  assert(sec.pending === "MACHINE REWRITE, version 3." && sec.pending_evidence?.join() === e3.id && sec.pending_fps?.join() === e3.fingerprint && sec.pending_source?.prompt_hash === "sha256:03" && sec.pending_source?.deterministic === false && sec.pending_at !== null && sec.evidence.join() === [e1.id, e2.id].join() && sec.updated_by === "alice",
    "…the draft parked with the evidence, its fingerprints as generated from, and the recipe IT was made from, the live evidence untouched and updated_by still the live text's writer");
  assert((await render(P)) === renderBefore && (await rowOf(P)).content === thoughtBefore && (await eventsOf(P)).length === eventsBefore && (await revsOf(S)).length === revsBefore && (await linOf(S)) === undefined,
    "…and nothing else moved: the render, the page thought, its log, the revisions, the lineage (a human's body has none)");
  // locked is the other spelling of human-owned.
  const r = await write(P, "rollback", "One command.", "generated", { evidence: [e2.id], order: 20 });
  const lk = await lock(r.section_id!, true, "alice");
  const rl = await write(P, "rollback", "TWO commands.", "generated", { evidence: [e2.id] });
  assert(r.action === "created" && lk.action === "locked" && (await lock(r.section_id!, true)).action === "unchanged" && (await revsOf(r.section_id!)).length === 2 && (await revsOf(r.section_id!))[1].origin === "generated" && rl.action === "pending" && (await secOf(r.section_id!)).body_md === "One command." && (await secOf(r.section_id!)).origin === "generated", "lock_page_section locks it (a revision under its origin; a second lock is unchanged), and a locked section is human-owned whatever its origin says: the generated write parks");
  assert(/lock_page_section: locked must be true or false/.test(await refused(`SELECT lock_page_section($1::uuid, NULL::boolean)`, [r.section_id])), "a NULL lock is refused by name");
  const rm = await write(P, "rollback", "One command, by hand.", "manual", { actor: "alice" });
  const rsec = await secOf(r.section_id!);
  assert(rm.action === "updated" && rsec.origin === "manual" && rsec.locked === true && rsec.pending === null && rsec.pending_evidence === null && rsec.body_md === "One command, by hand.", "a manual write onto it takes ownership and clears the parked draft — the live text is the newest word");
  const T3 = await now();

  // The render, and the page thought as its projection.
  const R2 = `# Deploy runbook\n\n## Steps\n\n${HUMAN}\n\nOne command, by hand.`;
  t = await rowOf(P);
  assert((await render(P)) === R2 && t.content === R2, `the render: the title, then the sections by order — a heading where there is one — joined by blank lines; the thought's content is exactly it (${JSON.stringify(t.content)})`);
  assert(JSON.stringify(t.derived_from) === JSON.stringify([e1.id, e2.id].sort()), `the thought's derived_from is the sorted union of the live sections' evidence (${JSON.stringify(t.derived_from)})`);
  const fd = (await q<{ id: string }>(`SELECT id FROM find_derivatives($1::uuid)`, [e1.id])).map((x) => x.id);
  const tp = await q<{ id: string; depth: number }>(`SELECT thought_id AS id, depth FROM trace_provenance($1::uuid)`, [P]);
  assert(fd.join() === P && tp.length === 3 && tp.filter((x) => x.depth === 1).map((x) => x.id).sort().join() === [e1.id, e2.id].sort().join(), "025's readers read the page unchanged: find_derivatives from an evidence thought finds it, trace_provenance from it reaches the evidence");
  const ev = await eventsOf(P);
  assert(ev.length === 5 && ev[0].action === "capture" && ev.slice(1).every((e) => e.action === "update" && e.c) && ev[1].d === true, `every render is an event in the page thought's log: the capture and four updates carrying the content, the first with the derived_from (${JSON.stringify(ev)})`);
  assert((await count(`SELECT count(*)::int AS c FROM thoughts WHERE id = $1::uuid AND (embedding IS NULL OR embedding_model IS DISTINCT FROM $2)`, [P, MODEL])) === 1, "the page thought is in reembed.ts's pool — no vector, 021's rule for an edit without one");

  // Accept: the draft promoted, the section still the human's, the lineage
  // recorded at the fingerprints the draft was generated from — the evidence
  // moved meanwhile, and the row must not name the new text (cold read, first
  // review pass: the fingerprints were read at accept time).
  const e3moved = (await one<{ r: { ok: boolean } }>(`SELECT update_thought($1::uuid, 'evidence three: the pager is silent after, and the on-call knows', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) AS r`, [e3.id])).r;
  const e3now = (await one<{ f: string }>(`SELECT content_fingerprint AS f FROM thoughts WHERE id = $1::uuid`, [e3.id])).f;
  assert(e3moved.ok === true && e3now !== e3.fingerprint, "the evidence's text moved between the park and the accept");
  const acc = await accept(S, "alice");
  sec = await secOf(S);
  let lin = await linOf(S);
  assert(acc.action === "accepted" && sec.body_md === "MACHINE REWRITE, version 3." && sec.origin === "manual" && sec.evidence.join() === e3.id && sec.source.prompt_hash === "sha256:03" && sec.pending === null && sec.pending_evidence === null && sec.pending_source === null && sec.pending_at === null,
    `accept promotes the draft — body, evidence, recipe — clears the buffer and keeps the section human-owned (${JSON.stringify([acc, sec.origin, sec.evidence])})`);
  assert(lin !== undefined && lin.inputs.join() === e3.id && lin.fps.join() === e3.fingerprint && lin.fps.join() !== e3now && lin.by === "write_page_section" && lin.recipe.deterministic === false && lin.recipe.model === "stub" && lin.recipe.prompt_hash === "sha256:03" && JSON.stringify(sec.source) === JSON.stringify(lin.recipe),
    `…and records the accepted body's lineage at the fingerprint the draft was generated from — not the evidence's text now — the recipe with deterministic false, the same recipe on the section (${JSON.stringify(lin)})`);
  const revs = await revsOf(S);
  assert(revs.map((x) => `${x.origin}/${x.actor}`).join() === "generated/gen-bot,manual/alice,generated/alice" && revs[2].body_md === "MACHINE REWRITE, version 3." && revs.every((x) => x.heading === "Steps" && x.display_order === 10),
    `three revisions — the machine's, the human's, the accepted draft under the accepter's name and the machine's origin — each carrying heading and order (${revs.map((x) => `${x.origin}/${x.actor}`).join()})`);
  assert((await accept(S)).action === "no_pending" && (await revsOf(S)).length === 3, "a second accept is no_pending and writes nothing");
  // A draft that says what the live text says is unchanged, and withdraws an
  // older draft still parked; a named reject discards one without a revision.
  const park4 = await write(P, "steps", "MACHINE REWRITE, version 4 draft.", "generated", { source: { model: "stub" }, evidence: [e3.id] });
  const same0 = await write(P, "steps", "MACHINE REWRITE, version 3.", "generated", { source: { model: "stub" }, evidence: [e3.id] });
  assert(park4.action === "pending" && same0.action === "unchanged" && (await secOf(S)).pending === null && (await revsOf(S)).length === 3, `a machine's draft that says what the live text says is unchanged, nothing parked, and the older draft it had parked is withdrawn (${JSON.stringify([park4, same0])})`);
  const park5 = await write(P, "steps", "MACHINE REWRITE, version 5 draft.", "generated", { source: { model: "stub" }, evidence: [e3.id] });
  const rej = await reject(S, "alice");
  const afterRej = await secOf(S);
  assert(park5.action === "pending" && rej.action === "rejected" && afterRej.pending === null && afterRej.pending_evidence === null && afterRej.body_md === "MACHINE REWRITE, version 3." && afterRej.updated_by === "alice" && (await revsOf(S)).length === 3 && (await linOf(S)) !== undefined && (await reject(S)).action === "no_pending",
    `reject_page_section discards the draft and nothing else — no revision, the live text, its lineage; a second reject is no_pending (${JSON.stringify(rej)})`);
  const R3 = `# Deploy runbook\n\n## Steps\n\nMACHINE REWRITE, version 3.\n\nOne command, by hand.`;
  t = await rowOf(P);
  assert(t.content === R3 && JSON.stringify(t.derived_from) === JSON.stringify([e2.id, e3.id].sort()), "the page thought follows: the accepted text in the render, the evidence union moved");
  const T4 = await now();

  // Any prior state, byte for byte, from the revisions.
  assert((await render(P, T0)) === "# Deploy runbook" && (await render(P, T1)) === "# Deploy runbook\n\n## Steps\n\nRun the deploy at 02:00." && (await render(P, T2)) === `# Deploy runbook\n\n## Steps\n\n${HUMAN}` && (await render(P, T3)) === R2 && (await render(P, T4)) === R3 && (await render(P, T4)) === (await render(P)),
    "render_page(page, at) reconstructs every prior state — before the first section, the machine's first text, the human's edit, the second section, the accepted draft — and the latest is the live render");
  const asOf = await q<{ key: string; origin: string; actor: string; body: string }>(`SELECT section_key AS key, origin, actor, body_md AS body FROM page_sections_as_of($1::uuid, $2::timestamptz) ORDER BY 1`, [P, T2]);
  assert(asOf.length === 1 && asOf[0].key === "steps" && asOf[0].origin === "manual" && asOf[0].actor === "alice" && asOf[0].body === HUMAN, `page_sections_as_of at the human's edit: one section, the human's origin and name (${JSON.stringify(asOf)})`);
  // At a revision's OWN created_at the reconstruction includes it — the
  // boundary is `<=` (run-it, first review pass: the marks above sleep past
  // the clock, so `<` had no tooth).
  const revsSoFar = await revsOf(S);
  assert((await render(P, revsSoFar[0].at)) === "# Deploy runbook\n\n## Steps\n\nRun the deploy at 02:00." && (await render(P, revsSoFar[1].at)) === `# Deploy runbook\n\n## Steps\n\n${HUMAN}`,
    "at a revision's own created_at the render includes that revision");
  // Heading and order are versioned too: a move of either is a revision and
  // reconstructs; the machine's text, recipe and lineage row stay (only a body
  // move makes the text a human's).
  const mv = await write(P, "steps", "MACHINE REWRITE, version 3.", "manual", { heading: "Steps (revised)", order: 5, actor: "alice" });
  assert(mv.action === "updated" && (await revsOf(S)).length === 4 && (await render(P)) === `# Deploy runbook\n\n## Steps (revised)\n\nMACHINE REWRITE, version 3.\n\nOne command, by hand.` && (await render(P, T4)) === R3,
    "a heading or order move alone is a revision and the render moves with it; the state before it still reconstructs");
  assert((await linOf(S)) !== undefined && (await secOf(S)).source.prompt_hash === "sha256:03", "…and leaves the machine's lineage row and recipe: the text is still its");
  // A heading is cleared with '' and left alone with NULL.
  const hc = await write(P, "rollback", "One command, by hand.", "manual", { heading: "Rollback", actor: "alice" });
  assert(hc.action === "updated" && (await secOf(r.section_id!)).heading === "Rollback" && /## Rollback/.test((await render(P)) ?? ""), "a heading set on a section without one");
  const hk = await write(P, "rollback", "One command, by hand.", "manual", { actor: "alice" });
  const hx = await write(P, "rollback", "One command, by hand.", "manual", { heading: "", actor: "alice" });
  assert(hk.action === "updated" && hx.action === "updated" && (await secOf(r.section_id!)).heading === null && !/## Rollback/.test((await render(P)) ?? "") && (await revsOf(r.section_id!)).length === 5,
    "…NULL leaves it (no revision), '' clears it (a revision), and the render follows");

  // Release: back to the machine, recorded; the next generated write refreshes in place.
  const evBeforeRelease = (await eventsOf(P)).length;
  const rel = await release(S, "alice");
  sec = await secOf(S);
  const revsAfterRelease = await revsOf(S);
  assert(rel.action === "released" && sec.origin === "generated" && revsAfterRelease.length === 5 && revsAfterRelease[4].origin === "generated" && revsAfterRelease[4].body_md === sec.body_md && (await eventsOf(P)).length === evBeforeRelease,
    `release hands the section back, the move recorded as a revision under the body as it stands, the render unmoved (${JSON.stringify(rel)})`);
  assert((await release(S)).action === "already_generated" && (await revsOf(S)).length === 5, "a second release is already_generated and writes nothing");
  const linBefore = (await linOf(S))!.at;
  const g4 = await write(P, "steps", "Generated, version 4.", "generated", { source: { model: "stub", prompt_hash: "sha256:04" }, evidence: [e1.id, e3.id] });
  lin = await linOf(S);
  assert(g4.action === "updated" && (await secOf(S)).body_md === "Generated, version 4." && lin!.inputs.join() === [e1.id, e3.id].join() && lin!.recipe.prompt_hash === "sha256:04" && lin!.at > linBefore, "…and the machine's next write refreshes it in place, re-recording the lineage under the new evidence and recipe");
  // An identical regeneration moves nothing (061's rule for a re-capture).
  const before4 = { revs: (await revsOf(S)).length, ev: (await eventsOf(P)).length, at: lin!.at };
  const same = await write(P, "steps", "Generated, version 4.", "generated", { source: { model: "stub", prompt_hash: "sha256:04" }, evidence: [e1.id, e3.id] });
  assert(same.action === "updated" && (await revsOf(S)).length === before4.revs && (await eventsOf(P)).length === before4.ev && (await linOf(S))!.at === before4.at, "an identical regeneration is updated and moves nothing — no revision, no event, no produced_at");
  // …unless the row is missing: preflight's remedy for a section without its
  // lineage row is to regenerate it, so an identical regeneration records the
  // row then (walkthrough, second review pass: it recorded nothing).
  await db.query(`DELETE FROM derivations WHERE artifact_kind = 'section' AND artifact_id = $1::uuid`, [S]);
  const again = await write(P, "steps", "Generated, version 4.", "generated", { source: { model: "stub", prompt_hash: "sha256:04" }, evidence: [e1.id, e3.id] });
  assert(again.action === "updated" && (await linOf(S)) !== undefined && (await linOf(S))!.inputs.join() === [e1.id, e3.id].join() && (await revsOf(S)).length === before4.revs, "…and an identical regeneration of a section that lost its row records the row and nothing else");
  const dd = await write(P, "steps", "Generated, version 5.", "generated", { evidence: [e1.id, e1.id, e3.id, e1.id] });
  assert(dd.action === "updated" && (await secOf(S)).evidence.join() === [e1.id, e3.id].join() && (await linOf(S))!.inputs.length === 2 && (await linOf(S))!.recipe.declared === false, "duplicate evidence ids are one input each, the first occurrence's order kept; a write with no recipe is marked undeclared");
  // An ownership move alone — a manual write of the very body the machine wrote —
  // is a revision, and leaves the machine's row and recipe: the text is still its.
  const ownBefore = (await revsOf(S)).length;
  const own = await write(P, "steps", "Generated, version 5.", "manual", { actor: "alice" });
  assert(own.action === "updated" && (await revsOf(S)).length === ownBefore + 1 && (await revsOf(S))[ownBefore].origin === "manual" && (await secOf(S)).origin === "manual" && (await linOf(S)) !== undefined && (await secOf(S)).source.declared === false,
    "a manual write of the machine's own text takes ownership as a revision and keeps its lineage row and recipe");

  // Refusals, each by name.
  const refusals: [string, string][] = [
    [await writeRefused(P, "steps", "x", "machine"), "origin must be manual or generated, got 'machine'"],
    [await writeRefused(P, "  ", "x", "generated", { evidence: [e1.id] }), "section_key is required"],
    [await writeRefused("00000000-0000-4000-8000-000000000064", "k", "x", "generated", { evidence: [e1.id] }), "no page 00000000-0000-4000-8000-000000000064"],
    [await writeRefused(P, "steps", "x", "generated"), "a generated section names the thoughts it was derived from"],
    [await writeRefused(P, "steps", "x", "generated", { evidence: [] }), "a generated section names the thoughts it was derived from"],
    [await writeRefused(P, "steps", "x", "generated", { evidence: [e1.id, "00000000-0000-4000-8000-000000000009"] }), "evidence thought 00000000-0000-4000-8000-000000000009 does not exist"],
    [await writeRefused(P, "steps", "x", "generated", { evidence: [e1.id], source: [1] }), "generation_source must be a JSON object, got array"],
    [await refused(`SELECT upsert_page(' ', 'T')`), "slug is required"],
    [await refused(`SELECT upsert_page('s', '')`), "title is required"],
    [await refused(`SELECT upsert_page('s', 'T', 'blog')`), "page_kind must be topic, entity, autobiography or custom, got 'blog'"],
    [await refused(`SELECT upsert_page('s', 'T', 'topic', '[]'::jsonb)`), "metadata must be a JSON object, got array"],
    [await refused(`SELECT upsert_page('s', 'T', 'topic', '{}'::jsonb, NULL, '00000000-0000-4000-8000-000000000009'::uuid)`), "supersedes names no thought (00000000-0000-4000-8000-000000000009)"],
    [await refused(`SELECT upsert_page('runbook', 'Deploy runbook', 'topic', '{}'::jsonb, NULL, $1::uuid)`, [P]), `page ${P}: supersedes ${P} is refused — WOULD_CYCLE`],
    [await refused(`SELECT accept_page_section('00000000-0000-4000-8000-000000000009'::uuid)`), "accept_page_section: no section"],
    [await refused(`SELECT release_page_section('00000000-0000-4000-8000-000000000009'::uuid)`), "release_page_section: no section"],
    [await refused(`SELECT lock_page_section('00000000-0000-4000-8000-000000000009'::uuid, true)`), "lock_page_section: no section"],
    [await refused(`SELECT delete_page_section('00000000-0000-4000-8000-000000000009'::uuid)`), "delete_page_section: no section"],
    [await writeRefused(P, "steps", "x", "generated", { evidence: [e1.id, P] }), `a page is not its own evidence (${P} names the page)`],
    [await writeRefused(P, "steps", "x", "generated", { evidence: [e1.id], source: { deterministic: "yes" } }), "generation_source.deterministic must be a boolean, got string"],
    [await writeRefused(P, "steps", "x", "manual", { source: { deterministic: 1 } }), "generation_source.deterministic must be a boolean, got number"],
    [await writeRefused(P, "steps", "x", "manual", { heading: "two\nlines" }), "heading is one line"],
    [await refused(`SELECT upsert_page('has space', 'T')`), "slug holds whitespace ('has space')"],
    [await refused(`SELECT upsert_page('nl', E'two\nlines')`), "title is one line"],
    [await refused(`SELECT reject_page_section('00000000-0000-4000-8000-000000000009'::uuid)`), "reject_page_section: no section"],
    [await refused(`SELECT ob1_render_page_thought($1::uuid)`, [e1.id]), `ob1_render_page_thought: no page ${e1.id}`],
  ];
  const missed = refusals.filter(([m, want]) => !m.includes(want)).map(([m, want]) => `${want} ← ${m.slice(0, 80)}`);
  assert(missed.length === 0, `twenty-five refusals, each by name (${missed.join("; ") || "all named"})`);
  assert((await rowOf(e1.id)).derived_from === null && (await rowOf(e1.id)).content === "evidence one: the deploy runs at 02:00", "…and the repair door refused an evidence thought's id without touching it");
  assert((await count(`SELECT count(*)::int AS c FROM pages`)) === 1 && (await count(`SELECT count(*)::int AS c FROM thoughts WHERE metadata->>'source' = 'pages'`)) === 1, "…and none of them left a page or a page thought behind");
  // …and a full page by its render, through update_thought's DUPLICATE_CONTENT.
  const p2 = await page("runbook-copy", "Deploy runbook copy");
  await write(p2.page_id!, "steps", "Generated, version 5.", "generated", { heading: "Steps (revised)", evidence: [e1.id], order: 5 });
  await write(p2.page_id!, "rollback", "One command, by hand.", "manual", { order: 20 });
  const twinRender = await refused(`SELECT upsert_page('runbook-copy', 'Deploy runbook')`);
  assert(new RegExp(`page ${p2.page_id}: another thought \\(${P}\\) holds this page's exact text`).test(twinRender) && (await rowOf(p2.page_id!)).content.startsWith("# Deploy runbook copy"),
    `a page whose render another page's thought holds is refused by name, and the page stands as it was (${twinRender.slice(0, 110)})`);

  // Supersedes: the pointer on the thought, the superseded page archived.
  const p3 = await page("runbook-v2", "Deploy runbook, second edition", "topic", {}, "alice", P);
  assert(p3.created === true && (await rowOf(p3.page_id!)).supersedes === P && (await one<{ s: string }>(`SELECT status AS s FROM pages WHERE id = $1::uuid`, [P])).s === "archived", "a page created with supersedes carries 025's pointer on its thought, and the superseded page is archived");
  const evBeforeTitle = (await eventsOf(P)).length;
  const up = await page("runbook", "Deploy runbook (archived)", "entity", { owner: "alice" });
  const prow2 = await one<{ kind: string; meta: Record<string, unknown>; title: string }>(`SELECT page_kind AS kind, metadata AS meta, title FROM pages WHERE id = $1::uuid`, [P]);
  assert(up.created === false && prow2.title === "Deploy runbook (archived)" && prow2.kind === "topic" && prow2.meta.team === "ops" && prow2.meta.owner === "alice" && (await rowOf(P)).content.startsWith("# Deploy runbook (archived)\n\n") && (await eventsOf(P)).length === evBeforeTitle + 1,
    "upsert_page on an existing slug moves the title (one event, the render following), merges the metadata and keeps the kind");
  // Append-only, for the owner too.
  const upd = await refused(`UPDATE page_section_revisions SET body_md = 'rewritten' WHERE section_id = $1::uuid`, [S]);
  const dl0 = await refused(`DELETE FROM page_section_revisions WHERE section_id = $1::uuid`, [S]);
  const tr = await refused(`TRUNCATE page_section_revisions`);
  assert(/page_section_revisions is append-only: UPDATE is not permitted/.test(upd) && /page_section_revisions is append-only: DELETE is not permitted/.test(dl0) && /page_section_revisions is append-only: TRUNCATE is not permitted/.test(tr) && /DROP TRIGGER page_section_revisions_immutable_truncate/.test(tr), `the revisions refuse UPDATE, a hand DELETE and TRUNCATE by trigger, for the owner too (${upd.slice(0, 60)} | ${dl0.slice(0, 60)} | ${tr.slice(0, 60)})`);
  // …and a DELETE issued from inside another trigger, which a rule reading the
  // trigger depth let through as a cascade (run-it, second review pass; the
  // tooth from the third): the section stands, so the revision stays.
  await db.exec(`CREATE TABLE ob1_test_history_eater (id int); CREATE OR REPLACE FUNCTION ob1_test_eat_history() RETURNS trigger LANGUAGE plpgsql AS $t$ BEGIN DELETE FROM page_section_revisions WHERE section_id = '${S}'::uuid; RETURN NULL; END $t$; CREATE TRIGGER eat AFTER INSERT ON ob1_test_history_eater FOR EACH ROW EXECUTE FUNCTION ob1_test_eat_history()`);
  const eaten = await refused(`INSERT INTO ob1_test_history_eater VALUES (1)`);
  assert(/page_section_revisions is append-only: DELETE is not permitted/.test(eaten) && (await revsOf(S)).length > 0, `a DELETE from inside another trigger is refused too — the rule reads whether the section stands, not the trigger depth (${eaten.slice(0, 70)})`);
  await db.exec(`DROP TRIGGER eat ON ob1_test_history_eater; DROP FUNCTION ob1_test_eat_history(); DROP TABLE ob1_test_history_eater`);
  // delete_page_section: the section, its revisions (the cascade the trigger
  // allows because the section row is gone) and its lineage go, the render follows.
  const rlEvBefore = (await eventsOf(P)).length;
  const dsec = await del(r.section_id!, "alice");
  assert(dsec.action === "deleted" && dsec.section_key === "rollback" && (await count(`SELECT count(*)::int AS c FROM page_sections WHERE id = $1::uuid`, [r.section_id])) === 0 && (await count(`SELECT count(*)::int AS c FROM page_section_revisions WHERE section_id = $1::uuid`, [r.section_id])) === 0 && !/One command, by hand\./.test((await rowOf(P)).content) && (await rowOf(P)).content === (await render(P)) && (await eventsOf(P)).length === rlEvBefore + 1,
    `delete_page_section removes the section and its revisions (the cascade passes the trigger), and the page thought follows in one event (${JSON.stringify(dsec)})`);

  // The pages grant group.
  const ROLE = "ob1_test_pages";
  await db.exec(`CREATE ROLE ${ROLE} NOLOGIN`);
  for (const st of [`GRANT USAGE ON SCHEMA public TO ${ROLE}`, ...grantStatements(ROLE, { groups: ["capture", "server", "pages"] })]) await db.exec(st);
  type Tx = { query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>; exec: (sql: string) => Promise<unknown> };
  const asRole = async (body: (tx: Tx) => Promise<void>): Promise<{ code: string; message: string }> => {
    try {
      await db.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ${ROLE}`); await tx.exec(`SELECT set_config('ob1.actor', '${JSON.stringify(ACTOR)}', true)`); await body(tx as unknown as Tx); });
      return { code: "", message: "" };
    } catch (e) { return { code: String((e as { code?: string }).code ?? "?"), message: (e as Error).message.split("\n")[0] }; }
  };
  const granted = await asRole(async (tx) => {
    const g = (await tx.query<{ r: R }>(`SELECT upsert_page('granted', 'Granted page', 'topic', '{}'::jsonb, 'role') AS r`)).rows[0].r;
    const w = (await tx.query<{ r: R }>(writeSql, wargs(g.page_id!, "one", "By the role.", "generated", { evidence: [e1.id] }))).rows[0].r;
    await tx.query(`SELECT write_page_section($1::uuid, 'one', 'By hand.', 'manual')`, [g.page_id]);
    const parked = (await tx.query<{ r: R }>(writeSql, wargs(g.page_id!, "one", "Parked.", "generated", { evidence: [e1.id] }))).rows[0].r;
    const acc2 = (await tx.query<{ r: R }>(`SELECT accept_page_section($1::uuid) AS r`, [w.section_id])).rows[0].r;
    const rel2 = (await tx.query<{ r: R }>(`SELECT release_page_section($1::uuid) AS r`, [w.section_id])).rows[0].r;
    if (g.created !== true || w.action !== "created" || parked.action !== "pending" || acc2.action !== "accepted" || rel2.action !== "released") throw new Error(`unexpected ${JSON.stringify([g, w, parked, acc2, rel2])}`);
  });
  assert(granted.code === "", `a role granted capture, server and pages creates a page, writes a section, edits it by hand, parks a draft, accepts and releases (${granted.message.slice(0, 120)})`);
  const identity = await asRole(async (tx) => { await tx.query(`INSERT INTO page_section_revisions DEFAULT VALUES`); });
  assert(identity.code === "23502", `…an INSERT into the revisions gets past privileges to the NOT NULL columns — the identity seq needs no sequence grant (${identity.code}: ${identity.message.slice(0, 80)})`);
  const rewrite = await asRole(async (tx) => { await tx.query(`UPDATE page_section_revisions SET body_md = '' WHERE false`); });
  const delRev = await asRole(async (tx) => { await tx.query(`DELETE FROM page_section_revisions WHERE false`); });
  const delSec = await asRole(async (tx) => {
    const g = (await tx.query<{ r: R }>(`SELECT upsert_page('granted-2', 'Granted page two', 'topic', '{}'::jsonb, 'role') AS r`)).rows[0].r;
    const w = (await tx.query<{ r: R }>(writeSql, wargs(g.page_id!, "gone", "To be removed.", "generated", { evidence: [e1.id] }))).rows[0].r;
    const d = (await tx.query<{ r: R }>(`SELECT delete_page_section($1::uuid) AS r`, [w.section_id])).rows[0].r;
    if (d.action !== "deleted") throw new Error(`unexpected ${JSON.stringify(d)}`);
  });
  assert(rewrite.code === "42501" && delRev.code === "42501" && delSec.code === "", `…and may neither UPDATE nor DELETE the revisions (the group withholds both), while delete_page_section runs as it — DELETE on page_sections is the group's (${rewrite.code}, ${delRev.code}, ${delSec.message.slice(0, 80) || "deleted"})`);
  await db.exec(`REVOKE ALL ON pages, page_sections, page_section_revisions FROM ${ROLE}`);
  const without = await asRole(async (tx) => { await tx.query(`SELECT upsert_page('ungranted', 'Ungranted page')`); });
  assert(without.code === "42501" && /permission denied for table pages/.test(without.message), `without the pages group the same role is refused naming the table (${without.message.slice(0, 80)})`);
  await db.exec(`DROP OWNED BY ${ROLE}; DROP ROLE ${ROLE}`);

  // delete_thought: the page, its sections, their revisions and lineage go with the thought; the tombstone holds the render.
  const lastRender = (await rowOf(P)).content;
  const dl = (await one<{ r: { ok: boolean } }>(`SELECT delete_thought($1::uuid, $2::jsonb) AS r`, [P, JSON.stringify(ACTOR)])).r;
  const left = await one<{ p: number; s: number; r: number; d: number }>(`SELECT (SELECT count(*) FROM pages WHERE id = $1::uuid)::int AS p, (SELECT count(*) FROM page_sections WHERE page_id = $1::uuid)::int AS s, (SELECT count(*) FROM page_section_revisions WHERE section_id = $2::uuid)::int AS r, (SELECT count(*) FROM derivations WHERE artifact_kind = 'section' AND artifact_id = $2::uuid)::int AS d`, [P, S]);
  const tomb = await one<{ prev: string }>(`SELECT diff->>'previous_content' AS prev FROM thought_audit WHERE thought_id = $1::uuid AND action = 'delete'`, [P]);
  assert(dl.ok === true && Number(left.p) === 0 && Number(left.s) === 0 && Number(left.r) === 0 && Number(left.d) === 0 && tomb.prev === lastRender, "delete_thought takes the page, its sections, their revisions (the cascade passes the trigger that refuses a hand DELETE) and the sections' lineage; the tombstone holds the last render");
  assert((await rowOf(p3.page_id!)).supersedes === null, "…and the successor's pointer is cleared, as 025 has it (ON DELETE SET NULL)");
  // A re-apply moves nothing — and drops only the kind CHECK it replaces: a
  // CHECK of someone else's that mentions the column stands (run-it, second
  // review pass: a LIKE on the column name took two such; the tooth from the third).
  const pagesBefore = await count(`SELECT count(*)::int AS c FROM pages`), revsAll = await count(`SELECT count(*)::int AS c FROM page_section_revisions`);
  await db.exec(`ALTER TABLE derivations ADD CONSTRAINT ob1_test_foreign_kind CHECK (artifact_kind <> 'never')`);
  await reapply("064");
  const kindChecks = (await q<{ n: string }>(`SELECT conname AS n FROM pg_constraint WHERE conrelid = 'derivations'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%artifact_kind%' ORDER BY 1`)).map((x) => x.n).join();
  assert((await count(`SELECT count(*)::int AS c FROM pages`)) === pagesBefore && (await count(`SELECT count(*)::int AS c FROM page_section_revisions`)) === revsAll && (await functionsNamed("write_page_section")) === 1 && kindChecks === "derivations_artifact_kind_check,ob1_test_foreign_kind", `re-applying 064 moves no row and no function, and drops only its own kind CHECK — a foreign CHECK on the column stands (${kindChecks})`);
  await db.exec(`ALTER TABLE derivations DROP CONSTRAINT ob1_test_foreign_kind`);
  await db.exec(`SELECT set_config('ob1.actor', '', false)`);
  await db.exec(`DELETE FROM thoughts`);
  await db.exec(`DELETE FROM derivations`);
}

await partEnds(db, import.meta);
