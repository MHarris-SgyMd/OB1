// list_thoughts' cursor (SMD-2995), and list_supersession_proposals' (SMD-3249),
// on their own: the core makes and reads them, and the listing's own picker in
// render.ts vouches for its cursor in structuredContent by the same rule that
// reads it (SMD-4829) — tokens, a pass key, a timestamp's text and a uuid, so no
// sentence can ride it (review pass 1: the guard took any `cursor` for a uuid and
// nulled this one, so a program reading structuredContent stopped at page one).
// A listing added here names its parser in its picker; test-server's row over
// every tool that takes an `after` fails one whose cursor does not reach the value.

import { PASS_KEY_CHARS } from "../pass-key.ts";
import { PART_STATUSES } from "../part-listing.ts";
import { PROPOSAL_STATUS_WORDS, RELATION_WORDS, UUID_RE, type FindingPosition, type ListSort, type RelationWord } from "../store.ts";
import { MENTION_ROLES, MENTION_TYPES } from "../mentions.ts";
import { isFindingKind, isFindingStatus, type FindingKind, type FindingStatus } from "../priority-kinds.ts";
import { IMPACT_DEPTH_MAX, IMPACT_KEY, IMPACT_WORK_MAX } from "../impact.ts";

/**
 * A cursor's text read back to its JSON array of `length` values, or null for anything that is not one: trimmed, at most
 * `max` base64url characters (512 but for the claims cursor's), JSON, an array of that length. Each listing's parser
 * below holds the values to its own shape (SMD-3671 PR 2: the preamble was written six times).
 */
