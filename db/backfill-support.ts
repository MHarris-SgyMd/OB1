#!/usr/bin/env bun
/**
 * backfill-support.ts — a support record for each derived thought that has none, at the versions its sources had
 * when it named them (SMD-5645 PR 3).
 *
 * A thought known only through `derived_from` is listed, not judged, and `thought_impact` lists it loose: it can't
 * say which version the thought rests on (docs/support-records.md, row 9). Since SMD-5645 PR 1 the server writes a
 * new capture's record from `derived_from_versions`, and the session hook sends it since 1.16.0 (PR 2). This writes
 * one for each thought captured before: the maintainer's backfill (2026-12-22), which every such thought gets,
 * board-sync's dated sections included (the maintainer, 2026-12-23: board-sync replaces a section's with its own
 * shape, set 1 and coverage complete, when it next visits the ticket).
 *
 *   bun db/backfill-support.ts --url "$DATABASE_URL" --dry-run    # counts what it would write; writes nothing
 *   bun db/backfill-support.ts --url "$DATABASE_URL"              # writes them
 *   bun db/backfill-support.ts --url … --thought <id> --list      # one thought, its record written and shown
 *
 * The record (decision C): every source in no set (182), relation derived_from, coverage unknown, as the server's
 * own record of a capture's versions. Its sources are the ones `thought_support_entries` lists for the thought (its
 * `derived_from`, and since 181 a source a forget stripped from it), so the record lists what the thought's reads
 * listed before it. It marks itself backfilled: the recipe {model "backfill", prompt_version "backfill-support/1"},
 * and the writer `backfill-support`, stamped as record_support stamps a writer (117's ob1_actor_maker).
 *
 * Each source's version is the one that stood when the thought named it, read from `thought_audit`: the event
 * that last added the source to the thought's `derived_from` (its capture, or an edit) gives a place in the log's
 * order, the one a fold replays (ob1_thought_events_in_order: seq since 055's recorded boundary, the time and then
 * seq before it); the first event after it that moved the source's text or key says what stood before it (the
 * fingerprint it records, else that of the text it records: decision D's fall-back to the event's own content);
 * with none, the source's version now. The record's own fingerprint is the thought's version at the last of those
 * places, read the same way, so a thought edited since reads `thought_moved`. A thought is left loose, through
 * its `derived_from` as before, and counted, where nothing dates a version: no event adds a source (a log not kept:
 * a thought restored without its audit, or written with the triggers off), or a forget redacted the text a version
 * would be read from (decision D). One past 200 sources is left too, as the validator caps a record.
 *
 * The record is written directly (an INSERT on thought_facets), not through record_support, which refuses a
 * source fingerprint that isn't the source's now (SOURCE_MOVED): the decided exception (SMD-5645's plan). Each
 * thought is a transaction of its own, taking record_support's advisory lock and then the thought's row (KEY
 * SHARE), and reading only whether a record stands and whether its derived_from is the one planned; one recorded
 * meanwhile, by the server or another run, is left as it is, and one whose derived_from moved is left for the next
 * run, each counted. The validator checks the shape. Running it again takes only the thoughts still without a
 * record.
 *
 * Flags:
 *   --url URL       the brain (else DATABASE_URL); it needs migration 182
 *   --dry-run       count what it would write, and write nothing
 *   --thought ID    this thought alone
 *   --limit N       write at most N records this run (default all), the first in id order; every thought is
 *                   still planned and counted, so a run in batches moves past one left loose
 *   --list          a line for each thought: the record it writes, or why it is left loose
 *
 * Exits 0 done, 1 when the brain lacks migration 182 or a record was not written (a refusal or a fault, each named,
 * the rest written), 2 for a flag it does not take.
 */
import type { SQL } from "bun";
import { commandLine } from "./cli.ts";
import { databaseUrl, openSql } from "./connect.ts";

const cli = commandLine("backfill-support.ts", { url: "one", "dry-run": "none", thought: "one", limit: "one", list: "none" },
  { note: "it reads DATABASE_URL when --url is absent" });
const url = databaseUrl(cli.value("url"));
const dryRun = cli.has("dry-run");
const list = cli.has("list");
const limit = cli.int("limit", { absent: 0, min: 1, max: 10_000_000 });
const one = cli.value("thought")?.trim().toLowerCase() ?? null;
if (one !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(one)) {
  console.error("--thought names a thought by its id (a UUID)");
  process.exit(2);
}

/** The writer's envelope: 117's maker reads it, as record_support's stamp does. */
const ACTOR = { name: "backfill-support", via: "backfill-support" } as const;
/** The record's mark: written by this backfill, from the log, not by a writer that read the sources (the ticket's "a recipe naming the backfill"). */
const RECIPE = { model: "backfill", prompt_version: "backfill-support/1" } as const;
/** 173's cap on a record's entries. */
const ENTRIES_MAX = 200;

