// The entity graph, read (SMD-2993 PR 1): the `thought_entities` and `entity` operations over migration 016's tables
// (ob1_entities, thought_entities, ob1_entity_edges), with 162's mention role. `entity` reads by id alone since PR 1b;
// the listing (`list_entities`) and the counts (`entity_counts`) are PR 2's, over migration 170's two indexes; the
// bounded path between two entities (`entity_path`) is PR 3's.
//
// A thought's side: the entities it mentions, the most confident mention first. An entity's side: the entity, by its
// id, the thoughts that mention it, newest first, and its neighbours by relation, the most supported first. Both read
// today's tables; nothing they return is a table's shape, so a graph store (SMD-2758) can answer it later. A superseded thought is labelled (`supersededBy`), never left out — the
// default-read rule (SMD-2011) — and its evidence counts in a neighbour's support. An entity's name, and a thought's
// title, ride the text alone: render.ts's value carries ids, types, roles, numbers, times and pass keys.

import { ListCursorRefused, UUID_RE, type EntityCounts, type EntityNeighbour, type EntityPathLink, type EntityPathStop, type EntityRecord } from "../store.ts";
import { MENTION_TYPES } from "../mentions.ts";
import type { Principal } from "../auth.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import { entitiesCursor, entityCursor, parseEntitiesCursor, parseEntityCursor, parseThoughtEntitiesCursor, thoughtEntitiesCursor, type EntityListOrder } from "./list-cursor.ts";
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

export async function entity(ctx: Ctx, _principal: Principal, { id, role, extraction_key, after, limit, neighbours }: Input<"entity">): Promise<Outcome<EntityResult>> {
  // By id alone (PR 1b, the maintainer's, 2026-12-14): a name is the listing's to look up, which names each entity under
  // it with its id, one per type, so a name under two types is listed, not guessed.
  const asked = id.trim(), lower = asked.toLowerCase();
  if (!UUID_RE.test(lower)) return refuse({ code: "ENTITY_NOT_FOUND", retryable: false, id: asked });
  const cur = after === undefined ? undefined : parseEntityCursor(after);
  if (cur === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "shape" });
  const store = await ctx.store();
  const [found] = await store.findEntities({ id: lower });
  if (!found) return refuse({ code: "ENTITY_NOT_FOUND", retryable: false, id: lower });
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

/** An entity as the listing shows it: the entity, and how many mentions it has under the listing's role and pass. */
export type EntityListed = EntityRecord & { mentions: number };
/**
 * The `list_entities` read (SMD-2993 PR 2): the selection read under (the name asked, or null, and how many entities it
 * stands for before the minimum, `nameMatched`, null without a name; the type, role and pass, each null for none; the
 * minimum mention count as applied; the order), the page, the cursor past it (null at the end, and always for a name),
 * and whether the page stopped short of `limit` with more to read (`partial`: the walk of the most recently seen reads
 * a bounded number of entities a call).
 */
export type EntityListResult = {
  name: string | null; nameMatched: number | null; type: string | null; role: string | null; extractionKey: string | null; minMentions: number; order: EntityListOrder;
  entities: EntityListed[]; cursor: string | null; partial: boolean;
};
/** The `entity_counts` read (SMD-2993 PR 2): the selection read under, and the counts by type, by role and in all. */
export type EntityCountsResult = { type: string | null; role: string | null; extractionKey: string | null } & EntityCounts;