function decodeCursor(raw: string, length: number, max = 512): unknown[] | null {
  const text = raw.trim();
  if (text.length > max || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  return Array.isArray(v) && v.length === length ? v : null;
}

/**
 * list_thoughts' cursor (SMD-2995): the sort it was made under and the place
 * the page ended, as base64url of `[sort, at, id]` — opaque to a caller, who
 * passes it back as it came. `at` is Postgres's own text of `created_at`, or
 * null for an undated row (store.ts ListPosition).
 */
export function listCursor(sort: ListSort, at: string | null, id: string): string {
  return Buffer.from(JSON.stringify([sort, at, id])).toString("base64url");
}

/**
 * A list_thoughts cursor read back, or null for anything that is not one: the
 * sort a word of the two, the id a uuid, and `at` null or timestamptz's text
 * as Postgres writes it (a date, a clock to the microsecond, an offset, a BC,
 * or ±infinity), held to a shape and a date that exists before it reaches the
 * SQL. One that still makes Postgres's cast fail — a year 0, past its range,
 * an offset past ±15:59:59 — is the store's to refuse (ListCursorRefused in
 * store.ts, review pass 1): the bounds depend on the offset.
 */
export function parseListCursor(raw: string): { sort: ListSort; at: string | null; id: string } | null {
  const v = decodeCursor(raw, 3);
  if (!v) return null;
  const [sort, at, id] = v;
  if (sort !== "newest" && sort !== "oldest") return null;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (at === null) return { sort, at: null, id: id.toLowerCase() };
  return pgStamp(at) ? { sort, at, id: id.toLowerCase() } : null;
}

/**
 * thread's cursor (SMD-3306 PR 7a-2a): the last member's position in its thread's order, as base64url of
 * `["thread", at, id]` — `at` Postgres's own text of its created_at, null undated — passed back with the key.
 */
export function threadCursor(at: string | null, id: string): string {
  return Buffer.from(JSON.stringify(["thread", at, id])).toString("base64url");
}

/** A thread cursor read back, or null for anything that is not one, held as parseListCursor holds its own. */
export function parseThreadCursor(raw: string): { at: string | null; id: string } | null {
  const v = decodeCursor(raw, 3);
  if (!v || v[0] !== "thread") return null;
  const [, at, id] = v;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (at === null) return { at: null, id: id.toLowerCase() };
  return pgStamp(at) ? { at, id: id.toLowerCase() } : null;
}

/** What a relations cursor was made under and where its page ended: the thought, the word (null for all four), and the last relation's position. */
export type RelationsCursorAt = { thought: string; relation: RelationWord | null; rank: string; at: string; id: string };

/**
 * relations' cursor (SMD-2726; SMD-3306 PR 7a-2b): the thought and word it was read under, and the last relation's
 * position in that thought's relations, strongest first, as base64url of `["relations", thought, word, rank, at, id]` —
 * `rank` Postgres's text of its confidence rounded to six places as numeric (-1 for none), `at` its text of when the
 * relation was first recorded. It carries its thought and word so a cursor passed with another is refused, not read as
 * a short last page (review pass 1), as list_thoughts' carries its sort.
 */
export function relationsCursor(c: RelationsCursorAt): string {
  return Buffer.from(JSON.stringify(["relations", c.thought, c.relation, c.rank, c.at, c.id])).toString("base64url");
}

/** A relations cursor read back, or null for anything that is not one, held as parseListCursor holds its own. */
export function parseRelationsCursor(raw: string): RelationsCursorAt | null {
  const v = decodeCursor(raw, 6);
  if (!v || v[0] !== "relations") return null;
  const [, thought, relation, rank, at, id] = v;
  if (typeof thought !== "string" || !UUID_RE.test(thought) || typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (relation !== null && !(RELATION_WORDS as readonly unknown[]).includes(relation)) return null;
  // numeric's text of a value rounded to six places: a sign, digits and a fraction, never an exponent; -1 the absent.
  if (typeof rank !== "string" || !/^-?[0-9]{1,20}(?:\.[0-9]{1,6})?$/.test(rank)) return null;
  return pgStamp(at) ? { thought: thought.toLowerCase(), relation: relation as RelationWord | null, rank, at, id: id.toLowerCase() } : null;
}

/** What a thought_entities cursor was made under and where its page ended (SMD-2993 PR 1): the thought, and the last entity's confidence and id. */
export type ThoughtEntitiesCursorAt = { thought: string; confidence: string; id: string };

/**
 * thought_entities' cursor (SMD-2993 PR 1): the thought it was read under and the last entity's position in that
 * thought's order, as base64url of `["thought_entities", thought, confidence, id]` — `confidence` Postgres's text of
 * the mention's numeric(3,2). It carries its thought so a cursor passed with another is refused.
 */
export function thoughtEntitiesCursor(c: ThoughtEntitiesCursorAt): string {
  return Buffer.from(JSON.stringify(["thought_entities", c.thought, c.confidence, c.id])).toString("base64url");
}

/** A thought_entities cursor read back, or null for anything that is not one. */
export function parseThoughtEntitiesCursor(raw: string): ThoughtEntitiesCursorAt | null {
  const v = decodeCursor(raw, 4);
  if (!v || v[0] !== "thought_entities") return null;
  const [, thought, confidence, id] = v;
  if (typeof thought !== "string" || !UUID_RE.test(thought) || typeof id !== "string" || !UUID_RE.test(id)) return null;
  // numeric(3,2)'s text: 0.00 to 1.00, as 016's CHECK holds it.
  if (typeof confidence !== "string" || !/^(?:0\.[0-9]{2}|1\.00)$/.test(confidence)) return null;
  return { thought: thought.toLowerCase(), confidence, id: id.toLowerCase() };
}

/**
 * What a thought_impact cursor was made under and where its page ended (SMD-3897 PR 2): the walk — the thought, the
 * version asked about (null for none) and the bounds — and 177's key of the page's last entry.
 */
export type ImpactCursorAt = { thought: string; replaced: string | null; maxDepth: number; workCap: number; key: string };

/**
 * thought_impact's cursor (SMD-3897 PR 2): 177's key bound to the walk it was read from, as base64url of
 * `["thought_impact", thought, replaced, maxDepth, workCap, key]`. 177 checks only a key's shape, and a key read from
 * another walk is shaped as one: carried with its walk, a cursor passed under another is refused. The longest is about
 * 430 characters (a 64-letter edge, every field at its widest), inside the 512 the others hold to.
 */
export function impactCursor(c: ImpactCursorAt): string {
  return Buffer.from(JSON.stringify(["thought_impact", c.thought, c.replaced, c.maxDepth, c.workCap, c.key])).toString("base64url");
}

/** A thought_impact cursor read back, or null for anything that is not one: its key of 177's shape (IMPACT_KEY), its bounds whole numbers in 177's ranges. */
export function parseImpactCursor(raw: string): ImpactCursorAt | null {
  const v = decodeCursor(raw, 6);
  if (!v || v[0] !== "thought_impact") return null;
  const [, thought, replaced, maxDepth, workCap, key] = v;
  if (typeof thought !== "string" || !UUID_RE.test(thought)) return null;
  if (replaced !== null && (typeof replaced !== "string" || !/^[0-9a-f]{64}$/.test(replaced))) return null;
  if (!Number.isSafeInteger(maxDepth) || (maxDepth as number) < 1 || (maxDepth as number) > IMPACT_DEPTH_MAX) return null;
  if (!Number.isSafeInteger(workCap) || (workCap as number) < 1 || (workCap as number) > IMPACT_WORK_MAX) return null;
  if (typeof key !== "string" || !IMPACT_KEY.test(key)) return null;
  return { thought: thought.toLowerCase(), replaced: replaced as string | null, maxDepth: maxDepth as number, workCap: workCap as number, key };
}

/** What an entity cursor was made under and where its page ended (SMD-2993 PR 1): the entity, its role and extraction-key filters (null for none), and the last thought's position (`at` null for an undated thought). */
export type EntityCursorAt = { entity: string; role: string | null; extractionKey: string | null; at: string | null; id: string };

/**
 * entity's cursor (SMD-2993 PR 1): the entity and filters it was read under and the last thought's position in its
 * newest-first order, as base64url of `["entity", entity, role, extraction key, at, id]` — `at` Postgres's text of the
 * thought's created_at, null for an undated one. It carries its entity and filters so a cursor passed with
 * others is refused.
 */
export function entityCursor(c: EntityCursorAt): string {
  return Buffer.from(JSON.stringify(["entity", c.entity, c.role, c.extractionKey, c.at, c.id])).toString("base64url");
}

/** An entity cursor read back, or null for anything that is not one: a role one of 162's, a key a pass key. */
export function parseEntityCursor(raw: string): EntityCursorAt | null {
  const v = decodeCursor(raw, 6);
  if (!v || v[0] !== "entity") return null;
  const [, entity, role, extractionKey, at, id] = v;
  if (typeof entity !== "string" || !UUID_RE.test(entity) || typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (role !== null && !(MENTION_ROLES as readonly unknown[]).includes(role)) return null;
  if (extractionKey !== null && (typeof extractionKey !== "string" || !PASS_KEY_CHARS.test(extractionKey))) return null;
  if (at !== null && !pgStamp(at)) return null;
  return { entity: entity.toLowerCase(), role: role as string | null, extractionKey: extractionKey as string | null, at: at as string | null, id: id.toLowerCase() };
}

/** list_entities' orders (SMD-2993 PR 2): the most recently seen first, or the most mentioned. */
export const ENTITY_LIST_ORDERS = ["recent", "mentions"] as const;
export type EntityListOrder = (typeof ENTITY_LIST_ORDERS)[number];
/** The largest minimum mention count list_entities takes: past a brain's mentions it names nothing, and the bound keeps a cursor's number a number. */
export const ENTITY_MIN_MENTIONS_MAX = 1_000_000_000;

/**
 * What a list_entities cursor was made under and where its page ended (SMD-2993 PR 2): the order, the type (null for
 * every type), the role and extraction-key filters (null for none) and the minimum mention count, and the place — the
 * last entity walked's last_seen_at under `recent`, its mention count under `mentions`, and its id.
 */
export type EntitiesCursorAt = { order: EntityListOrder; type: string | null; role: string | null; extractionKey: string | null; minMentions: number; at: string | null; n: number | null; id: string };

/**
 * list_entities' cursor (SMD-2993 PR 2), as base64url of `["entities", order, type, role, extraction key, minimum,
 * at, n, id]`: `at` Postgres's text of last_seen_at under `recent` (n null), `n` the mention count under `mentions`
 * (at null). It carries its selection so a cursor passed with another is refused.
 */
export function entitiesCursor(c: EntitiesCursorAt): string {
  return Buffer.from(JSON.stringify(["entities", c.order, c.type, c.role, c.extractionKey, c.minMentions, c.at, c.n, c.id])).toString("base64url");
}

/** A list_entities cursor read back, or null for anything that is not one: a type one of 016's, a role one of 162's, a key a pass key, the place its order's. */
export function parseEntitiesCursor(raw: string): EntitiesCursorAt | null {
  const v = decodeCursor(raw, 9);
  if (!v || v[0] !== "entities") return null;
  const [, order, type, role, extractionKey, minMentions, at, n, id] = v;
  if (!(ENTITY_LIST_ORDERS as readonly unknown[]).includes(order) || typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (type !== null && !(MENTION_TYPES as readonly unknown[]).includes(type)) return null;
  if (role !== null && !(MENTION_ROLES as readonly unknown[]).includes(role)) return null;
  if (extractionKey !== null && (typeof extractionKey !== "string" || !PASS_KEY_CHARS.test(extractionKey))) return null;
  if (typeof minMentions !== "number" || !Number.isSafeInteger(minMentions) || minMentions < 0 || minMentions > ENTITY_MIN_MENTIONS_MAX) return null;
  // The place its order reads: a time under `recent`, a count under `mentions` — never both. A count is Postgres's int,
  // as the listing counts: one past it is no cursor of the listing's (review pass 1, run: a 500 on the cast).
  if (order === "recent" ? !(n === null && pgStamp(at)) : !(at === null && typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647)) return null;
  return { order: order as EntityListOrder, type: type as string | null, role: role as string | null, extractionKey: extractionKey as string | null, minMentions, at: at as string | null, n: n as number | null, id: id.toLowerCase() };
}

/**
 * Whether `at` is timestamptz's text as Postgres writes it — a date, a clock to
 * the microsecond, an offset, a BC, or ±infinity — held to a shape and a date
 * that exists before it reaches the SQL. One that still makes Postgres's cast
 * fail is the store's to refuse (ListCursorRefused).
 */
function pgStamp(at: unknown): at is string {
  if (typeof at !== "string") return false;
  if (at === "infinity" || at === "-infinity") return true;
  const m = /^(\d{4,})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?[+-]\d{2}(?::\d{2}){0,2}( BC)?$/.exec(at);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const day = new Date(Date.UTC(2000, mo - 1, d));
  // The day exists in its month (a leap day checked against a leap year's calendar), the clock is a clock.
  return !(mo < 1 || mo > 12 || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || (mo === 2 && d === 29 && !leap(y, Boolean(m[8]))) || h > 23 || mi > 59 || s > 59);
}

/**
 * What a list_supersession_proposals page selected (SMD-3249): its status word (`all` for every state), its lineage
 * filter (null: every pair) and its judge key (null: every pass) — the tool's inputs and the CLI's --list/--key alike.
 */
export type ProposalSelection = { status: (typeof PROPOSAL_SELECTION_WORDS)[number]; lineage: boolean | null; judgeKey: string | null; list?: undefined };

/**
 * The words a proposals selection takes: a proposal's four statuses (store.ts's list) and `all`. The tool's input
 * reads them from here (SMD-4446 PR 3a-2, review pass 3: typed here and there, beside the row's own type).
 */
export const PROPOSAL_SELECTION_WORDS = [...PROPOSAL_STATUS_WORDS, "all"] as const;
const isProposalStatus = (v: unknown): v is ProposalSelection["status"] => (PROPOSAL_SELECTION_WORDS as readonly unknown[]).includes(v);

/**
 * list_supersession_proposals' cursor (SMD-3249): the selection the page was
 * listed under, then the last listed row's values on the listing's order — its
 * confidence as numeric(3,2)'s text, judged_at as Postgres's text (to the
 * microsecond) and its id — as base64url of `["proposals", status, lineage,
 * judgeKey, confidence, judgedAt, id]`. The values, not the row: 063's recorder
 * replaces a stale row in place (the same id, judged_at now() and the new
 * verdict's confidence), so a cursor naming the row would read its new place
 * and jump the walk; the values keep the place the page ended at. The
 * selection, so a cursor passed with other filters is refused rather than
 * starting that listing at a place in another (review pass 1: it listed from
 * mid-selection without a word). The tag keeps it apart from list_thoughts'
 * cursor, so one listing's is refused by the other.
 */
export function proposalCursor(sel: ProposalSelection, confidence: string, judgedAt: string, id: string): string {
  return Buffer.from(JSON.stringify(["proposals", sel.status, sel.lineage, sel.judgeKey, confidence, judgedAt, id])).toString("base64url");
}

/** A list_supersession_proposals cursor read back, or null for anything that is not one. */
export function parseProposalCursor(raw: string): { selection: ProposalSelection; confidence: string; judgedAt: string; id: string } | null {
  const v = decodeCursor(raw, 7);
  if (!v) return null;
  const [tag, status, lineage, judgeKey, confidence, judgedAt, id] = v;
  if (tag !== "proposals") return null;
  if (!isProposalStatus(status)) return null;
  if (lineage !== null && typeof lineage !== "boolean") return null;
  // pass-key.ts's one rule, the tool's and --key's input rule, so a cursor carries no key either door refuses.
  if (judgeKey !== null && (typeof judgeKey !== "string" || !PASS_KEY_CHARS.test(judgeKey))) return null;
  // numeric(3,2)'s text, 0 to 1 (029's CHECK): `0.73`, `1.00`.
  if (typeof confidence !== "string" || !/^(?:0\.\d{2}|1\.00)$/.test(confidence)) return null;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  const selection = { status, lineage, judgeKey };
  return pgStamp(judgedAt) ? { selection, confidence, judgedAt, id: id.toLowerCase() } : null;
}

/** Whether two selections are the same listing — a cursor's and the call's it is passed with. */
export const sameSelection = (a: ProposalSelection, b: ProposalSelection): boolean => a.status === b.status && a.lineage === b.lineage && a.judgeKey === b.judgeKey;

/**
 * What a list_settled_parts page selected (SMD-4446 PR 3a): its status word (`all` for every state) and its judge key
 * (null: every pass), the CLI's --parts and --key alike. Tagged `list: "parts"`, as a findings selection is tagged, so
 * a refusal's `made` says which listing's it is.
 */
export type PartSelection = { list: "parts"; status: PartSelectionWord; judgeKey: string | null };
/**
 * The words a parts selection takes: a part's four statuses (part-listing.ts's PART_STATUSES, 151's CHECK) and `all`.
 * One list, for the cursor's reader here and for the CLI's --parts, its refusal and its help (review pass 3: a part's
 * statuses stood in three lists that nothing held to each other, this cursor reading the proposals').
 */
export const PART_SELECTION_WORDS = [...PART_STATUSES, "all"] as const;
export type PartSelectionWord = (typeof PART_SELECTION_WORDS)[number];
export const isPartSelectionWord = (v: unknown): v is PartSelectionWord => (PART_SELECTION_WORDS as readonly unknown[]).includes(v);
/** Whether two selections are the same listing — a cursor's and the call's it is passed with (sameSelection's rule, for parts). */
export const samePartSelection = (a: PartSelection, b: PartSelection): boolean => a.status === b.status && a.judgeKey === b.judgeKey;

/**
 * list_settled_parts' cursor (SMD-4446 PR 3a): the selection the page was listed under, then the last listed row's
 * place on the listing's order, its judged_at as Postgres's text (to the microsecond) and its id, as base64url of
 * `["parts", status, judgeKey, judgedAt, id]`. A part's row is one judgement, and no update moves its judged_at or
 * its id (151's settled_parts_keep_judgement), so the two values are the row's place for as long as it stands. The
 * selection, so a cursor passed with other filters is refused rather than starting that listing at a place in another
 * (the proposals' rule). The tag keeps it apart from the other listings' cursors, so one listing's is refused by
 * another.
 */
export function partsCursor(sel: PartSelection, judgedAt: string, id: string): string {
  return Buffer.from(JSON.stringify(["parts", sel.status, sel.judgeKey, judgedAt, id])).toString("base64url");
}

/** A list_settled_parts cursor read back, or null for anything that is not one. */
export function parsePartsCursor(raw: string): { selection: PartSelection; judgedAt: string; id: string } | null {
  const v = decodeCursor(raw, 5);
  if (!v) return null;
  const [tag, status, judgeKey, judgedAt, id] = v;
  if (tag !== "parts") return null;
  if (!isPartSelectionWord(status)) return null;
  // pass-key.ts's one rule, the tool's and --key's input rule, so a cursor carries no key either door refuses.
  if (judgeKey !== null && (typeof judgeKey !== "string" || !PASS_KEY_CHARS.test(judgeKey))) return null;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  const selection: PartSelection = { list: "parts", status, judgeKey };
  return pgStamp(judgedAt) ? { selection, judgedAt, id: id.toLowerCase() } : null;
}

/**
 * What a list_work_claims page selected (SMD-3606 PR 2): the ticket filter (null: every ticket), the holder filter
 * (null: every holder) and whether ended claims are included — the tool's `ticket`, `holder` and `include_ended`.
 */
export type ClaimSelection = { ticket: string | null; holder: string | null; includeEnded: boolean };

/**
 * list_work_claims' cursor (SMD-3606 PR 2): the selection the page was listed under, then the last listed row's values
 * on the listing's order — its issue (the upper-case ticket key 115 stores), piece_key (the piece folded, '' for a
 * whole-ticket claim), claimed_at as Postgres's text (to the microsecond) and its id — as base64url of `["claims",
 * ticket, holder, includeEnded, issue, pieceKey, claimedAt, id]`. The values, not a row alone: a claim's four order
 * values never change after it is made (143), so the cursor keeps the place the page ended at. The selection, so a
 * cursor passed with other filters is refused rather than starting the listing at a place in another. The tag keeps it
 * apart from the other listings' cursors, so one listing's is refused by another.
 */
export function claimCursor(sel: ClaimSelection, issue: string, pieceKey: string, claimedAt: string, id: string): string {
  return Buffer.from(JSON.stringify(["claims", sel.ticket, sel.holder, sel.includeEnded, issue, pieceKey, claimedAt, id])).toString("base64url");
}

/** A list_work_claims cursor read back, or null for anything that is not one. */
export function parseClaimCursor(raw: string): { selection: ClaimSelection; issue: string; pieceKey: string; claimedAt: string; id: string } | null {
  // 2048, not the other cursors' 512: this one carries ticket, holder, issue and piece_key (each up to 200), so a max-length cursor reaches ~1200 (SMD-3606 PR 2); the schema's `after` admits 2048 too.
  const v = decodeCursor(raw, 8, 2048);
  if (!v) return null;
  const [tag, ticket, holder, includeEnded, issue, pieceKey, claimedAt, id] = v;
  if (tag !== "claims") return null;
  // The selection: the tool's inputs, each null or a bounded string, include_ended a boolean.
  if (ticket !== null && (typeof ticket !== "string" || ticket.length > 200)) return null;
  if (holder !== null && (typeof holder !== "string" || holder.length > 200)) return null;
  if (typeof includeEnded !== "boolean") return null;
  // The position: issue the key 115 stores (non-empty, bounded), piece_key the piece folded ('' for a whole-ticket claim), id a uuid.
  if (typeof issue !== "string" || issue.length < 1 || issue.length > 200) return null;
  // piece is at most 100 (115's CHECK), but piece_key is lower(piece), and lower() can lengthen a few code points, so 200 gives margin; the whole cursor is bounded to 2048 above regardless.
  if (typeof pieceKey !== "string" || pieceKey.length > 200) return null;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  // No NUL in any text the store is given (SMD-5563): Postgres refuses the byte (22021) before 143's read runs, which
  // was a 500 in its words; the schema's NUL refinement never sees a cursor's decoded values.
  if ([ticket, holder, issue, pieceKey].some((s) => typeof s === "string" && s.includes(String.fromCharCode(0)))) return null;
  const selection: ClaimSelection = { ticket, holder, includeEnded };
  return pgStamp(claimedAt) ? { selection, issue, pieceKey, claimedAt, id: id.toLowerCase() } : null;
}

/** Whether two claim selections are the same listing — a cursor's and the call's it is passed with. */
export const sameClaimSelection = (a: ClaimSelection, b: ClaimSelection): boolean => a.ticket === b.ticket && a.holder === b.holder && a.includeEnded === b.includeEnded;

/** Whether year `y` (BC when `bc`) is a leap year in Postgres's proleptic Gregorian calendar: 1 BC is year 0. */
const leap = (y: number, bc: boolean) => {
  const n = bc ? 1 - y : y;
  return n % 4 === 0 && (n % 100 !== 0 || n % 400 === 0);
};


/**
 * What a list_priority_findings page selected (SMD-3671 PR 2): its status word (`all` for every state) and its kind
 * (null: every kind), tagged `list: "findings"` so a refusal's `made` says which listing's it is (ProposalSelection, the
 * older shape, carries no tag, and keeps none).
 */
export type FindingSelection = { list: "findings"; status: FindingStatus | "all"; kind: FindingKind | null };
/** Whether two selections are the same listing — a cursor's and the call's it is passed with (sameSelection's rule, for findings). */
export const sameFindingSelection = (a: FindingSelection, b: FindingSelection): boolean => a.status === b.status && a.kind === b.kind;

/**
 * list_priority_findings' cursor (SMD-3671 PR 2): the selection the page was listed under and the last listed row's
 * place on the order (FindingPosition), as base64url of `["findings", status, kind, grp, sk, id]`. The place, not a
 * count of rows: deciding a pending finding between pages takes it out of the pending listing, and an offset would then
 * pass over one never shown. The selection, so a cursor passed with other filters is refused (the proposals' rule).
 */
export function findingsCursor(sel: FindingSelection, at: FindingPosition): string {
  return Buffer.from(JSON.stringify(["findings", sel.status, sel.kind, at.grp, at.sk, at.id])).toString("base64url");
}

/** A list_priority_findings cursor read back, or null for anything that is not one: `sk` numeric's text, the id a uuid. */
export function parseFindingsCursor(raw: string): { selection: FindingSelection; at: FindingPosition } | null {
  const v = decodeCursor(raw, 6);
  if (!v) return null;
  const [tag, status, kind, grp, sk, id] = v;
  if (tag !== "findings") return null;
  if (status !== "all" && !isFindingStatus(status)) return null;
  if (kind !== null && !isFindingKind(kind)) return null;
  if (grp !== 0 && grp !== 1) return null;
  // An epoch to the microsecond, negated for the decided: numeric's text, bounded so no cast can fail on it. An infinite
  // found_at or decided_at reads as Infinity or -Infinity, which numeric takes from Postgres 14 (the stack's is 16).
  if (typeof sk !== "string" || !/^(?:-?\d{1,15}(?:\.\d{1,6})?|-?Infinity)$/.test(sk)) return null;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  return { selection: { list: "findings", status, kind }, at: { grp, sk, id: id.toLowerCase() } };
}