type Row = { thought: string; source_id: string; added: string | null; source_fp: string | null; source_now: string | null; thought_fp: string | null; derived: string | null };
type Loose = "no_event" | "undatable" | "too_many";
/** A source dated at its version now (`current`), at one before it (`earlier`), or one that no longer stands (`gone`: deleted or forgotten since). */
type Dated = "current" | "earlier" | "gone";
type Plan = { thought: string; entries: { source_id: string; source_fingerprint: string; dated: Dated }[]; fingerprint: string; derived: string | null } | { thought: string; loose: Loose };

/**
 * Each thought's sources and their versions, as one query: the thoughts `thought_support_entries` lists through
 * derived_from (a thought with a standing record is listed through the record: 173's rule), `only` alone where
 * given. The log is read in its own order, the one a fold replays: `ob1_thought_events_in_order` (060; its body now
 * 162's) over the thought and its sources, by
 * seq since 055's recorded boundary (`ob1_config.audit_seq_exact_since`, when 050 began numbering rows in the order
 * they were written) and by time and then seq before it (review pass 2: pass 1 derived the boundary itself, from the
 * ledger, where the brain records it once). `added` is the place, in that order, of the thought's last event that
 * added the source to its derived_from; `source_fp` the version that stood there; `source_now` the source's version
 * now (null for one no longer standing); `thought_fp` the thought's own version at its last `added`; `derived` its
 * derived_from as read, which the write compares. A null `added` or version is one nothing dates.
 */
async function planRows(q: SQL, only: string | null): Promise<Row[]> {
  return await q`
    WITH s AS (
      SELECT DISTINCT e.thought_id AS thought, e.source_id
        FROM thought_support_entries e
       WHERE e.origin = 'derived_from' AND (${only}::uuid IS NULL OR e.thought_id = ${only}::uuid)),
    -- An empty list, never NULL: given NULL the order reads the whole log (review pass 3, a run with nothing to do).
    ids AS (SELECT COALESCE(array_agg(DISTINCT x.id), '{}') AS ids FROM (SELECT s.thought AS id FROM s UNION SELECT s.source_id FROM s) x),
    -- The events of these thoughts and their sources, in the log's order (ordinality), in one call so one order holds
    -- across them all (review pass 2: a call a thought took 27 ms each), each read once: the sources it adds
    -- to its derived_from (a capture's, or an edit's after and not its before), and, for an event that moved a text
    -- or a key (an edit, or the delete), the version that stood before it.
    ev AS (
      -- Only what is read below, never a whole diff's texts (review pass 3: every event's content, carried for each
      -- thought and source, filled the materialised rows).
      SELECT e.thought_id, e.ordinality AS ord, e.action, e.diff->'derived_from' AS df,
             e.action = 'delete' OR (e.action = 'update' AND (e.diff ? 'content' OR e.diff ? 'content_fingerprint')) AS moved,
             CASE WHEN e.action = 'update'
                    THEN COALESCE(e.diff->'content_fingerprint'->>'before',
                                  CASE WHEN e.redacted_at IS NULL AND e.diff ? 'content' THEN content_fingerprint_of(e.diff->'content'->>'before') END,
                                  CASE WHEN NOT e.diff ? 'content' THEN e.diff->'content_fingerprint'->>'after' END)
                  WHEN e.action = 'delete' AND e.redacted_at IS NULL THEN content_fingerprint_of(e.diff->>'previous_content') END AS fp
        FROM ids CROSS JOIN LATERAL ob1_thought_events_in_order(ids.ids) WITH ORDINALITY e),
    adds AS (
      SELECT ev.thought_id AS owner, lower(x)::text AS source, max(ev.ord) AS ord
        FROM ev
        CROSS JOIN LATERAL jsonb_array_elements_text(
               CASE WHEN ev.action = 'capture' AND jsonb_typeof(ev.df) = 'array' THEN ev.df
                    WHEN ev.action = 'update' AND jsonb_typeof(ev.df->'after') = 'array' THEN ev.df->'after'
                    ELSE '[]'::jsonb END) x
       WHERE NOT (ev.action = 'update' AND jsonb_typeof(ev.df->'before') = 'array'
                  AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(ev.df->'before') y WHERE lower(y) = lower(x)))
       GROUP BY 1, 2),
    ad AS (
      SELECT s.thought, s.source_id, a.ord AS added
        FROM s LEFT JOIN adds a ON a.owner = s.thought AND a.source = s.source_id::text),
    last AS (SELECT ad.thought, max(ad.added) AS at FROM ad GROUP BY ad.thought),
    -- The version standing at a place in the log: the first event after it that moved the text or the key says
    -- what stood before it, and where that event can't (a forget redacted the text it would be read from) there is
    -- none, never the version now. With no such event, the version now.
    sv AS (
      SELECT DISTINCT ON (ad.thought, ad.source_id) ad.thought, ad.source_id, ev.ord, ev.fp
        FROM ad JOIN ev ON ev.thought_id = ad.source_id AND ev.moved AND ev.ord > ad.added
       ORDER BY ad.thought, ad.source_id, ev.ord),
    tv AS (
      SELECT DISTINCT ON (last.thought) last.thought, ev.ord, ev.fp
        FROM last JOIN ev ON ev.thought_id = last.thought AND ev.moved AND ev.ord > last.at
       ORDER BY last.thought, ev.ord)
    SELECT ad.thought::text AS thought, ad.source_id::text AS source_id, ad.added::text AS added,
           CASE WHEN ad.added IS NULL THEN NULL WHEN sv.ord IS NOT NULL THEN sv.fp ELSE sn.fp END AS source_fp,
           sn.fp AS source_now,
           CASE WHEN last.at IS NULL THEN NULL WHEN tv.ord IS NOT NULL THEN tv.fp ELSE tn.fp END AS thought_fp,
           tn.derived
      FROM ad
      JOIN last ON last.thought = ad.thought
      LEFT JOIN sv ON sv.thought = ad.thought AND sv.source_id = ad.source_id
      LEFT JOIN tv ON tv.thought = ad.thought
      LEFT JOIN LATERAL (SELECT COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) AS fp FROM thoughts t WHERE t.id = ad.source_id) sn ON true
      LEFT JOIN LATERAL (SELECT COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) AS fp, t.derived_from::text AS derived FROM thoughts t WHERE t.id = ad.thought) tn ON true
     ORDER BY ad.thought, ad.source_id` as Row[];
}

