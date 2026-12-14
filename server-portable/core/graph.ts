// The entity graph, read (SMD-2993 PR 1): the `thought_entities` and `entity` operations over migration 016's tables
// (ob1_entities, thought_entities, ob1_entity_edges), with 162's mention role.
//
// A thought's side: the entities it mentions, the most confident mention first. An entity's side: the entity, found by
// id or by name (016's resolution rule, and a name a reviewer merged in), the thoughts that mention it, newest first,
// and its neighbours by relation, the most supported first. Both read today's tables; nothing they return is a table's shape, so a
// graph store (SMD-2758) can answer it later. A superseded thought is labelled (`supersededBy`), never left out — the
// default-read rule (SMD-2011) — and its evidence counts in a neighbour's support. An entity's name, and a thought's
// title, ride the text alone: render.ts's value carries ids, types, roles, numbers, times and pass keys.

import { ListCursorRefused, UUID_RE, type EntityNeighbour, type EntityRecord } from "../store.ts";
import type { Principal } from "../auth.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import { entityCursor, parseEntityCursor, parseThoughtEntitiesCursor, thoughtEntitiesCursor } from "./list-cursor.ts";
import { otherThought, type RelatedThought } from "./relations.ts";
import { TRUST, type Trust } from "./filter.ts";
import type { Input } from "./schemas.ts";

/** One entity a thought mentions, as thought_entities shows it: the entity, and the thought's mention of it. */
export type ThoughtEntityShown = { id: string; type: string; name: string; role: string | null; confidence: number; extractionKey: string; extractedAt: string | null };
/**
 * The `thought_entities` read: the thought, its trust (`ingested` for outside text, whose entities a model read from
 * it), the thought superseding it, how many entities it mentions, the page, and the cursor past it (null at the end).
 */
export type ThoughtEntitiesResult = { id: string; trust: Trust | null; supersededBy: string | null; total: number; entities: ThoughtEntityShown[]; cursor: string | null };
/** A thought that mentions the entity: the thought as a label shows another (its title, trust, time and superseding thought), and its mention. */
export type EntityThoughtShown = RelatedThought & { title: string; role: string | null; confidence: number; extractionKey: string };
/**
 * The `entity` read: the entity, the filters read under (null for none), how many thoughts mention it under them, the
 * page, the cursor past it (null at the end), and its neighbours with how many it has (null when none were asked for).
 */
export type EntityResult = {
  entity: EntityRecord; role: string | null; extractionKey: string | null;
  total: number; thoughts: EntityThoughtShown[]; cursor: string | null;
  neighbours: EntityNeighbour[]; neighboursTotal: number | null;
};

export async function thoughtEntities(ctx: Ctx, _principal: Principal, { id, after, limit }: Input<"thought_entities">): Promise<Outcome<ThoughtEntitiesResult>> {
  const asked = id.trim(), thought = asked.toLowerCase();
  if (!UUID_RE.test(thought)) return refuse({ code: "NOT_FOUND", retryable: false, id: asked });
  const cur = after === undefined ? undefined : parseThoughtEntitiesCursor(after);
  if (cur === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "shape" });
  // A cursor read under another thought would page this one from a position in another thought's order.
  if (cur && cur.thought !== thought) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "filters" });
  const store = await ctx.store();
  // One past the page says whether more follow it.
  const page = await store.thoughtEntities(thought, { limit: limit + 1, ...(cur ? { after: { confidence: cur.confidence, id: cur.id } } : {}) });
  if (!page.exists) return refuse({ code: "NOT_FOUND", retryable: false, id: thought });
  const rows = page.rows.slice(0, limit), more = page.rows.length > limit;
  const superseded = await store.supersededAmong([thought]);
  const last = rows[rows.length - 1];
  return ok({
    // The count and the page are two statements: mentions written between them can leave a count below the page.
    // Never below it, so the words never say none beside a page of them (review pass 1).
    id: thought, trust: (TRUST as readonly string[]).includes(page.trust ?? "") ? page.trust as Trust : null, supersededBy: superseded[thought] ?? null, total: Math.max(page.total, rows.length),
    entities: rows.map((r) => ({ id: r.id, type: r.type, name: r.name, role: r.role, confidence: r.confidence, extractionKey: r.extractionKey, extractedAt: r.extractedAt })),
    cursor: more && last ? thoughtEntitiesCursor({ thought, ...last.position }) : null,
  });
}

export async function entity(ctx: Ctx, _principal: Principal, { id, name, type, role, extraction_key, after, limit, neighbours }: Input<"entity">): Promise<Outcome<EntityResult>> {
  const byId = id !== undefined && id.trim() !== "", byName = name !== undefined;
  if (byId === byName) return refuse({ code: "REFUSED_ENTITY_INPUT", retryable: false, problem: "id_or_name" });
  // An id names one entity of one type already: a type beside it would be a second question, answered by nothing.
  if (byId && type !== undefined) return refuse({ code: "REFUSED_ENTITY_INPUT", retryable: false, problem: "type_needs_name" });
  const cur = after === undefined ? undefined : parseEntityCursor(after);
  if (cur === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "shape" });
  const store = await ctx.store();
  let found: EntityRecord | undefined;
  if (byId) {
    const asked = (id ?? "").trim(), lower = asked.toLowerCase();
    if (!UUID_RE.test(lower)) return refuse({ code: "ENTITY_NOT_FOUND", retryable: false, id: asked });
    [found] = await store.findEntities({ id: lower });
    if (!found) return refuse({ code: "ENTITY_NOT_FOUND", retryable: false, id: lower });
  } else {
    const hits = await store.findEntities({ name: name ?? "", ...(type !== undefined ? { type } : {}) });
    // A name under two types is two entities: the caller says which rather than the read guessing.
    if (hits.length > 1) return refuse({ code: "ENTITY_AMBIGUOUS", retryable: false, types: hits.map((h) => h.type) });
    [found] = hits;
    if (!found) return refuse({ code: "ENTITY_NOT_FOUND", retryable: false });
  }
  const roleAsked = role ?? null, keyAsked = extraction_key ?? null;
  // A cursor read under another entity or filters would page this one from a position in another order.
  if (cur && (cur.entity !== found.id || cur.role !== roleAsked || cur.extractionKey !== keyAsked)) {
    return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "filters" });
  }
  let page;
  try {
    page = await store.entityPage(found.id, {
      ...(role !== undefined ? { role } : {}), ...(extraction_key !== undefined ? { extractionKey: extraction_key } : {}),
      limit: limit + 1, ...(cur ? { after: { at: cur.at, id: cur.id } } : {}), neighbours,
    });
  } catch (e) {
    if (e instanceof ListCursorRefused) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "shape" });
    throw e;
  }
  const rows = page.thoughts.slice(0, limit), more = page.thoughts.length > limit;
  const superseded = await store.supersededAmong(rows.map((r) => r.id));
  const last = rows[rows.length - 1];
  return ok({
    entity: found, role: roleAsked, extractionKey: keyAsked, total: Math.max(page.total, rows.length),
    thoughts: rows.map((r) => ({ ...otherThought({ id: r.id, created_at: r.created_at, trust: r.trust }, superseded[r.id], r.content), role: r.role, confidence: r.confidence, extractionKey: r.extractionKey })),
    cursor: more && last ? entityCursor({ entity: found.id, role: roleAsked, extractionKey: keyAsked, ...last.position }) : null,
    neighbours: page.neighbours, neighboursTotal: page.neighboursTotal,
  });
}
