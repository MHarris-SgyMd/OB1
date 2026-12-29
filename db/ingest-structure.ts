/**
 * ingest-structure.ts — the structure beside a row, written as migration 053
 * records it (SMD-1867): the canonical (thought_sources), the links as a set
 * (`link` facets) and the structured mentions (record_thought_entities under
 * `source:<system>`).
 *
 * Its own module, importing bun and the contract alone, because two writers
 * share it: db/ingest-records.ts (which also imports evals/ and scripts/ for
 * its fork, commit and corpus sources) and db/sync-linear.ts, which runs in
 * deploy/compose.yaml's board-sync container with db/ and server-portable/
 * mounted and NOTHING ELSE (SMD-1985 moved env.ts and linear-api.ts under db/
 * for that reason). An import of ingest-records.ts from the sync would have
 * pulled evals/ and scripts/ into the container's module graph and failed at
 * load (third review pass); sync-linear.ts's self-check holds its import
 * closure to the two mounted directories so it cannot happen again.
 */

import type { SQL } from "bun";
import { createHash } from "node:crypto";
import type { Identity, Ingested, Link } from "./ingest-contract.ts";
import { structuredRecipe } from "../server-portable/lineage.ts";
import type { SupportRecordInput } from "../server-portable/support.ts";
import { normaliseUpstreamsWrite, upstreamsCounted, upstreamsUnavailable } from "../server-portable/upstreams.ts";

/**
 * A part's support record (SMD-3896 PR 3, docs/support-records.md): a ticket's dated section rests on the ticket's
 * row alone — derived_from it, in set 1, coverage complete, no recipe (no model wrote the section). Both of a part's
 * writers send it, the board sync and the importer, after the part's own write and never inside it: record_support
 * takes the supersession advisory lock before the rows, the reverse of a thought write's order. The same record again
 * writes nothing.
 */
export const partSupport = (parentId: string): SupportRecordInput => ({ entries: [{ source_id: parentId, relation: "derived_from", set: 1 }], coverage: "complete" });

/**
 * A record's identity as migration 139's ledger keeps it (SMD-1723): the
 * sha256 of the identity, hex — as forget_thought writes it, from
 * thought_sources, and as the text's fingerprints are kept.
 */
export function identityHash(identity: string): string {
  return createHash("sha256").update(identity, "utf8").digest("hex");
}

/**
 * The records of `system` the brain forgot (forget_thought, migration 139),
 * as identityHash values: the whole record is forgotten, so a sync or an
 * ingest leaves it out until a row stands at that identity again (reinstated).
 * Empty on a brain before 139.
 */
export async function readForgottenIdentities(sql: SQL, system: string): Promise<Set<string>> {
  const [r] = (await sql`SELECT to_regclass('thought_forgotten') IS NOT NULL AS has`) as { has: boolean }[];
  if (!r?.has) return new Set();
  const rows = (await sql`SELECT DISTINCT f.evidence->'source'->>'identity_sha256' AS h FROM thought_forgotten f
                           WHERE f.evidence->'source'->>'system' = ${system} AND f.evidence->'source'->>'identity_sha256' IS NOT NULL`) as { h: string }[];
  return new Set(rows.map((x) => x.h));
}

/** What a record that came through an adapter carries beside its row: the canonical, the links, the relations it does not speak for (`keepLinks`) and the structured mentions. */
export type Structure = Pick<Ingested, "identity" | "canonical" | "links" | "mentions" | "keepLinks">;

/** A run's name for thought_sources.ingest_run — the tool and the moment it started. */
export function runName(tool: string, at: Date = new Date()): string {
  return `${tool}@${at.toISOString()}`;
}

/**
 * The counts one structure write reports. `upstream`: what became of the thought's verified import entry (SMD-3895 PR
 * 2, migration 189), as upstreamsCounted words it (`written`, `unchanged`, `refused <code>`, `not written <reason>`);
 * absent on a brain before 189.
 */
export type StructureResult = { canonical: string; links: { added: number; closed: number; kept: number; dropped: number }; mentions: number; upstream?: string };