/** The rows of one query as each thought's plan: its record, or why it stays loose. */
function plans(rows: Row[]): Plan[] {
  const by = new Map<string, Row[]>();
  for (const r of rows) {
    const list = by.get(r.thought);
    if (list) list.push(r);
    else by.set(r.thought, [r]);
  }
  return [...by].map(([thought, rs]): Plan => {
    if (rs.length > ENTRIES_MAX) return { thought, loose: "too_many" };
    if (rs.some((r) => r.added === null)) return { thought, loose: "no_event" };
    const fingerprint = rs[0].thought_fp;
    if (!fingerprint || rs.some((r) => !r.source_fp)) return { thought, loose: "undatable" };
    return {
      thought, fingerprint, derived: rs[0].derived,
      entries: rs.map((r) => ({ source_id: r.source_id, source_fingerprint: r.source_fp!, dated: r.source_now === null ? "gone" : r.source_now === r.source_fp ? "current" : "earlier" })),
    };
  });
}

const sources = (n: number) => `${n} source${n === 1 ? "" : "s"}`;

const LOOSE_WORDS: Record<Loose, string> = {
  no_event: "no event adds a source",
  undatable: "a version nothing dates",
  too_many: `past ${ENTRIES_MAX} sources`,
};

/** The record as stored: 173's facet payload, every source in no set (182), the writer stamped from the envelope by 117's maker. */
function payloadOf(p: Extract<Plan, { entries: unknown }>, writer: unknown): Record<string, unknown> {
  return {
    entries: p.entries.map((e) => ({ source_id: e.source_id, source_fingerprint: e.source_fingerprint, relation: "derived_from", set: null })),
    coverage: "unknown",
    fingerprint: p.fingerprint,
    writer,
    recipe: RECIPE,
  };
}

type Written = "written" | "recorded" | "changed" | "gone";

/**
 * One thought's record, in a transaction of its own: record_support's advisory lock, then the thought's row (KEY
 * SHARE, as record_support takes it). Under the lock only what is cheap is read (review pass 2: the plan read again
 * here read `thought_support_entries`, whose forget branch computes every thought's pairs, 0.8 to 2 s on a large log,
 * while every writer of that lock waited): a record standing by then (the server's, another run's) is left as it is,
 * `recorded`, as is one the unique index refuses; a thought whose derived_from is not the one planned (an edit, or
 * a forget's strip, since) is `changed`, left for the next run to plan again. The versions planned stand however
 * the sources moved since: each is read at a place in the log already written. The validator's refusal raises, for
 * the caller to name.
 */