export async function listEntities(ctx: Ctx, _principal: Principal, { name, type, role, extraction_key, min_mentions, order, after, limit }: Input<"list_entities">): Promise<Outcome<EntityListResult>> {
  const cur = after === undefined ? undefined : parseEntitiesCursor(after);
  if (cur === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "shape" });
  const typeAsked = type ?? null, roleAsked = role ?? null, keyAsked = extraction_key ?? null;
  // The most mentioned are counted from the mentions, so they are the entities with one: a minimum of 0 is 1 there. A
  // name's entities are each counted, so its minimum stands as asked, in either order (review pass 1).
  const minMentions = order === "mentions" && name === undefined ? Math.max(1, min_mentions) : min_mentions;
  // A name's entities come whole, with no cursor; a cursor read under another selection would page this one from a
  // place in another order.
  if (cur && (name !== undefined || cur.order !== order || cur.type !== typeAsked || cur.role !== roleAsked || cur.extractionKey !== keyAsked || cur.minMentions !== minMentions)) {
    return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "filters" });
  }
  const store = await ctx.store();
  // By name: the entities it stands for as the writer resolves it (record_thought_entities: the entity a human merged
  // the name into before one whose own name it is), one a type — a name under two types lists both, never a guess.
  const ids = name === undefined ? undefined : (await store.findEntities({ name, ...(type !== undefined ? { type } : {}) })).map((e) => e.id);
  let page;
  try {
    page = await store.listEntities({
      types: type === undefined ? null : [type], ...(ids !== undefined ? { ids } : {}),
      ...(role !== undefined ? { role } : {}), ...(extraction_key !== undefined ? { extractionKey: extraction_key } : {}),
      minMentions, order, limit: ids !== undefined ? MENTION_TYPES.length : limit + 1, ...(cur ? { after: { at: cur.at, n: cur.n, id: cur.id } } : {}),
    });
  } catch (e) {
    if (e instanceof ListCursorRefused) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: after ?? "", reason: "shape" });
    throw e;
  }
  const rows = ids !== undefined ? page.rows : page.rows.slice(0, limit);
  const more = ids === undefined && page.rows.length > limit, last = rows[rows.length - 1];
  const at = more && last ? last.position : ids === undefined ? page.next : null;
  return ok({
    name: name ?? null, nameMatched: ids === undefined ? null : ids.length, type: typeAsked, role: roleAsked, extractionKey: keyAsked, minMentions, order,
    entities: rows.map(({ position: _p, ...e }) => e),
    cursor: at ? entitiesCursor({ order, type: typeAsked, role: roleAsked, extractionKey: keyAsked, minMentions, ...at }) : null,
    // Short of the page with a place to go on from: the walk's bound reached, not the listing's end.
    partial: !more && at !== null && rows.length < limit,
  });
}

export async function entityCounts(ctx: Ctx, _principal: Principal, { type, role, extraction_key }: Input<"entity_counts">): Promise<Outcome<EntityCountsResult>> {
  const store = await ctx.store();
  const counts = await store.entityCounts({ types: type === undefined ? null : [type], ...(role !== undefined ? { role } : {}), ...(extraction_key !== undefined ? { extractionKey: extraction_key } : {}) });
  return ok({ type: type ?? null, role: role ?? null, extractionKey: extraction_key ?? null, ...counts });
}

/**
 * The `entity_path` read (SMD-2993 PR 3): the two entities asked and the hop cap; `found` with the path's entities in order
 * and a link a hop (`hops` their count), `none` when no path of `maxHops` or fewer stands (`capReached` true when the cap
 * ended the search, false when an end's entities ran out, so none stands at any length; null for another outcome),
 * `bound` when the search's next step would read past its budget of edge rows (a path may still exist; `stoppedAt` says
 * where, each end's side), `changed` when
 * the graph moved under it twice; and how many edge rows it read, both attempts' when it searched again.
 */
export type EntityPathResult = {
  from: string; to: string; maxHops: number; outcome: "found" | "none" | "bound" | "changed"; hops: number | null;
  capReached: boolean | null; stoppedAt: EntityPathStop | null; entities: EntityRecord[]; links: EntityPathLink[]; read: number;
};

export async function entityPath(ctx: Ctx, _principal: Principal, { from, to, max_hops }: Input<"entity_path">): Promise<Outcome<EntityPathResult>> {
  // By id alone, as the entity read: an id that is no uuid names no entity, said before the store is asked.
  const ends = [from.trim(), to.trim()];
  const notUuid = ends.find((x) => !UUID_RE.test(x.toLowerCase()));
  if (notUuid !== undefined) return refuse({ code: "ENTITY_NOT_FOUND", retryable: false, id: notUuid });
  const [a, b] = ends.map((x) => x.toLowerCase());
  const store = await ctx.store();
  const path = await store.entityPath(a, b, max_hops);
  if (path.missing.length) return refuse({ code: "ENTITY_NOT_FOUND", retryable: false, id: path.missing[0].toLowerCase() });
  return ok({
    from: a, to: b, maxHops: max_hops, outcome: path.outcome, hops: path.outcome === "found" ? path.links.length : null,
    capReached: path.outcome === "none" ? path.capReached : null, stoppedAt: path.outcome === "bound" ? path.stoppedAt : null, entities: path.entities, links: path.links, read: path.read,
  });
}