/** record_thought_source refused: another thought holds the (system, identity). */
export class IdentityHeld extends Error {
  constructor(public readonly identity: Identity, public readonly thoughtId: string, public readonly heldBy: string) {
    super(`${identity.system} ${identity.key} is held by thought ${heldBy}; not written on ${thoughtId}`);
    this.name = "IdentityHeld";
  }
}

/**
 * The structure beside a row, as 053 records it: the canonical
 * (record_thought_source — unchanged when it stands), the links as a set
 * (record_source_links — the same set twice writes nothing, a link the source
 * no longer states is closed, but for a relation the record names in
 * `keepLinks`: the row's active links of it join the set, counted `kept` with
 * the links the record states) and the structured mentions
 * (record_thought_entities under `source:<system>`, confidence 1, replacing
 * only that key's rows — the resolution rule). Runs on the caller's
 * connection or transaction. db/sync-linear.ts calls it on the head row it
 * has just written, with `take`: a ticket's head row moves when an older
 * paste becomes the chain's head, and the identity follows it (the old
 * holder's links closed, its structured mentions removed). Without `take`, an
 * identity another thought holds is thrown as IdentityHeld: two thoughts
 * claiming one source item is the caller's to resolve.
 *
 * A record with `keepLinks` is a partial view of its item (SMD-5218: a Linear
 * dump built before the issue's children were fetched): the links of those
 * relations are read from the identity's holder before anything moves, so a
 * `take` keeps them on the new head. `keepCanonical`, the caller's word that
 * the record is no newer than the row (upsertRecord's `unchanged` for such a
 * view), leaves a canonical this thought already holds as it stands: an older
 * view is not written over the one that read the whole item (review pass 3:
 * such a dump replaced the canonical with one that had no children, and the
 * census never re-read it). Whether a view is older is the caller's to say:
 * a partial view can be the newer one.
 */
export async function recordStructure(sql: SQL, thoughtId: string, s: Structure, run: string, opts: { take?: boolean; keepCanonical?: boolean } = {}): Promise<StructureResult> {
  const partial = (s.keepLinks?.length ?? 0) > 0;
  const holder = partial ? ((await sql`SELECT source_thought(${s.identity.system}, ${s.identity.key})::text AS h`) as { h: string | null }[])[0]?.h ?? null : null;
  // A relation the record does not speak for: the holder's active links of it join the set, so the set-write keeps
  // them rather than close them.
  const kept = partial
    ? ((await sql`SELECT f.payload->>'relation' AS relation, f.payload->>'target' AS target FROM thought_facets f
         WHERE f.thought_id = ${holder ?? thoughtId}::uuid AND f.kind = 'link' AND f.valid_until IS NULL
           AND f.payload->>'system' = ${s.identity.system} AND f.payload->>'relation' = ANY (${sql.array(s.keepLinks!, "TEXT")}::text[])`) as Link[])
    : [];
  // The canonical left where the caller says the record is no newer and this thought already holds one: 053's own row,
  // not source_thought, which resolves a Linear key through the row's metadata.issue claim before any canonical exists.
  const hasCanonical = opts.keepCanonical === true
    && ((await sql`SELECT 1 FROM thought_sources WHERE thought_id = ${thoughtId}::uuid AND system = ${s.identity.system} AND identity = ${s.identity.key}`) as unknown[]).length > 0;
  const [src] = hasCanonical
    ? [{ r: { ok: true, outcome: "unchanged" } as { ok: boolean; outcome?: string; error?: string; held_by?: string } }]
    : (await sql`SELECT record_thought_source(${thoughtId}::uuid, ${s.identity.system}, ${s.identity.key}, ${s.canonical.form}, ${s.canonical.mediaType}, ${run}, ${opts.take === true}) AS r`) as { r: { ok: boolean; outcome?: string; error?: string; held_by?: string } }[];
  // IDENTITY_HELD is IdentityHeld whether or not the holder could be named —
  // a race's winner can be gone by the re-read; the refusal is the fact, the
  // name is detail (fourth review pass).
  if (!src.r.ok && src.r.error === "IDENTITY_HELD") throw new IdentityHeld(s.identity, thoughtId, src.r.held_by ?? "unknown");
  if (!src.r.ok) throw new Error(`record_thought_source(${s.identity.system} ${s.identity.key}) on ${thoughtId}: ${src.r.error}`);
  const links = kept.length ? [...s.links, ...kept.filter((k) => !s.links.some((l) => l.relation === k.relation && l.target === k.target))] : s.links;
  // The JSON goes over as TEXT and is cast in SQL: a JS string bound straight
  // to a `::jsonb` parameter is serialised as a JSON string — the function saw
  // `"[…]"`, a string, not an array (test-live, first review pass; db/README.md
  // "The double-encoding trap"). A JS array bound directly would be a Postgres
  // array literal, not JSON.
  const [lnk] = (await sql`SELECT record_source_links(${thoughtId}::uuid, ${s.identity.system}, ${JSON.stringify(links)}::text::jsonb) AS r`) as { r: { ok: boolean; added: number; closed: number; kept: number; dropped: number; error?: string } }[];
  if (!lnk.r.ok) throw new Error(`record_source_links on ${thoughtId}: ${lnk.r.error}`);
  const entities = s.mentions.map((m) => ({ name: m.name, type: m.type, confidence: 1 }));
  // 061: a structured pass's recipe — the source's own structure, no model,
  // deterministic — recorded with its rows (SMD-1731).
  const [ent] = (await sql`SELECT record_thought_entities(${thoughtId}::uuid, ${`source:${s.identity.system}`}, ${JSON.stringify(entities)}::text::jsonb, '[]'::jsonb, NULL, NULL, ${structuredRecipe(s.identity.system)}::jsonb) AS r`) as { r: { ok: boolean; mentions?: number; error?: string } }[];
  if (!ent.r.ok) throw new Error(`record_thought_entities(source:${s.identity.system}) on ${thoughtId}: ${ent.r.error}`);
  const upstream = await recordImportUpstream(sql, thoughtId);
  return { canonical: src.r.outcome ?? "unchanged", links: { added: lnk.r.added, closed: lnk.r.closed, kept: lnk.r.kept, dropped: lnk.r.dropped }, mentions: ent.r.mentions ?? 0, ...(upstream !== undefined ? { upstream } : {}) };
}