async function writeOne(sql: SQL, p: Extract<Plan, { entries: unknown }>): Promise<Written> {
  return await sql.begin(async (txn) => {
    const tx = txn as unknown as SQL;
    await tx`SELECT set_config('ob1.actor', ${JSON.stringify(ACTOR)}, true)`;
    await tx`SELECT pg_advisory_xact_lock(hashtext('ob1:supersession-review'))`;
    const [row] = (await tx`SELECT derived_from::text AS derived FROM thoughts WHERE id = ${p.thought}::uuid FOR KEY SHARE`) as { derived: string | null }[];
    if (!row) return "gone";
    const standing = (await tx`SELECT 1 FROM thought_facets WHERE thought_id = ${p.thought}::uuid AND kind = 'support' AND valid_until IS NULL AND superseded_by IS NULL`) as unknown[];
    if (standing.length) return "recorded";
    if (row.derived !== p.derived) return "changed";
    const [{ writer }] = (await tx`
      SELECT jsonb_strip_nulls(jsonb_build_object('name', m.name, 'agent_id', m.agent_id, 'kind', m.kind, 'trust', m.trust, 'scope', m.scope)) AS writer
        FROM ob1_actor_maker(NULL, 'backfill-support') m`) as { writer: unknown }[];
    try {
      await tx`SAVEPOINT backfill_record`;
      await tx`INSERT INTO thought_facets (thought_id, kind, payload) VALUES (${p.thought}::uuid, 'support', ${payloadOf(p, writer)}::jsonb)`;
    } catch (e) {
      const err = e as { errno?: string; code?: string };
      if ((err?.errno ?? err?.code) !== "23505") throw e;
      await tx`ROLLBACK TO SAVEPOINT backfill_record`;
      return "recorded";
    }
    return "written";
  });
}

const sql = openSql(url);
try {
  // 182 lets a derived_from entry sit in no set; before it the validator refuses every record this writes.
  const [{ ready }] = (await sql`
    SELECT to_regprocedure('thought_facets_validate()') IS NOT NULL
       AND position('ob1:derived-from-in-no-set' in pg_get_functiondef(to_regprocedure('thought_facets_validate()'))) > 0
       AND to_regclass('thought_support_entries') IS NOT NULL
       AND to_regprocedure('ob1_thought_events_in_order(uuid[])') IS NOT NULL AS ready`) as { ready: boolean }[];
  if (!ready) {
    console.error("backfill-support: this brain lacks migration 182 (a derived_from source in no set); apply it first (cd db && bun migrate.ts --url …)");
    process.exit(1);
  }

  const planned = plans(await planRows(sql, one));
  const toWrite = planned.filter((p): p is Extract<Plan, { entries: unknown }> => "entries" in p);
  const loose = new Map<Loose, number>();
  for (const p of planned) if ("loose" in p) loose.set(p.loose, (loose.get(p.loose) ?? 0) + 1);
  const entries = toWrite.reduce((n, p) => n + p.entries.length, 0);
  const dated = (d: Dated) => toWrite.reduce((n, p) => n + p.entries.filter((e) => e.dated === d).length, 0);
  const looseCount = planned.length - toWrite.length;
  const looseWords = (Object.keys(LOOSE_WORDS) as Loose[]).filter((k) => loose.get(k)).map((k) => `${loose.get(k)} ${LOOSE_WORDS[k]}`).join(", ");
  console.log(`${planned.length} derived thought${planned.length === 1 ? "" : "s"} with no support record: ${toWrite.length} to record (${sources(entries)}: ${dated("earlier")} at a version before the one they hold now, ${dated("gone")} no longer standing), ${looseCount} left loose${looseWords ? ` (${looseWords})` : ""}`);
  if (list) {
    for (const p of planned) {
      console.log("loose" in p
        ? `${p.thought}: left loose, ${LOOSE_WORDS[p.loose]}`
        : `${p.thought}: ${sources(p.entries.length)}, at ${p.fingerprint.slice(0, 12)}: ${p.entries.map((e) => `${e.source_id} at ${e.source_fingerprint.slice(0, 12)}${e.dated === "current" ? "" : ` (${e.dated})`}`).join(", ")}`);
    }
  }
  if (dryRun) {
    console.log("dry run: nothing written");
    process.exit(0);
  }

  // --limit bounds the records this run writes, not the thoughts it plans (review pass 1: limiting the plan took
  // the same first thoughts each run, and where those stayed loose a run in batches never moved on).
  const batch = limit ? toWrite.slice(0, limit) : toWrite;
  if (batch.length < toWrite.length) console.log(`--limit ${limit}: writing the first ${batch.length} of the ${toWrite.length}, in id order`);
  const outcome = { written: 0, recorded: 0, changed: 0, gone: 0 };
  let failed = 0;
  for (const p of batch) {
    try {
      outcome[await writeOne(sql, p)]++;
    } catch (e) {
      failed++;
      console.error(`thought ${p.thought}: not recorded: ${(e as Error)?.message ?? e}`);
    }
  }
  console.log(`recorded ${outcome.written}; by then ${outcome.recorded} had a record, ${outcome.changed} had another derived_from (left for the next run) and ${outcome.gone} were gone${failed ? `; ${failed} not recorded (named above)` : ""}`);
  process.exit(failed ? 1 : 0);
} finally {
  await sql.close();
}