/**
 * The thought's own import as a verified upstream entry (SMD-3895 PR 2, migration 189; the maintainer, 2026-12-29):
 * written from the thought_sources row just recorded, its ref `<system>:<identity>` and its version the canonical's
 * hash, so 189 sets it verified. The writer is the transaction's actor (ob1.actor, as the caller set it), whose set on
 * the thought it replaces: a canonical that moved closes the entry for the old hash. Under a savepoint on a
 * transaction, so a write that raises (a role without the grant) leaves the row, the canonical, the links and the
 * mentions standing, and is said in the result instead. Undefined on a brain before 189.
 */
async function recordImportUpstream(sql: SQL, thoughtId: string): Promise<string | undefined> {
  const [has] = (await sql`SELECT to_regprocedure('record_thought_upstreams(uuid, jsonb)') IS NOT NULL AS ok`) as { ok: boolean }[];
  if (!has?.ok) return undefined;
  const write = async (q: SQL) => (await q`
    SELECT record_thought_upstreams(${thoughtId}::uuid, jsonb_build_array(jsonb_build_object('kind', 'import', 'ref', s.system || ':' || s.identity, 'version', s.canonical_hash))) AS r
      FROM thought_sources s WHERE s.thought_id = ${thoughtId}::uuid`) as { r: unknown }[];
  try {
    const tx = sql as SQL & { savepoint?: (f: (sp: SQL) => Promise<unknown>) => Promise<unknown> };
    const rows = (typeof tx.savepoint === "function" ? await tx.savepoint(write) : await write(sql)) as { r: unknown }[];
    // The thought holds no source row (none recorded for it): nothing to say.
    if (rows.length === 0) return undefined;
    return upstreamsCounted(normaliseUpstreamsWrite(rows[0]?.r, "record_thought_upstreams"));
  } catch (e) {
    return upstreamsCounted(upstreamsUnavailable(e));
  }
}
