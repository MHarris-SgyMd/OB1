#!/usr/bin/env bun
/**
 * sync-linear.ts — keep a brain in lockstep with the Linear board (SMD-1954).
 *
 * The dogfood brain held the Open Brain board only as hand captures: an agent
 * pasted each ticket through capture_thought, and a ticket that moved to Done
 * kept reading Backlog until someone pasted it again — which made a second
 * row, not an update (three identifiers had two or more rows when this landed).
 * On 2026-09-22 one session hand-ingested eight tickets in two sweeps because
 * another session kept filing between asks. This tool is that sweep, committed
 * and repeatable: every issue in the Open Brain initiative's projects becomes
 * one thought, in the SAME text shape the hand captures used (so the first
 * run rewrites only what really changed), and an issue that moves, is renamed
 * or gains a label updates its existing row instead of duplicating it.
 *
 *   bun db/sync-linear.ts --url postgres://…                 # one pass
 *   bun db/sync-linear.ts --url … --dry-run                  # what a pass would write; nothing written
 *   bun db/sync-linear.ts --url … --trigger                  # the coordinator's mode: a pass at start and at each SIGWINCH its clock sends, every OB1_BOARD_SYNC_INTERVAL seconds (300)
 *   bun db/sync-linear.ts --url … --audit                    # the lockstep census alone: missing / stale / extra, exit 1 when any
 *   bun db/sync-linear.ts --url … --full                     # every issue re-rendered and compared, not only the moved ones
 *   bun db/sync-linear.ts --self-check                       # the pure parts and the write decisions, no network, no database
 *
 * ── What it reads, what it writes ────────────────────────────────────────────
 * The BRAIN is the state. There is no done-file and no watermark to lose (the
 * deploy/.env loss of 2026-09-21 is why): a pass lists every issue's identifier
 * and updatedAt from Linear (two requests for ~300 issues), reads every
 * ticket row from the brain, and the diff is the work — an identifier the brain
 * lacks is captured, one whose `linear_updated_at` is older than Linear's is
 * fetched in full and compared, the rest are left alone. Killed mid-pass, the
 * next pass finds exactly the rows that did not land. Re-run over an unchanged
 * board, it writes nothing — the Verify the ticket asks for, by construction.
 *
 * A row is a TICKET ROW when its metadata says `issue: SMD-N` (this tool's
 * rows, and db/ingest-records.ts's — the same key, so a stable brain rebuilt
 * from a corpus dump is adopted, not duplicated) or, before it has been
 * adopted, when its text opens with the hand-capture header this tool renders
 * (`SMD-N — title` / `Project: … · Status: …` / the Linear URL). A note that
 * merely BEGINS "SMD-N — DONE …" is not a ticket row and is never touched: the
 * grammar is the boundary, not the identifier. When one identifier has several
 * ticket rows (the hand re-captures), the row that already says what Linear
 * says — by the fingerprint rule the database judges duplicates with — else
 * the newest is the HEAD, and the rest are chained under it by `supersedes`
 * (032), so search labels them rather than returning a Backlog and a Done
 * answer; nothing is deleted. A pointer the hand set to a thought outside the
 * group is kept at the chain's tail, not erased — but a capture-only key's,
 * which 082's lapse clears only on the row its capture wrote it on, is never
 * moved to another row: kept where it is when that row is the tail, dropped and
 * said so otherwise (SMD-2670).
 *
 * WRITES go through the server's own store — server-portable/store-sql.ts's
 * captureThought and updateThought over upsert_thought / update_thought — with
 * the vector from the same embedder a capture uses (embed.ts), the tags from
 * the same extraction (metadata.ts), the egress gate asked first (SMD-1903:
 * refused, the row lands without a vector and the decision is on its audit
 * row) and an actor on every row: name `board-sync`, via this file. So a
 * synced ticket is indistinguishable from a captured one in every column but
 * `metadata.source`, which says `linear` — SMD-1806 rule 5 — beside the facets
 * Linear knows: issue, project, status, status_type, priority, labels, parent,
 * children (SMD-5218), linear_updated_at, url, archived_at. The text, the
 * facets and the structure come from the Linear ADAPTER (db/ingest-linear.ts,
 * SMD-1867's reference implementation of the ingestion contract; SMD-1865 is
 * what it answers): Linear's autolink markup (`<issue …>SMD-x</issue>`) is
 * stripped to the identifier in the text, and once the head row is written
 * the pass records beside it — through the Writer's `structure` hook,
 * db/ingest-records.ts's recordStructure — the issue as fetched as its
 * CANONICAL (thought_sources), its cross-references, parent, sub-issues
 * (`parent_of`, SMD-5218) and relations as `link` facets (a set: a relation
 * Linear drops is closed, not deleted) and its project and labels as mentions
 * under `source:linear`, which 016's extractor never displaces
 * (migration 053). No model call for any of it.
 *
 * The provider settings are the server's (OB1_LLM_BASE_URL, OB1_EMBEDDING_*,
 * OB1_METADATA_MODEL, OB1_LLM_LOCAL, OB1_EGRESS_*…), resolved once at start by
 * resolveEmbedConfig as db/reembed.ts does. LINEAR_API_KEY is the one knob of
 * its own; OB1_LINEAR_INITIATIVE (default "Open Brain") names the initiative
 * whose projects are the board; OB1_BOARD_SYNC_INTERVAL the trigger's period (the coordinator's clock, handed in as --interval).
 * All of them — the provider knobs too — are read from the environment, else
 * from the `.env` files on db/env.ts's search path ($OB1_ENV_FILE, evals/.env,
 * <repo>/.env, deploy/.env), so a run from a checkout resolves the same knobs a
 * server started from deploy/.env does; in the container none of those files
 * is on the mount (db/ and server-portable/ alone), so the environment compose
 * forwarded is all there is. A run whose egress gate would refuse every
 * embedding, or every chat call — the default policy against an endpoint not
 * declared local — is refused up front rather than landing every ticket bare
 * (or tagged `egress_denied`, which nothing revisits) and calling it synced;
 * --allow-refused is the operator saying that is meant.
 *
 * ── What it tells the board ──────────────────────────────────────────────────
 * With LINEAR_COMMENT_API_KEY set, each pass ends with db/board-findings.ts's
 * step (SMD-2681): a consolidation finding between two tickets the board does
 * not link — read on the links as of this pass — is posted as one
 * comment on the newer ticket, up to OB1_FINDINGS_POST_CAP (5) a day and only
 * where the egress gate allows it (under the default deny,
 * OB1_EGRESS_ALLOW=type:board-finding). Not under --audit or --only. It
 * comments only; this tool's own key still only reads.
 *
 * ── What it does not do ──────────────────────────────────────────────────────
 * Remove: an issue deleted in Linear or moved out of the initiative keeps its
 * row, reported under "extra" by --audit (ingest-records.ts has the same rule).
 * Comments: the corpus builder (evals/build-linear-corpus.ts) appends them for
 * the retrieval eval; the board mirror keeps the hand captures' shape, which
 * had none. A webhook: exact and immediate, but it needs an inbound URL the
 * stack has no origin for until SMD-1846, and SMD-1862 owns the Linear webhook
 * handler's shape (signature, replay window, loop guard); when both land the
 * handler calls runPass({ only: [identifier] }) here with the one identifier
 * it was told — the census still runs, so the plan is the same one a
 * scheduled pass would make.
 */

import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SQL } from "bun";
import { SqlStore } from "../server-portable/store-sql.ts";
import { createEmbedder, resolveEmbedConfig, type EmbedConfig, type EmbedEnv, type EmbeddedCapture } from "../server-portable/embed.ts";
import { decideCalls, unreadableMetadata, type EgressPolicy, type EgressSubject } from "../server-portable/egress.ts";
import { egressRefusal, unparsedRemedy, type StartRefusal } from "./worker-bootstrap.ts";
import { extractMetadata, metadataRefused, tagsOverExisting } from "../server-portable/metadata.ts";
import { captureLineage } from "../server-portable/lineage.ts";
import { actorPayload, type Actor } from "../server-portable/store.ts";
import { dueInstant, levelOf, reasonOf, type PriorityLevel } from "../server-portable/priority-scale.ts";
import { priorityWritersProblem } from "./priority-writers.ts";
import { describeEnv, loadEnv } from "./env.ts";
import { isRateLimited, LinearRateLimited, linearClient, rateLimitReset, strict, type Gql } from "./linear-api.ts";
import { CHILDREN_BOUND, childIdentifiers, IDENTIFIER_PATTERN, ISSUE_FIELDS, issueFacets, LABELS_BOUND, labelNames, LINEAR_SYSTEM, linearAdapter, RELATIONS_BOUND, renderIssue, SAMPLE_ISSUE, stripAutolinks, type LinearIssue } from "./ingest-linear.ts";
import type { Derived } from "./ingest-contract.ts";
// From ingest-structure.ts, NOT ingest-records.ts: the ingester imports evals/
// and scripts/, which the board-sync container does not mount (third review
// pass; the self-check holds this file's import closure to db/ and
// server-portable/).
import { identityHash, partSupport, readForgottenIdentities, recordStructure, runName, type Structure } from "./ingest-structure.ts";
import { supportCounted, supportSaid, supportUnavailable, type SupportRecordInput, type SupportWrite } from "../server-portable/support.ts";
import { commandLine, readNumber } from "./cli.ts";
import { databaseUrl, databaseUrlIfAny, openSql } from "./connect.ts";
import { installBackgroundSlots } from "../server-portable/slots.ts";
import { endOnRefusal, passStamper, stampKey, type PassStamper, TRIGGER_SIGNAL, BOARD_INTERVAL_RULE, DEFAULT_BOARD_INTERVAL_S } from "./pass-stamp.ts";
import { boardOf, findingsStep, findingsWanted, passCode, withoutFindingTerms, type FindingsStep } from "./board-findings.ts";

// The Linear adapter's pure rules, re-exported: the renderer, the facets and
// the markup strip moved to db/ingest-linear.ts (SMD-1867) so the sync and
// the ingester render a ticket one way (SMD-1958); callers of this module see
// the same names.
export { IDENTIFIER_PATTERN, issueFacets, LABELS_BOUND, labelNames, RELATIONS_BOUND, renderIssue, stripAutolinks, type LinearIssue };

export const DEFAULT_INITIATIVE = "Open Brain";
export const DEFAULT_INTERVAL_S = DEFAULT_BOARD_INTERVAL_S;
export const ACTOR_NAME = "board-sync";
const SELF = "db/sync-linear.ts";

// ---------------------------------------------------------------------------
// The issue, as Linear gives it and as the brain stores it — pure functions.
// ---------------------------------------------------------------------------

/** The identifier at the head of a ticket row (a team key of one letter or more), and the header grammar the hand captures used. */
// One spelling of the grammar (IDENTIFIER_PATTERN, the adapter's), in a dialect
// both engines read the same (character classes, `*`, `[^\n]`), so the JS test
// and the SQL pre-filter cannot drift apart — a widening of one that the other
// did not get would drop hand pastes before ticketIdentifier saw them (tenth
// review pass).
export const HEADER_PATTERN = `^${IDENTIFIER_PATTERN} — [^\n]*\nProject: `;
export const IDENTIFIER_RE = new RegExp(`^(${IDENTIFIER_PATTERN})\\b`);
const HEADER_RE = new RegExp(`^(${IDENTIFIER_PATTERN}) — [^\\n]*\\nProject: [^\\n]*\\nhttps:\\/\\/linear\\.app\\/[^\\n]*(?:\\n|$)`);

/**
 * A brain row as this tool reads it. `fingerprint` is `content_fingerprint`
 * (016's rule: sha256 of the text lower-cased, trimmed, whitespace collapsed),
 * the identity update_thought judges DUPLICATE_CONTENT by — so "already holds
 * this text" is asked in the database's terms, not by an exact string compare
 * a trailing newline defeats (second review pass). NULL on a row 018 left
 * unfingerprinted. `capture_pointer` is true when the row's `supersedes` is
 * still the pointer a capture-only key's capture wrote — the one 082's lapse
 * clears once another party takes its target — and absent or false otherwise
 * (SMD-2670).
 */
export type BrainRow = { id: string; content: string; metadata: Record<string, unknown>; created_at: string | null; supersedes: string | null; fingerprint: string | null; capture_pointer?: boolean };

/**
 * The identifier a row is a ticket row FOR, or null. Adopted rows say so in
 * metadata.issue; a hand capture is recognised by the header grammar alone —
 * a note that opens "SMD-N — DONE 2026-09-22: …" with no facet line is a
 * note, whatever its first token, and stays untouched.
 */
export function ticketIdentifier(row: Pick<BrainRow, "content" | "metadata">): string | null {
  const claimed = row.metadata?.issue;
  // The identifier the claim OPENS with, as the header branch reads it: a
  // claim with a suffix ("SMD-12 (old)") would otherwise become a group key
  // no census row ever matches — extra every pass, and SMD-12 captured again.
  const c = typeof claimed === "string" ? IDENTIFIER_RE.exec(claimed) : null;
  if (c) return c[1];
  const m = HEADER_RE.exec(row.content);
  return m ? m[1] : null;
}

/**
 * The brain's ticket rows grouped by identifier, the row kept current first.
 * Current is the row no other row of the group supersedes — the chain is the
 * truth — and among those the newest; the rest follow, newest first. Ties on
 * created_at (a same-second double paste) fall to the id so the order is
 * stable across passes. syncIssue may still choose another head (the row that
 * already holds Linear's text); it then re-chains so this rule agrees next pass.
 */
export function groupTicketRows(rows: BrainRow[]): Map<string, BrainRow[]> {
  const byIssue = new Map<string, BrainRow[]>();
  for (const row of rows) {
    const key = ticketIdentifier(row);
    if (!key) continue;
    const list = byIssue.get(key) ?? [];
    list.push(row);
    byIssue.set(key, list);
  }
  for (const list of byIssue.values()) {
    list.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.id.localeCompare(b.id));
    const superseded = new Set(list.map((r) => r.supersedes).filter((s): s is string => s !== null));
    const byId = new Map(list.map((r) => [r.id, r]));
    // The order IS the chain: from each unsuperseded row (newest first) follow
    // its pointers, so a group whose chain already stands comes back in the
    // order desiredPointers would set and a pass writes nothing — where a sort
    // by age below the head re-chained an unchanged board on every second pass
    // and inverted a hand-set supersession between two twins (thirteenth review
    // pass). A row no pointer reaches (a cycle's remainder) follows by age.
    const ordered: BrainRow[] = [];
    const seen = new Set<string>();
    for (const start of list.filter((r) => !superseded.has(r.id))) {
      let cur: BrainRow | undefined = start;
      while (cur && !seen.has(cur.id)) { seen.add(cur.id); ordered.push(cur); cur = cur.supersedes ? byId.get(cur.supersedes) : undefined; }
    }
    for (const r of list) if (!seen.has(r.id)) ordered.push(r);
    list.splice(0, list.length, ...ordered);
  }
  return byIssue;
}

/** One row's change in a chain's relink: the pointer it should hold (null: none), the other pointers dropped, and a capture-only pointer not carried (SMD-5391). */
export type PointerChange = { row: BrainRow; wanted: string | null; dropped?: string[]; notCarried?: string };

/**
 * The `supersedes` pointer each row of one identifier should carry, given the
 * order the head decides: head → next → … → last, and the last carries the
 * first pointer any of them held to a thought OUTSIDE the group (a design note
 * the hand named on capture) — a capture-only key's aside, below — so a
 * person's provenance survives at the chain's
 * tail rather than being erased or left to strand a twin. Returned as
 * `[row, wanted]` for the rows whose pointer differs; applied by chainRows in
 * two phases — every differing non-null pointer cleared, then every wanted one
 * set — so no intermediate state closes a loop: after the clears the only
 * in-group pointers left are already-wanted ones along a linear order. The
 * two-step swap this replaces re-linked only two rows and, with three where the
 * text-holder was the oldest, left the middle twin as head and every later pass
 * on WOULD_CYCLE (second review pass).
 *
 * A capture-only key's outside pointer (`capture_pointer`) is never carried:
 * it stays on its own row when that row is the tail — first for the tail, so
 * another row's outside pointer is the one named as dropped — and is otherwise
 * left out, named as `notCarried` on that row's change. Written onto another
 * row by this tool's update_thought it becomes board-sync's pointer, which 082's lapse never
 * clears: a key's header paste pointing at its own thought T left the chain's
 * tail superseding T after a write key took it (SMD-2670).
 */
export function desiredPointers(order: BrainRow[]): PointerChange[] {
  const ids = new Set(order.map((r) => r.id));
  const tail = order.length - 1;
  const outside = (r: BrainRow): r is BrainRow & { supersedes: string } => r.supersedes !== null && !ids.has(r.supersedes);
  const last = order[tail];
  const foreign = [
    ...(last && outside(last) && last.capture_pointer ? [last.supersedes] : []),
    ...order.filter((r) => outside(r) && !r.capture_pointer).map((r) => r.supersedes as string),
  ];
  // One tail, one pointer: a second outside pointer cannot be kept, and is
  // named on the last row's change so the pass says so (eighth review pass) —
  // or, when the last row does not change, on the change of a row that held
  // it, which every dropped pointer's holder has. A pointer onto the thought
  // the tail keeps is not dropped (SMD-2670's review pass 2).
  const dropped = [...new Set(foreign.slice(1))].filter((p) => p !== foreign[0]);
  const out: PointerChange[] = [];
  for (let i = 0; i < order.length; i++) {
    const r = order[i];
    const wanted = i < tail ? order[i + 1].id : foreign[0] ?? null;
    const notCarried = i < tail && outside(r) && r.capture_pointer ? r.supersedes : undefined;
    if (r.supersedes !== wanted) out.push({ row: r, wanted, ...(notCarried ? { notCarried } : {}) });
  }
  const at = dropped.length ? out.find((c) => c.row === last) ?? out.find((c) => !c.row.capture_pointer && c.row.supersedes !== null && dropped.includes(c.row.supersedes)) : undefined;
  if (at) at.dropped = dropped;
  return out;
}

/** The facets that differ between what the row carries and what Linear says — the metadata patch, or nothing. */
export function facetPatch(current: Record<string, unknown>, wanted: Record<string, unknown>): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(wanted)) {
    if (JSON.stringify(current[k] ?? null) !== JSON.stringify(v ?? null)) patch[k] = v;
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * One census row: the identifier, when the issue last changed, and the three
 * names the text and facets carry that Linear can RENAME without touching the
 * issue's updatedAt — its project, its state, its labels. The plan compares
 * them with the current row's facets, so a renamed project or workflow state
 * reaches the brain on the next pass instead of waiting for `--full` (ninth
 * review pass). Optional, so a plan can still be made from identifiers alone.
 * And its sub-issues (SMD-5218), compared with the row's `children` facet: a
 * child added, or moved to another parent, re-reads the parent whether or not
 * its updatedAt moved, so the parent_of links its row holds follow the board
 * (a stale one on a former parent's row would read as a second parent).
 * `childrenMore`: Linear listed more than CHILDREN_BOUND, the rest unread.
 */
export type CensusRow = { identifier: string; updatedAt: string; project?: string | null; status?: string; labels?: string[]; children?: string[]; childrenMore?: boolean };
export type Census = CensusRow[];

/** Whether a census row's names or sub-issues disagree with what the current row's facets say — a rename, or a child added or moved, the watermark cannot see. */
export function namesMoved(c: CensusRow, metadata: Record<string, unknown> | undefined): boolean {
  const m = metadata ?? {};
  if (c.project !== undefined && JSON.stringify(m.project ?? null) !== JSON.stringify(c.project ?? null)) return true;
  if (c.status !== undefined && m.status !== c.status) return true;
  if (c.labels !== undefined && JSON.stringify(m.labels ?? []) !== JSON.stringify([...c.labels].sort((a, b) => a.localeCompare(b, "en")))) return true;
  // A row written before the children were fetched has no facet: none, so a parent with children is re-read once.
  if (c.children !== undefined && JSON.stringify(m.children ?? []) !== JSON.stringify(childIdentifiers({ children: { nodes: c.children.map((identifier) => ({ identifier })) } }))) return true;
  return false;
}
export type Plan = { fetch: string[]; missing: string[]; stale: string[]; extra: string[]; unchanged: number; forgotten: string[] };

/**
 * The plan for one identifier from the census: which issues a pass must fetch
 * in full. `missing` — no ticket row; `stale` — the row's linear_updated_at is
 * older than Linear's, or absent (a hand capture, adopted on first sight), or
 * its tags fell back, or a name the census carries moved; `extra` — a ticket
 * row Linear's list does not name (deleted, or moved out of the initiative).
 * `full` puts every listed issue in the fetch. `forgotten` — a ticket with no
 * row the brain forgot (migration 139's ledger, readForgottenIdentities:
 * identityHash values): not missing, and not fetched. The whole record is
 * forgotten (SMD-1723 review passes 7 and 8: it was fetched and refused on
 * every pass, the audit said drift, and an edit in Linear brought it back).
 */
export function planPass(census: Census, groups: Map<string, BrainRow[]>, full = false, forgottenTickets: ReadonlySet<string> = new Set()): Plan {
  const missing: string[] = [], stale: string[] = [], fetch: string[] = [], forgotten: string[] = [];
  let unchanged = 0;
  const listed = new Set<string>();
  for (const c of census) {
    const { identifier, updatedAt } = c;
    listed.add(identifier);
    const rows = groups.get(identifier);
    if (!rows) {
      if (forgottenTickets.has(identityHash(identifier))) forgotten.push(identifier);
      else { missing.push(identifier); fetch.push(identifier); }
      continue;
    }
    // The newest watermark any row of the group carries — not the first row's:
    // a hand twin left unsuperseded by a refused pointer, newer than the head
    // and without a watermark, would otherwise keep the ticket stale forever
    // (fifth review pass).
    const have = rows.map((r) => r.metadata?.linear_updated_at).filter((v): v is string => typeof v === "string").sort().at(-1);
    // The names are judged on the row that carries the newest watermark — the
    // row the pass last wrote — not on rows[0]: when a holder the pass promoted
    // cannot be chained over it (a hand-set pointer the database refuses),
    // rows[0] keeps the old names for good and the ticket would be stale
    // forever while the writer called it unchanged (tenth review pass).
    // A row whose TAGS fell back (a provider timeout at capture) is not the
    // plan's concern: repairing tags is SMD-2298's worker, for every thought,
    // not this sync's for ticket rows alone — a branch that lived here from
    // the seventh review pass to the twelfth and left before the merge.
    const written = rows.find((r) => r.metadata?.linear_updated_at === have) ?? rows[0];
    const isStale = have === undefined || have < updatedAt || namesMoved(c, written.metadata);
    if (isStale) { stale.push(identifier); fetch.push(identifier); }
    else if (full) fetch.push(identifier);
    else unchanged++;
  }
  const extra = [...groups.keys()].filter((k) => !listed.has(k)).sort();
  return { fetch, missing, stale, extra, unchanged, forgotten };
}

/** The patch that clears a refusal marker a row carries, or nothing — one spelling for the three places that ask (seventh review pass). */
export function refusalClear(metadata: Record<string, unknown> | undefined): { text_refused_by: null } | Record<never, never> {
  return metadata && metadata.text_refused_by != null ? { text_refused_by: null } : {};
}

// ---------------------------------------------------------------------------
// Linear
// ---------------------------------------------------------------------------

/**
 * The board named is not a board: no initiative by that name, or two, or one
 * with no projects or more than one page of them. Configuration, which a
 * restart does not fix — main exits 2 on it — where a Linear transport error
 * at the same call is transient and is retried (twelfth review pass: a 502 at
 * boot was exiting 2 and, under `restart: on-failure:3`, stopping the sidecar
 * for good).
 */
export class BoardConfigError extends Error {}

// The client — the endpoint, the authorization rule, errors beside data — is
// db/linear-api.ts, one definition with the corpus builder (SMD-1985's move; it began under this ticket's third review pass).

/**
 * The projects of the named initiative — the board. Matched on the exact name,
 * else on the name's prefix when exactly one initiative starts with it. The
 * initiatives are paged; an initiative's projects are asked for in one page and
 * the tool refuses to go on when there are more — a census silently short of a
 * project would report its tickets extra and never capture its new ones.
 */
export async function initiativeProjects(gql: Gql, name: string): Promise<{ initiative: string; projects: { id: string; name: string }[] }> {
  type Node = { name: string; projects: { pageInfo: { hasNextPage: boolean }; nodes: { id: string; name: string }[] } };
  type R = { initiatives: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: Node[] } };
  const all: Node[] = [];
  let after: string | null = null;
  do {
    const d: R = await strict<R>(gql, `query($after: String) { initiatives(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { name projects(first: 50, includeArchived: true) { pageInfo { hasNextPage } nodes { id name } } } } }`, { after });
    all.push(...d.initiatives.nodes);
    after = d.initiatives.pageInfo.hasNextPage ? d.initiatives.pageInfo.endCursor : null;
  } while (after);
  const exact = all.filter((i) => i.name === name);
  const prefixed = exact.length ? exact : all.filter((i) => i.name.startsWith(name));
  if (prefixed.length !== 1) {
    throw new BoardConfigError(`OB1_LINEAR_INITIATIVE="${name}" matches ${prefixed.length} initiative(s) (${all.map((i) => JSON.stringify(i.name)).join(", ")}); name one.`);
  }
  if (prefixed[0].projects.pageInfo.hasNextPage) throw new BoardConfigError(`initiative "${prefixed[0].name}" has more than 50 projects and this tool reads one page of them; page the projects query before syncing this board.`);
  // No projects is no board: the census would be empty and every ticket row in the brain `extra` (seventh review pass).
  if (prefixed[0].projects.nodes.length === 0) throw new BoardConfigError(`initiative "${prefixed[0].name}" has no projects; nothing to sync — name an initiative whose projects hold the board.`);
  return { initiative: prefixed[0].name, projects: prefixed[0].projects.nodes };
}

/**
 * Every issue's identifier and updatedAt across the projects: the census.
 * Archived issues are included — a completed ticket Linear auto-archived is
 * still a ticket — but a TRASHED one (deleted in Linear; `includeArchived`
 * returns those too) is not: it must fall out of the census so the brain's row
 * shows up as `extra` and a fresh deletion is never captured (third review pass).
 */
export async function censusOf(gql: Gql, projectIds: string[]): Promise<Census> {
  type Node = { identifier: string; updatedAt: string; trashed: boolean | null; project: { name: string } | null; state: { name: string }; labels: { nodes: { name: string }[] }; children?: { pageInfo?: { hasNextPage: boolean }; nodes: { identifier: string }[] } };
  type R = { issues: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: Node[] } };
  const out: Census = [];
  let after: string | null = null;
  do {
    const d: R = await strict<R>(
      gql,
      // 100 issues a page with the labels connection bounded: Linear costs a
      // request by its nodes, and 250 issues each with an unbounded connection
      // could reach its per-request cap on a board this size or larger — a
      // refused census is no census (eleventh review pass).
      // The children too (SMD-5218), bounded as the fetch bounds them: about 5,500 points a page of 100 against
      // Linear's 10,000.
      `query($ids: [ID!], $after: String) { issues(first: 100, after: $after, includeArchived: true, filter: { project: { id: { in: $ids } } }) { pageInfo { hasNextPage endCursor } nodes { identifier updatedAt trashed project { name } state { name } labels(first: ${LABELS_BOUND}) { nodes { name } } children(first: ${CHILDREN_BOUND}) { pageInfo { hasNextPage } nodes { identifier } } } } }`,
      { ids: projectIds, after },
    );
    out.push(...d.issues.nodes.filter((n) => !n.trashed).map((n) => ({
      identifier: n.identifier, updatedAt: n.updatedAt, project: n.project?.name ?? null, status: n.state.name, labels: n.labels.nodes.map((l) => l.name),
      ...(n.children ? { children: childIdentifiers(n), childrenMore: n.children.pageInfo?.hasNextPage === true } : {}),
    })));
    after = d.issues.pageInfo.hasNextPage ? d.issues.pageInfo.endCursor : null;
  } while (after);
  return out;
}

// The selection and its bounds are the adapter's (db/ingest-linear.ts, SMD-1958):
// the census above bounds labels as ISSUE_FIELDS does (twelfth review pass —
// the two must see the same set, or an issue with more labels than the bound
// would read `namesMoved` on every pass and never be unchanged), and the corpus
// builder asks for the same fields, so the dump and this fetch feed one mapping.

/**
 * The issues named, in full, fifty a request: one query with an alias per
 * issue (`issue(id:)` takes an identifier as well as a uuid; the list filter's
 * `id: { in }` takes uuids only), so a first pass over three hundred tickets is
 * six requests, not three hundred. One alias the API refuses — an issue deleted
 * between the census and this fetch, or one the key cannot read — comes back as
 * a null alias with an error naming its path; it is reported under `failed` and
 * the other forty-nine proceed, where a client that threw on any error dropped
 * the whole batch and, outside the per-issue try, the whole pass (second
 * review pass).
 */
export async function fetchIssues(gql: Gql, identifiers: string[]): Promise<{ issues: LinearIssue[]; failed: { identifier: string; error: string }[] }> {
  const issues: LinearIssue[] = [];
  const failed: { identifier: string; error: string }[] = [];
  for (let i = 0; i < identifiers.length; i += 50) {
    const batch = identifiers.slice(i, i + 50);
    const vars = Object.fromEntries(batch.map((ident, j) => [`i${j}`, ident]));
    const decl = batch.map((_, j) => `$i${j}: String!`).join(", ");
    const fields = batch.map((_, j) => `a${j}: issue(id: $i${j}) { ${ISSUE_FIELDS} }`).join("\n");
    // The whole query refused — HTTP 200 with errors and no data (a complexity
    // limit), or a non-2xx the client throws on (HTTP 429): the batches behind
    // it would be refused the same way, so they are reported as not attempted
    // and the pass moves on with its report intact — the next pass retries
    // (ninth review pass; the thrown shape the tenth). Linear's rate limit is
    // the one refusal that ends the pass (SMD-4133): the trigger then holds
    // its passes until Linear's window has room, where the next pass would
    // spend the same user's hour on requests refused too.
    let r: { data: Record<string, LinearIssue | null> | null; errors: { message: string; path?: (string | number)[] }[] };
    try { r = await gql<Record<string, LinearIssue | null>>(`query(${decl}) { ${fields} }`, vars); }
    catch (e) {
      if (isRateLimited(e)) throw e;
      r = { data: null, errors: [{ message: (e as Error).message }] };
    }
    if (r.data === null) {
      const why = r.errors.map((e) => e.message).join("; ") || "no data and no error";
      for (const ident of batch) failed.push({ identifier: ident, error: why });
      for (const ident of identifiers.slice(i + 50)) failed.push({ identifier: ident, error: `not attempted — the batch before it was refused whole (${why})` });
      break;
    }
    for (let j = 0; j < batch.length; j++) {
      const n = r.data[`a${j}`];
      if (n) { issues.push(n); continue; }
      failed.push({ identifier: batch[j], error: r.errors.find((e) => e.path?.[0] === `a${j}`)?.message ?? "not returned in full" });
    }
  }
  return { issues, failed };
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

export type Outcome = "captured" | "updated" | "patched" | "unchanged" | "refused";
/** What a ticket's derived parts — its dated sections (SMD-2059) — came to, one word per part; summed over the pass. */
export type DerivedTally = Record<Outcome, number>;
export const noDerived = (): DerivedTally => ({ captured: 0, updated: 0, patched: 0, unchanged: 0, refused: 0 });
export type PassReport = {
  initiative: string;
  projects: number;
  census: number;
  plan: Plan;
  tally: Record<Outcome, number>;
  /** The tickets' dated sections, written as thoughts of their own beside the head rows (SMD-2059). */
  derived: DerivedTally;
  twinsMarked: number;
  noVector: number;
  errors: { identifier: string; error: string }[];
  /** Tickets the brain forgot (forget_thought, migration 139): named by --only and left out, or refused OB005 on their
   *  way back (a dated section's refusal included) — said, rather than an error on every pass (SMD-1723). */
  forgotten?: string[];
  /** Pointers the database refused while chaining twins — the ticket itself landed; the chain is as it was. */
  chainRefusals: { identifier: string; refusal: string }[];
  /** Rows whose vector is the head window's, the provider having refused the whole text — reembed.ts --retry-fallbacks repairs them. */
  headWindow: number;
  /** Issues left unwritten because the pass was asked to stop; the next pass finds them. */
  stopped?: number;
  /** The identifiers the census listed — the board as Linear holds it now; the findings step posts only between these (SMD-2681). */
  listed: string[];
  /** Issues Linear lists more than CHILDREN_BOUND sub-issues for: the rest are no parent_of links (SMD-5218). */
  childrenPast?: string[];
  /** The dated sections' support records this pass sent (SMD-3896 PR 3), by outcome; absent where none was sent. */
  support?: SupportTally;
};

/**
 * The dated sections' support records a pass sent (SMD-3896 PR 3), counted by outcome — `written`, `unchanged`,
 * `refused <code>` (record_support's refusal, the record's own) and `not written <reason>` (a fault the write raised,
 * UNAVAILABLE's reason: a role without the support group, a brain without 173, an answer this server does not read,
 * a store fault) — and the first fault's line, said once a pass however many sections meet it. The pass report says
 * both, under --quiet too.
 */
export type SupportTally = { counts: Map<string, number>; fault?: string };

export type Writer = {
  store: Pick<SqlStore, "captureThought" | "updateThought">;
  cfg: EmbedConfig;
  /** The embedder's own shape (embed.ts): the three fields a write records, and the caveats it should say — a head-window vector standing in for the whole text, windows that went in without their blurb. */
  embed: (content: string, subject: EgressSubject) => Promise<Pick<EmbeddedCapture, "embedding" | "model" | "chunks"> & Partial<Pick<EmbeddedCapture, "wholeContentFellBack" | "wholeContentError" | "contextFailures">>>;
  tags: (content: string, subject: EgressSubject) => Promise<Record<string, unknown>>;
  /** `content_fingerprint_of(text)` — the database's own rule, asked of the database. Null when it cannot be asked (a brain before 016), and the exact compare stands in. */
  fingerprintOf: (text: string) => Promise<string | null>;
  /** The thought carrying this fingerprint, whatever its text says, as a row this tool can read (ticketIdentifier decides whose it is) — or null. */
  holderOf: (fingerprint: string) => Promise<BrainRow | null>;
  actor: Actor;
  dryRun: boolean;
  log: (line: string) => void;
  /** Asked between issues: true ends the pass after the issue in hand (SIGTERM under --trigger). */
  stopping?: () => boolean;
  /**
   * The structure beside the head row (SMD-1867): called with the row that
   * holds the ticket after each write or adoption — never under --dry-run,
   * never for a text refused as another ticket's — with what the adapter
   * mapped; db/ingest-records.ts's recordStructure is the one implementation,
   * the self-check records the calls. Absent, the pass writes rows alone (a
   * brain before 053).
   */
  structure?: (thoughtId: string, structure: Structure) => Promise<void>;
  /**
   * The row that holds a source identity (053's `source_thought`), as a row
   * this tool can read — how a ticket's derived parts (its dated sections,
   * SMD-2059) find their own row across passes and across the two writers,
   * whichever wrote it. Absent, as `structure` is on a brain before 053: the
   * parts are not written.
   */
  holderOfIdentity?: (system: string, key: string) => Promise<BrainRow | null>;
  /**
   * The Linear records the brain forgot, as identityHash values (migration
   * 139, SMD-1723): a section among them with no row standing is left out,
   * as the plan leaves a forgotten ticket out. Set by runPass.
   */
  forgotten?: ReadonlySet<string>;
  /**
   * A dated section's support record (SMD-3896 PR 3): record_support on the
   * section's row, as this tool's actor, after the row is written or found
   * standing — never inside its write — with the section's text, whose
   * fingerprint the record names. Absent on a brain before 173: the sections
   * are written without one.
   */
  support?: (thoughtId: string, record: SupportRecordInput, text: string) => Promise<SupportWrite>;
  /** The pass's count of those records (SupportTally): set by runPass, as `forgotten` is. */
  supportTally?: SupportTally;
};

/**
 * Read every ticket row the brain has: adopted rows by their claim
 * (`metadata ? 'issue'`, indexable), and — when asked — hand captures by their
 * header, a regex over every thought's text that no index serves. runPass asks
 * for the header scan when the plan over the claimed rows has a `missing`
 * identifier (a hand paste is the one thing that could hold it), under `--full`
 * and under `--audit`; a scheduled pass with nothing missing pays the claim
 * alone. The third review pass skipped the scan whenever ANY claimed row
 * existed, which on a brain with one ingested or model-tagged `issue` row hid
 * every hand capture and would have captured the moved ones twice (fourth).
 */
export async function readTicketRows(sql: SQL, opts: { scanHeaders: boolean; claimed?: BrainRow[] } = { scanHeaders: false }): Promise<BrainRow[]> {
  // The claimed rows a caller already read are not read again (sixth review pass).
  const claimed = opts.claimed ?? ((await sql`SELECT ${rowColumns(sql)} FROM thoughts WHERE metadata ? 'issue'`) as BrainRow[]);
  if (!opts.scanHeaders) return claimed;
  // The header grammar in SQL is only a pre-filter; ticketIdentifier() decides.
  // `metadata` is nullable (001): `NOT (NULL ? 'issue')` is NULL, not true, and
  // a raw-inserted paste with no metadata was invisible to both reads (eighth
  // review pass).
  const byHeader = (await sql`
    SELECT ${rowColumns(sql)} FROM thoughts
    WHERE NOT (COALESCE(metadata, '{}'::jsonb) ? 'issue') AND content ~ ${HEADER_PATTERN}`) as BrainRow[];
  return [...claimed, ...byHeader];
}

/**
 * The one projection of a thought as a BrainRow — readTicketRows' two queries,
 * main's holderOf and holderOfIdentity, and test-live's sync harness all select
 * it, so a field added to BrainRow reaches every row that enters syncIssue
 * (sixth review pass). `created_at` is spelled in
 * UTC: the `::text` of a timestamptz carries the session's offset, and across a
 * DST change that text does not sort as the instants do, which would have made
 * the older of two pastes the head.
 *
 * `capture_pointer` is 082's lapse predicate for the row's own pointer, as
 * 097's ob1_lapse_walk spells it: the capture event wrote this pointer under
 * the capture scope, and no update has written the pointer since (SMD-2670).
 * The walk also asks that the capture's agent captured the target; 082's check
 * at the write holds that of every capture-scoped pointer, so it is not asked
 * again here. A brain from before 082 marks no capture scope, and the column
 * reads false there.
 */
export function rowColumns(sql: SQL) {
  return sql`id::text AS id, content, metadata, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at, supersedes::text AS supersedes, content_fingerprint AS fingerprint,
    (supersedes IS NOT NULL
     AND EXISTS (SELECT 1 FROM thought_audit c
                  WHERE c.thought_id = thoughts.id AND c.action = 'capture'
                    AND c.actor_context->>'scope' = 'capture'
                    AND c.diff->>'supersedes' = thoughts.supersedes::text)
     AND NOT EXISTS (SELECT 1 FROM thought_audit u
                      WHERE u.thought_id = thoughts.id AND u.action = 'update'
                        AND u.diff ? 'supersedes')) AS capture_pointer`;
}

/**
 * Set the pointers desiredPointers named, clears first, then sets — see its
 * docblock for why that order. Runs AFTER the head's own write: a pointer the
 * database refuses (a hand-set chain through a thought outside the group that
 * loops back — WOULD_CYCLE — or a pointer at a thought since deleted) is
 * bookkeeping, and must not hold the ticket's text and facets hostage every
 * pass (fourth review pass); it is returned as `refusal` for the report.
 */
async function chainRows(w: Writer, identifier: string, order: BrainRow[]): Promise<{ changed: number; refusal?: string }> {
  const changes = desiredPointers(order);
  if (changes.length === 0) return { changed: 0 };
  const say = (c: PointerChange) => `${c.row.id} ${c.wanted ? `→ ${c.wanted}` : "cleared"}${c.row.supersedes && c.row.supersedes !== c.wanted ? ` (was ${c.row.supersedes})` : ""}${c.dropped ? ` — a second outside pointer (${c.dropped.join(", ")}) has no place in one chain and is DROPPED` : ""}${c.notCarried ? ` — its pointer onto ${c.notCarried} is a capture-only key's, which lapses only where its capture wrote it, and is DROPPED, not carried to the tail` : ""}`;
  if (w.dryRun) { w.log(`  ~ ${identifier}: would re-chain ${changes.map(say).join(", ")}`); return { changed: changes.length }; }
  // A write the database refuses undoes EVERY write before it — the clears and
  // the sets that landed — in reverse: the pointers a person set were promised
  // a place at the tail, not erasure, and "the chain is as it was" must be
  // true of every row, not only the cleared ones (sixth review pass, made
  // whole by the seventh). A row touched twice (cleared, then set) is restored
  // once, to what it held before either.
  // The same undo runs when a statement THROWS (a dropped connection) as when
  // one answers ok:false — the statements autocommit one by one, so a throw
  // between the phases would otherwise leave the clears and lose the pointer
  // (ninth review pass). A kill between them is the remaining gap; a pass
  // stops between issues, not inside one, and the compose grace period is
  // sized for that.
  // A capture-only key's pointer is not written back: board-sync's write
  // would make it board-sync's, which 082's lapse never clears (SMD-2670).
  // Its row is written back cleared — its set may have landed, or thrown
  // after landing, before the refusal — and the refusal names it. A clear
  // that throws after landing never reaches `written` (a gap older than
  // SMD-2670): a key's pointer is then left cleared, as the rule wants, but
  // unnamed.
  const written: BrainRow[] = [];
  const undo = async (why: string): Promise<{ changed: number; refusal: string }> => {
    const failed: string[] = [], left: string[] = [];
    for (const row of [...new Set(written)].reverse()) {
      const keyed = row.capture_pointer === true && row.supersedes !== null;
      const to = keyed ? null : row.supersedes;
      try {
        const back = await w.store.updateThought({ id: row.id, actor: w.actor, provenance: { supersedes: to } });
        if (!back.ok) failed.push(`${row.id} → ${to}: ${back.error}`);
        else if (keyed) left.push(`${row.id} → ${row.supersedes}`);
      } catch (e) { failed.push(`${row.id} → ${to}: ${(e as Error).message}`); }
    }
    const except = [
      ...(failed.length ? [`${failed.join(", ")}, which could not be restored`] : []),
      ...(left.length ? [`${left.join(", ")}, a capture-only key's pointer, left cleared: written back by board-sync it would never lapse`] : []),
    ];
    return { changed: 0, refusal: `${why}; the chain is as it was${except.length ? ` except ${except.join("; and ")}` : ""}` };
  };
  try {
    for (const c of changes.filter((c) => c.row.supersedes !== null)) {
      const r = await w.store.updateThought({ id: c.row.id, actor: w.actor, provenance: { supersedes: null } });
      if (!r.ok) return undo(`clearing ${c.row.id}'s pointer: ${r.error}`);
      written.push(c.row);
    }
    for (const c of changes.filter((c) => c.wanted !== null)) {
      const r = await w.store.updateThought({ id: c.row.id, actor: w.actor, provenance: { supersedes: c.wanted } });
      if (!r.ok) return undo(`pointing ${c.row.id} at ${c.wanted}: ${r.error}`);
      written.push(c.row);
    }
  } catch (e) {
    return undo(`a pointer write failed: ${(e as Error).message}`);
  }
  w.log(`  ~ ${identifier}: re-chained ${changes.map(say).join(", ")}`);
  // `changed` counts rows whose pointer moved, not statements: a row cleared then set is one.
  return { changed: changes.length };
}

/**
 * Bring one issue's row(s) to what Linear says.
 *
 * No row: a capture with the vector, the tags and the facets — unless a thought
 * already carries the text's fingerprint (a paste the header grammar did not
 * recognise: a leading space, a lower-cased identifier), which is adopted with
 * a facet patch — the facets that differ, so a holder the grammar still cannot
 * read is not re-patched every pass — and no model call; upsert_thought's own
 * `existed` is honoured the same way should the fingerprint arrive between.
 *
 * Rows: the HEAD is the row that already holds Linear's text, by fingerprint,
 * else the current one. The head's text is brought up (an edit with a fresh
 * vector and fresh tags, the facets over them as at capture) or its facets
 * patched (no model call); THEN the group is chained under it (chainRows) —
 * a pointer the database refuses is reported, never a reason the text did not
 * land. A text held by a thought outside this ticket's rows is refused before
 * any model call (holderOf), the facets patched WITHOUT advancing
 * linear_updated_at and `text_refused_by` naming the holder, so the plan keeps
 * the ticket stale — visible in --audit, retried each pass at the cost of one
 * lookup — until the holder is edited or gone (fourth review pass).
 */
export type SyncOutcome = { outcome: Outcome; noVector: boolean; twinsMarked: number; chainRefusal?: string; headWindow?: boolean; derived?: DerivedTally };

/**
 * What the embedder had to settle for, said on the line and counted in the
 * report, as the server's capture reply and reembed.ts's claim row say it: a
 * head-window vector standing in for a text the provider refused whole, and
 * windows that went in without their blurb. Silent before (thirteenth review
 * pass); reembed.ts --retry-fallbacks is the repair, and only a reader told can
 * reach for it.
 */
function caveat(e: { wholeContentFellBack?: boolean; wholeContentError?: string; contextFailures?: number } | undefined): string {
  if (!e) return "";
  const parts: string[] = [];
  if (e.wholeContentFellBack) parts.push(`the head window's vector stands in for the whole text (${e.wholeContentError ?? "no detail"}; reembed.ts --retry-fallbacks repairs it)`);
  if (e.contextFailures) parts.push(`${e.contextFailures} chunk(s) without context`);
  return parts.length ? ` — caveat: ${parts.join("; ")}` : "";
}

/**
 * The Writer's `support` hook (SMD-3896 PR 3): the store's recordSupport, a
 * short write of its own, as this tool's actor with write scope stated, as its
 * priorities are stated; the section's text names the record's fingerprint.
 */
export const sectionSupport = (store: Pick<SqlStore, "recordSupport">, actor: Actor): NonNullable<Writer["support"]> =>
  (thought, record, text) => store.recordSupport({ thought, record, actor, scope: "write", textWritten: text });

/**
 * The metadata the egress gate judges an edit of a stored row by, for the
 * issue's text and a section's alike: the row's metadata with the facets over
 * it, or, when the stored metadata is present and is no JSON object (a raw
 * writer's string, number, boolean or array, as the gate's unreadableMetadata
 * reads it), that metadata as it is, so the gate reads its units as unknown
 * and a deny term refuses the text (SMD-4499's rule). Spread, a string became
 * an object keyed by character, an array one keyed by index, and a number or
 * a boolean nothing, and a deny term missed the row (SMD-5763). The gate's
 * subject alone: what the edit writes is still facetPatch's.
 */
export function gateMetadata(stored: Record<string, unknown> | null | undefined, facets: Record<string, unknown>): Record<string, unknown> {
  if (unreadableMetadata({ kind: "edit", metadata: stored ?? undefined }) !== null) return stored as Record<string, unknown>;
  return { ...(stored ?? {}), ...facets };
}

/**
 * A ticket's dated sections as thoughts of their own beside its head row
 * (SMD-2059): each part found by its identity (`SMD-N#<slug>`) — this tool's
 * row from an earlier pass or the ingester's, either way — then judged as the
 * ticket's own text is: same text, a facet patch or nothing; new or moved
 * text, a vector and tags and a capture `derived_from` the head (or an edit of
 * the part's row); a text another thought holds, refused and said. The
 * canonical, the `child_of` link and the identity land through the structure
 * hook, which takes the identity for the row as it does for the head. Not on
 * a brain before 053 (no `holderOfIdentity`), never on a dry run (the caller
 * returns before this).
 */
async function syncDerived(w: Writer, headId: string, parts: readonly Derived[]): Promise<DerivedTally> {
  const t = noDerived();
  if (!parts.length || !w.holderOfIdentity || !w.structure) return t;
  for (const part of parts) {
    const label = part.identity.key;
    const content = part.text;
    // The section's support record (SMD-3896 PR 3): derived_from the head, in
    // one set, complete (partSupport), once its row stands — captured, edited,
    // patched or as it was; the same record again writes nothing. Counted in
    // the pass's tally. A refusal is the record's own, said for each section; a
    // raise is the value UNAVAILABLE (supportUnavailable), a fault every section
    // meets alike (a role without the support group, say), so it is said once a
    // pass, and the report counts every section it met (review pass 1: it was
    // said raw for every section, uncounted, and not at all under --quiet). The
    // pass goes on either way: the section stands without its record.
    const supported = async (id: string): Promise<void> => {
      if (!w.support) return;
      let s: SupportWrite;
      let fault: string | undefined;
      try {
        s = await w.support(id, partSupport(headId), content);
      } catch (e) {
        s = supportUnavailable(e);
        fault = (e as Error).message.split("\n")[0];
      }
      const key = supportCounted(s);
      const tally = w.supportTally;
      tally?.counts.set(key, (tally.counts.get(key) ?? 0) + 1);
      if (s.ok) return;
      if (s.error !== "UNAVAILABLE") { w.log(`  ! ${label}: its support record was ${supportSaid(s)}; the section stands`); return; }
      if (tally && tally.fault !== undefined) return;
      if (tally) tally.fault = `${supportSaid(s)}${fault ? `: ${fault}` : ""}`;
      w.log(`  ! ${label}: its support record was ${supportSaid(s)}${fault ? `: ${fault}` : ""}; the section stands (said once a pass; the pass report counts every section it met)`);
    };
    const facets = { ...part.facets, source: LINEAR_SYSTEM };
    const structure: Structure = { identity: part.identity, canonical: part.canonical, links: part.links, mentions: part.mentions };
    const row = await w.holderOfIdentity(part.identity.system, part.identity.key);
    // A section the brain forgot, with no row standing there (one reinstated
    // has): left out, its edits in Linear included (SMD-1723 review pass 8:
    // it was captured again, or refused and failed the ticket every pass).
    if (!row && w.forgotten?.has(identityHash(part.identity.key))) { w.log(`  ~ ${label}: forgotten; not written`); t.refused++; continue; }
    const fp = await w.fingerprintOf(content);
    if (row && (row.content === content || (fp !== null && row.fingerprint === fp))) {
      const patch = facetPatch(row.metadata ?? {}, facets);
      if (patch) {
        const r = await w.store.updateThought({ id: row.id, metadataPatch: patch, actor: w.actor });
        if (!r.ok) throw new Error(`section ${label}: patching ${row.id}: ${r.error}`);
        w.log(`  · ${label}: facets patched (${Object.keys(patch).join(", ")})`);
      }
      await w.structure(row.id, structure);
      await supported(row.id);
      t[patch ? "patched" : "unchanged"]++;
      continue;
    }
    // The text held by another thought — a near-twin section (016's fingerprint
    // folds case and whitespace; the adapter's same-text rule is exact), a
    // paste — is refused HERE, before a model call is paid and before a capture
    // could merge this part's facets onto that row wholesale; the ticket path
    // asks the same question first (second review pass, independent read: the
    // `existed` refusal below cost two model calls and a facet ping-pong on the
    // holder every pass). One holder this refuses that it should adopt: this
    // part's own row from a pass whose structure write failed after the
    // capture below (two statements, not one transaction) — identity-less,
    // refused on every later visit. Adopting an unclaimed holder, as the
    // ticket path adopts a paste, is SMD-2075 (third review pass).
    const holder = fp !== null ? await w.holderOf(fp) : null;
    if (holder && holder.id !== row?.id) { w.log(`  ! ${label}: the section's text is held by ${holder.id}, which is not this section's row; not written (DUPLICATE_CONTENT)`); t.refused++; continue; }
    // New or moved text: the vector and the tags, gated as the ticket's own text
    // is — an edit judged with the row's own metadata under the facets, as the
    // ticket's edit is (first review pass, independent read); metadata that is
    // no object reaches the gate as it is (gateMetadata, SMD-5763).
    const subject: EgressSubject = { kind: row ? "edit" : "capture", actor: w.actor.name, metadata: gateMetadata(row?.metadata, facets), content };
    const g = decideCalls(subject, w.cfg, w.cfg.egress);
    const embedded = g.embeddings.allowed ? await w.embed(content, subject) : undefined;
    // The model's `status` is a workflow guess about a ticket; a section is
    // an observation and has none — the tag is dropped, where the ticket's
    // path lets Linear's own `status` facet override it.
    const { status: _status, ...tags } = g.chat.allowed ? await w.tags(content, subject) : metadataRefused();
    const actor: Actor = { ...w.actor, ...(g.record ? { egress: g.record } : {}) };
    if (row) {
      // 061: the windows' and the tags' recipes ride the edit (SMD-1731).
      const r = await w.store.updateThought({ id: row.id, content, metadataPatch: facetPatch(row.metadata ?? {}, { ...tagsOverExisting(tags, row.metadata ?? {}), ...facets }) ?? undefined, embedding: embedded?.embedding, chunks: embedded?.chunks, actor, embeddingModel: embedded?.model, lineage: captureLineage(w.cfg, embedded, tags) });
      if (!r.ok && r.error === "DUPLICATE_CONTENT") { w.log(`  ! ${label}: the section's text is held by another thought (DUPLICATE_CONTENT); its row left as it was`); t.refused++; continue; }
      if (!r.ok) throw new Error(`section ${label}: updating ${row.id}: ${r.error}`);
      await w.structure(row.id, structure);
      await supported(row.id);
      w.log(`  ~ ${label}: updated${embedded ? "" : " WITHOUT a vector (egress refused)"}`);
      t.updated++;
      continue;
    }
    // The facets over the tags, as at a ticket's capture: `type: observation` is the adapter's word, not the model's guess.
    const captured = await w.store.captureThought({ content, payload: { metadata: { ...tags, ...facets } }, chunks: embedded?.chunks ?? [], actor, embedding: embedded?.embedding ?? null, embeddingModel: embedded?.model, derivedFrom: [headId], lineage: captureLineage(w.cfg, embedded, tags) });
    // The text landed on another row in the window since the look above (a
    // race): a thought holds ONE identity (thought_sources' key is the
    // thought), so taking it would re-key that row — and two same-text parts
    // would re-key one row between their identities every pass (first review
    // pass, independent read). Refused and said, as the ticket path refuses an
    // outside holder; the facets the capture merged onto the row stand.
    if (captured.existed === true) { w.log(`  ! ${label}: ${captured.id} took the section's text in the last instant under another identity or none; not taken`); t.refused++; continue; }
    await w.structure(captured.id, structure);
    await supported(captured.id);
    w.log(`  + ${label}: captured${embedded ? "" : " WITHOUT a vector (egress refused)"}`);
    t.captured++;
  }
  return t;
}

/** One ticket: its row (below), then its dated sections beside the settled head (SMD-2059); the sections' tally rides the outcome. */
export async function syncIssue(w: Writer, issue: LinearIssue, rows: BrainRow[]): Promise<SyncOutcome> {
  const derived = noDerived();
  const r = await syncTicket(w, issue, rows, derived);
  return { ...r, derived };
}

async function syncTicket(w: Writer, issue: LinearIssue, rows: BrainRow[], derived: DerivedTally): Promise<SyncOutcome> {
  // One mapping, the adapter's: the text, the facets and the structure of one issue (SMD-1867).
  const mapped = linearAdapter.map(issue);
  const content = mapped.text;
  const facets = mapped.facets;
  const structure: Structure = { identity: mapped.identity, canonical: mapped.canonical, links: mapped.links, mentions: mapped.mentions, ...(mapped.keepLinks ? { keepLinks: mapped.keepLinks } : {}) };
  // The structure lands on the row that holds the ticket once the row is
  // settled — after a capture, an adoption, a patch or an edit; not on a dry
  // run. A failure here is the pass's to report for this issue, as a write's is.
  const recordOn = async (thoughtId: string): Promise<void> => {
    if (w.dryRun || !w.structure) return;
    try {
      await w.structure(thoughtId, structure);
      // …and the ticket's dated sections beside it (SMD-2059), inside the same
      // recovery: a part that fails clears the watermark as a failed structure
      // does, so the next pass fetches the ticket and tries the parts again.
      const parts = await syncDerived(w, thoughtId, mapped.derived ?? []);
      for (const k of Object.keys(parts) as Outcome[]) derived[k] += parts[k];
    } catch (e) {
      // The row already carries this pass's watermark, so the next scheduled
      // pass would read the ticket as unchanged and never retry the structure
      // (fourth review pass, independent read). The watermark comes off, the
      // ticket reads stale, the next pass fetches it and records the structure
      // again; the error still fails this issue in the report.
      // …from every row of the group that carries one, not the head alone:
      // the plan judges staleness by the group's newest watermark, so a twin
      // still carrying this pass's would read the ticket as unchanged and the
      // recovery would do nothing (fifth review pass, independent read).
      const carriers = [thoughtId, ...rows.filter((r) => r.id !== thoughtId && typeof r.metadata?.linear_updated_at === "string").map((r) => r.id)];
      const failed: string[] = [];
      for (const id of carriers) {
        const back = await w.store.updateThought({ id, metadataPatch: { linear_updated_at: null }, actor: w.actor });
        if (!back.ok) failed.push(`${id}: ${back.error}`);
      }
      // The cause's code rides along: a part's OB005 (its text forgotten) is the
      // pass's `forgotten`, not an error (SMD-1723 review pass 8).
      throw Object.assign(new Error(`structure on ${thoughtId}: ${(e as Error).message}${failed.length ? ` (and clearing the watermark failed on ${failed.join(", ")})` : ` (watermark cleared on ${carriers.length} row(s); retried next pass)`}`), { errno: (e as { errno?: string }).errno });
    }
  };
  const fp = await w.fingerprintOf(content);
  const holds = (row: BrainRow) => row.content === content || (fp !== null && row.fingerprint === fp);
  const actorWith = (record: ReturnType<typeof decideCalls>["record"]): Actor => ({ ...w.actor, ...(record ? { egress: record } : {}) });
  const said = (patch: Record<string, unknown> | null) => (patch ? Object.keys(patch).join(", ") : "");
  // The facets without the watermark: what a refused text carries, so the plan revisits it.
  const facetsSansWatermark = Object.fromEntries(Object.entries(facets).filter(([k]) => k !== "linear_updated_at"));

  if (rows.length === 0) {
    const elsewhere = fp !== null ? await w.holderOf(fp) : null;
    // A holder claimed by ANOTHER ticket is not adopted — as the rows branch
    // refuses it — rather than re-keyed under this one (sixth review pass).
    const claimedBy = elsewhere ? ticketIdentifier(elsewhere) : null;
    if (elsewhere && claimedBy !== null && claimedBy !== issue.identifier) {
      w.log(`  ! ${issue.identifier}: the text is held by ${elsewhere.id}, claimed as ${claimedBy}; not adopted`);
      return { outcome: "refused", noVector: false, twinsMarked: 0 };
    }
    if (elsewhere) {
      const patch = facetPatch(elsewhere.metadata ?? {}, facets);
      if (!patch) { await recordOn(elsewhere.id); return { outcome: "unchanged", noVector: false, twinsMarked: 0 }; }
      if (w.dryRun) { w.log(`  · ${issue.identifier}: would adopt ${elsewhere.id}, which already holds the text (${said(patch)})`); return { outcome: "patched", noVector: false, twinsMarked: 0 }; }
      const r = await w.store.updateThought({ id: elsewhere.id, metadataPatch: patch, actor: w.actor });
      if (!r.ok) throw new Error(`adopting ${elsewhere.id}: ${r.error}`);
      await recordOn(elsewhere.id);
      w.log(`  · ${issue.identifier}: adopted ${elsewhere.id}, which already held the text (${said(patch)})`);
      return { outcome: "patched", noVector: false, twinsMarked: 0 };
    }
    // One subject for the gate, the embedder and the tags, so the call is
    // judged under the subject the audit row records (second review pass).
    const subject: EgressSubject = { kind: "capture", actor: w.actor.name, metadata: facets, content };
    const g = decideCalls(subject, w.cfg, w.cfg.egress);
    if (w.dryRun) { w.log(`  + ${issue.identifier}: would capture (${g.embeddings.allowed ? "with" : "WITHOUT"} a vector)`); return { outcome: "captured", noVector: !g.embeddings.allowed, twinsMarked: 0 }; }
    const [embedded, tags] = await Promise.all([
      g.embeddings.allowed ? w.embed(content, subject) : Promise.resolve(undefined),
      g.chat.allowed ? w.tags(content, subject) : Promise.resolve(metadataRefused()),
    ]);
    // Asked once more, after the model calls: a row holding this text written
    // meanwhile would take a wholesale merge of a fallback or a refusal marker
    // over its real tags through upsert_thought's `existed` path; found here it
    // takes the facets alone (thirteenth review pass). The window between this
    // look and the write remains, and `existed` below says when it was hit.
    const late = fp !== null ? await w.holderOf(fp) : null;
    if (late) {
      const patch = facetPatch(late.metadata ?? {}, facets);
      if (patch) {
        const r = await w.store.updateThought({ id: late.id, metadataPatch: patch, actor: w.actor });
        if (!r.ok) throw new Error(`adopting ${late.id}: ${r.error}`);
      }
      await recordOn(late.id);
      w.log(`  · ${issue.identifier}: adopted ${late.id}, which took the text while the tags were extracted (${said(patch)})`);
      return { outcome: "patched", noVector: false, twinsMarked: 0 };
    }
    // The facets last: Linear's word on status and project beats a tag the model guessed.
    const captured = await w.store.captureThought({
      content,
      payload: { metadata: { ...tags, ...facets } },
      chunks: embedded?.chunks ?? [],
      actor: actorWith(g.record),
      embedding: embedded?.embedding ?? null,
      embeddingModel: embedded?.model,
      // 061: the windows' and the tags' recipes, recorded with the write (SMD-1731).
      lineage: captureLineage(w.cfg, embedded, tags),
    });
    await recordOn(captured.id);
    if (captured.existed === true) {
      // 035: the text was there after all — written in the window after the
      // second look — and the tag set went over that row's tags wholesale,
      // which for a fallback or a refusal is the clobber tagsOverExisting
      // prevents on the edit path. Said plainly, with the row, so the operator
      // can look; the window is a race this tool cannot close from outside.
      // Which tags merged: a refusal's or an outage's marker alone leaves the row's own tags standing (SMD-2888); a fallback set is placeholders.
      const which = !("metadata_extraction_failed" in tags) ? ""
        : tags.metadata_extraction_failed === "egress_denied" ? " (no tags — the gate refused the chat call; the row's own tags stand, beside the marker)"
        : tags.topics === undefined && tags.type === undefined ? " (no tags — the chat call failed; the row's own tags stand, beside the marker)"
        : " (a FALLBACK set — check that row's tags)";
      w.log(`  ! ${issue.identifier}: ${captured.id} took the text in the last instant; the fresh tags${which} and the facets merged onto it`);
      return { outcome: "patched", noVector: false, twinsMarked: 0 };
    }
    w.log(`  + ${issue.identifier}: captured${embedded ? "" : " WITHOUT a vector (egress refused)"}${caveat(embedded)}`);
    return { outcome: "captured", noVector: !embedded, twinsMarked: 0, headWindow: embedded?.wholeContentFellBack === true };
  }

  // The thought holding the new text, when none of this ticket's rows does. A
  // hand paste of THIS ticket made after its row was adopted (the header
  // grammar, no claim; the scheduled path did not scan for it because nothing
  // was missing) is not an outside holder: it is folded in as the head, so it
  // is chained and the ticket has one current answer, where refusing it every
  // pass left Backlog in one row and Done in the other for good (fifth pass).
  let group = rows;
  let outside: BrainRow | null = null;
  if (!rows.some(holds) && fp !== null) {
    const holder = await w.holderOf(fp);
    if (holder && !rows.some((r) => r.id === holder.id)) {
      // Ours when it reads as this ticket OR as nothing (a paste the grammar
      // cannot read — a leading space — is still this ticket's text, exactly;
      // the no-row branch adopts the same row, and the two must agree — sixth
      // pass); another ticket's claim on the same text is the outside case.
      const claimedBy = ticketIdentifier(holder);
      if (claimedBy === null || claimedBy === issue.identifier) group = [holder, ...rows];
      else outside = holder;
    }
  }
  const head = group.find(holds) ?? group[0];
  const order = [head, ...group.filter((r) => r !== head)];
  const chain = async (): Promise<Pick<SyncOutcome, "twinsMarked" | "chainRefusal">> => {
    const c = await chainRows(w, issue.identifier, order);
    if (c.refusal) w.log(`  ! ${issue.identifier}: chain left as it was — ${c.refusal}`);
    return { twinsMarked: c.changed, ...(c.refusal ? { chainRefusal: c.refusal } : {}) };
  };
  // A refusal recorded earlier, on the head or on a twin, is cleared once the
  // head holds the text: nothing is refused any more (fifth review pass).
  const clearRefusals = async (): Promise<void> => {
    for (const r of group) {
      const clear = refusalClear(r.metadata);
      if (r === head || !Object.keys(clear).length) continue;
      if (w.dryRun) { w.log(`  · ${issue.identifier}: would clear text_refused_by on ${r.id}`); continue; }
      const u = await w.store.updateThought({ id: r.id, metadataPatch: clear, actor: w.actor });
      if (!u.ok) throw new Error(`clearing text_refused_by on ${r.id}: ${u.error}`);
    }
  };
  const staleRefusal = refusalClear(head.metadata);

  if (holds(head)) {
    const where = head !== rows[0] ? ` on ${head.id}, which already holds the text` : "";
    // One question of the row: what differs between what it holds and the
    // facets plus the refusal clear. No model call on this branch: the text is
    // already Linear's, and a row whose tags fell back at capture is SMD-2298's
    // retag worker's to repair, for every thought — not this sync's for ticket
    // rows alone (the branch that did it here left before the merge).
    const patch = facetPatch(head.metadata ?? {}, { ...facets, ...staleRefusal });
    if (!patch) { await recordOn(head.id); await clearRefusals(); return { outcome: "unchanged", noVector: false, ...(await chain()) }; }
    if (w.dryRun) { w.log(`  · ${issue.identifier}: would patch ${said(patch)}${where}`); await clearRefusals(); return { outcome: "patched", noVector: false, ...(await chain()) }; }
    const r = await w.store.updateThought({ id: head.id, metadataPatch: patch, actor: w.actor });
    if (!r.ok) throw new Error(`patching ${head.id}: ${r.error}`);
    await recordOn(head.id);
    w.log(`  · ${issue.identifier}: facets patched (${said(patch)})${where}`);
    await clearRefusals();
    return { outcome: "patched", noVector: false, ...(await chain()) };
  }
  const patch = facetPatch(head.metadata ?? {}, facets);

  // A thought outside this ticket's rows holds the new text: the edit would be
  // refused as DUPLICATE_CONTENT, so no model call is made. The facets land
  // without the watermark, and the holder is named on the row — once: a
  // refusal already recorded costs the lookup and no write (fifth pass).
  // Nor `children` (SMD-5218 review pass 4): the links they name are recorded
  // with the text, and a facet landed without them would read level with the
  // census, so a parent re-read only for a rename would never be read again
  // for its children.
  const refuse = async (holder: string | null): Promise<SyncOutcome> => {
    const named = holder ?? "unknown";
    const already = head.metadata?.text_refused_by === named;
    const parkedFacets = Object.fromEntries(Object.entries(facetsSansWatermark).filter(([k]) => k !== "children"));
    const parkedPatch = { ...(facetPatch(head.metadata ?? {}, parkedFacets) ?? {}), ...(already ? {} : { text_refused_by: named }) };
    if (Object.keys(parkedPatch).length === 0) { w.log(`  ! ${issue.identifier}: text still held by ${holder ?? "another thought"}; nothing new to record`); return { outcome: "refused", noVector: false, ...(await chain()) }; }
    if (w.dryRun) { w.log(`  ! ${issue.identifier}: text held by ${holder ?? "another thought"} — would patch ${said(parkedPatch)}, text left`); return { outcome: "refused", noVector: false, ...(await chain()) }; }
    const parked = await w.store.updateThought({ id: head.id, metadataPatch: parkedPatch, actor: w.actor });
    if (!parked.ok) throw new Error(`recording the refusal on ${head.id}: ${parked.error}`);
    w.log(`  ! ${issue.identifier}: text held by ${holder ?? "another thought"} (DUPLICATE_CONTENT) — facets patched, text left, stays stale until the holder moves`);
    return { outcome: "refused", noVector: false, ...(await chain()) };
  };
  if (outside) return refuse(outside.id);

  // The text moved: judged as an edit of THIS row — its own source and tags.
  // The tags are extracted again with the vector: the people, topics and
  // action items were the OLD text's, and a fallback tag set from a provider
  // outage would otherwise stand on current text forever (third review pass).
  // The whole facet set goes over the tags, as at capture — a `status` or an
  // `issue` the model read out of the description must not win (fourth) —
  // and a stale failure marker the fresh tags do not carry is nulled, the
  // nearest a shallow merge comes to removing it. The gate judges the row's own
  // metadata under the facets, or metadata that is no object as it is
  // (gateMetadata, SMD-5763).
  const subject: EgressSubject = { kind: "edit", actor: w.actor.name, metadata: gateMetadata(head.metadata, facets), content };
  const g = decideCalls(subject, w.cfg, w.cfg.egress);
  if (w.dryRun) { w.log(`  ~ ${issue.identifier}: would update the text (${g.embeddings.allowed ? "re-embedded" : "WITHOUT a vector"}, ${g.chat.allowed ? "re-tagged" : "tags NOT re-extracted"})${patch ? ` and patch ${said(patch)}` : ""}`); return { outcome: "updated", noVector: !g.embeddings.allowed, ...(await chain()) }; }
  // The vector first, the tags after: an embedder that throws (a provider
  // answering no vector) fails the edit — Daemonic Brain's rule, only an egress
  // refusal stores a row bare — and paid for no chat call it would have thrown
  // away (tenth review pass). A capture runs the two together because it keeps
  // both; here the second is worth making only once the first is in hand.
  const embedded = g.embeddings.allowed ? await w.embed(content, subject) : undefined;
  // Refused or fallen back: the marker, and every tag key the answer did not
  // set nulled — the OLD text's people, topics and action items must not stand
  // on the new text under a marker that says no extraction happened (fifth
  // pass said the marker; the eleventh found the old tags still standing). A
  // full answer clears what it leaves out too, a list to [] and a type key to
  // null, where the row holds one: a person the new text no longer names, or
  // an earlier alias's type_raw, must not stand beside the new tags under a
  // tags row recorded at the new text (SMD-4503; the re-tag worker's rule).
  const tags = tagsOverExisting(g.chat.allowed ? await w.tags(content, subject) : metadataRefused(), head.metadata ?? {});
  const clearRefusal = refusalClear(head.metadata);
  // Only what differs is sent, as the patch branch sends it: a merge would
  // persist a `metadata_extraction_failed: null` key on every edited row that
  // never carried a marker, and every facet whether it moved or not
  // (thirteenth review pass).
  const editPatch = facetPatch(head.metadata ?? {}, { ...tags, ...clearRefusal, ...facets });
  const r = await w.store.updateThought({
    id: head.id,
    content,
    metadataPatch: editPatch ?? undefined,
    embedding: embedded?.embedding,
    chunks: embedded?.chunks,
    actor: actorWith(g.record),
    embeddingModel: embedded?.model,
    // 061: the windows' and the tags' recipes ride the edit (SMD-1731).
    lineage: captureLineage(w.cfg, embedded, tags),
  });
  // The holder arrived between the lookup and the edit (or is unfingerprinted): the same refusal.
  if (!r.ok && r.error === "DUPLICATE_CONTENT") return refuse(null);
  if (!r.ok) throw new Error(`updating ${head.id}: ${r.error}`);
  await recordOn(head.id);
  w.log(`  ~ ${issue.identifier}: updated${embedded ? "" : " WITHOUT a vector (egress refused)"}${editPatch ? ` (${said(editPatch)})` : ""}${caveat(embedded)}`);
  // The twins' refusal markers too, as the patch branch does (eighth review pass).
  await clearRefusals();
  return { outcome: "updated", noVector: !embedded, headWindow: embedded?.wholeContentFellBack === true, ...(await chain()) };
}

/**
 * One pass: census, plan, fetch, write. `only` names identifiers to sync
 * whatever the plan says of them — an operator asking for one ticket by name
 * means it, so an `unchanged` one is fetched and compared all the same, and a
 * name the census does not hold is reported rather than dropped (third review
 * pass). `readRows` is how the brain's ticket rows are read — readTicketRows
 * over a connection, or a fake in the self-check.
 */
/** How the brain's ticket rows are read: with or without the header scan, and with the claimed rows already read when a caller has them. */
export type ReadRows = (scanHeaders: boolean, claimed?: BrainRow[]) => Promise<BrainRow[]>;

/**
 * The board and the brain, side by side: the census, the ticket rows and the
 * plan — the front half of a pass, and the whole of --audit, one definition
 * (sixth review pass; the audit branch had a second copy that already differed
 * in one rule). The claimed rows first; when the plan over them misses an
 * identifier, the hand captures too (the header scan) and the plan again — a
 * paste is the one thing that could hold a missing ticket, and it must be
 * adopted, not captured beside (fourth review pass). `scan` reads both from the
 * start (--full, --audit).
 */
export type Board = { initiative: string; projects: { id: string; name: string }[] };

export async function planBoard(opts: { gql: Gql; readRows: ReadRows; readForgotten?: () => Promise<ReadonlySet<string>>; initiative: string; full: boolean; scan?: boolean; board?: Board }) {
  // A board the caller resolved already (main's preflight) is not asked for twice (seventh review pass).
  const { initiative, projects } = opts.board ?? await initiativeProjects(opts.gql, opts.initiative);
  const census = await censusOf(opts.gql, projects.map((p) => p.id));
  const scanFirst = opts.scan || opts.full;
  const claimed = await opts.readRows(scanFirst);
  let groups = groupTicketRows(claimed);
  const forgotten: ReadonlySet<string> = opts.readForgotten ? await opts.readForgotten() : new Set<string>();
  let plan = planPass(census, groups, opts.full, forgotten);
  // …and when anything is to be fetched at all, not only when something is
  // missing: a hand paste of an ADOPTED ticket whose text is not Linear's
  // current text is found by no fingerprint, so a stale ticket's pass must see
  // it to chain it (thirteenth review pass). A pass with nothing to fetch still
  // pays the claimed read alone.
  if (!scanFirst && plan.fetch.length > 0) {
    groups = groupTicketRows(await opts.readRows(true, claimed));
    plan = planPass(census, groups, opts.full, forgotten);
  }
  return { initiative, projects, census, groups, plan, forgotten };
}

export async function runPass(opts: { gql: Gql; readRows: ReadRows; readForgotten?: () => Promise<ReadonlySet<string>>; writer: Writer; initiative: string; full: boolean; only?: string[]; board?: Board }): Promise<PassReport> {
  const { initiative, projects, census, groups, plan, forgotten } = await planBoard(opts);
  const tally: Record<Outcome, number> = { captured: 0, updated: 0, patched: 0, unchanged: 0, refused: 0 };
  const report: PassReport = { initiative, projects: projects.length, census: census.length, plan, tally, derived: noDerived(), twinsMarked: 0, noVector: 0, errors: [], chainRefusals: [], headWindow: 0, listed: census.map((c) => c.identifier) };
  // The sections' support records, counted for this pass alone (SMD-3896 PR 3 review pass 1).
  const supportTally: SupportTally = { counts: new Map() };
  const writer: Writer = forgotten.size || opts.writer.support ? { ...opts.writer, ...(forgotten.size ? { forgotten } : {}), ...(opts.writer.support ? { supportTally } : {}) } : opts.writer;
  const childrenPast = census.filter((c) => c.childrenMore).map((c) => c.identifier);
  if (childrenPast.length) report.childrenPast = childrenPast;
  let wanted = plan.fetch;
  if (opts.only) {
    const listed = new Set(census.map((c) => c.identifier));
    for (const name of opts.only) if (!listed.has(name)) report.errors.push({ identifier: name, error: "not in the census — no such issue in the board's projects" });
    // A forgotten ticket stays out though named (SMD-1723 review pass 8): reinstating it is the way back.
    const left = new Set(plan.forgotten);
    for (const name of opts.only) if (left.has(name)) { (report.forgotten ??= []).push(name); opts.writer.log(`  ~ ${name}: forgotten; left out though named`); }
    wanted = opts.only.filter((name) => listed.has(name) && !left.has(name));
  }
  if (wanted.length === 0) return report;
  const { issues, failed } = await fetchIssues(opts.gql, wanted);
  for (const f of failed) { report.errors.push(f); opts.writer.log(`  ! ${f.identifier}: ${f.error}`); }
  for (const [i, issue] of issues.entries()) {
    if (opts.writer.stopping?.()) { report.stopped = issues.length - i; break; }
    try {
      const r = await syncIssue(writer, issue, groups.get(issue.identifier) ?? []);
      tally[r.outcome]++;
      for (const k of Object.keys(report.derived) as Outcome[]) report.derived[k] += r.derived?.[k] ?? 0;
      report.twinsMarked += r.twinsMarked;
      if (r.noVector) report.noVector++;
      if (r.chainRefusal) report.chainRefusals.push({ identifier: issue.identifier, refusal: r.chainRefusal });
      if (r.headWindow) report.headWindow++;
    } catch (e) {
      if ((e as { errno?: string }).errno === "OB005") {
        (report.forgotten ??= []).push(issue.identifier);
        opts.writer.log(`  ~ ${issue.identifier}: its text was forgotten; nothing written`);
        continue;
      }
      report.errors.push({ identifier: issue.identifier, error: (e as Error).message });
      opts.writer.log(`  ! ${issue.identifier}: ${(e as Error).message}`);
    }
  }
  if (supportTally.counts.size) report.support = supportTally;
  return report;
}

/**
 * What the refusal of an endpoint refused wholesale advises, after its reason: the local knobs, this writer's allow
 * term, or --allow-refused; under a policy that did not parse, which no term passes until it does, unparsedRemedy's
 * text in place of the allow term (SMD-5749).
 */
export function wholesaleAdvice(policy: Pick<EgressPolicy, "problems">): string {
  const allowRefused = "pass --allow-refused to land every ticket without the refused call's result on purpose.";
  const unparsed = unparsedRemedy(policy, { local: "declare the endpoint local (OB1_LLM_LOCAL=1 / OB1_CHAT_LOCAL=1) when it is", opens: true });
  if (unparsed) return `${unparsed}; or ${allowRefused}`;
  return `Declare the endpoint local (OB1_LLM_LOCAL=1 / OB1_CHAT_LOCAL=1) when it is, allow this writer (OB1_EGRESS_ALLOW=actor:${ACTOR_NAME}), or ${allowRefused}`;
}

export function formatReport(r: PassReport, dryRun: boolean): string {
  const p = r.plan;
  const lines = [
    `  board: ${r.initiative} — ${r.projects} project(s), ${r.census} issue(s)`,
    `  plan: ${p.missing.length} missing, ${p.stale.length} stale, ${p.unchanged} unchanged${p.forgotten.length ? `, ${p.forgotten.length} forgotten (left out)` : ""}${p.extra.length ? `, ${p.extra.length} extra in the brain (${p.extra.slice(0, 8).join(", ")}${p.extra.length > 8 ? ", …" : ""})` : ""}`,
    `  ${dryRun ? "would write" : "wrote"}: captured ${r.tally.captured}  updated ${r.tally.updated}  patched ${r.tally.patched}  unchanged ${r.tally.unchanged}${r.twinsMarked ? `  pointers re-chained ${r.twinsMarked}` : ""}${r.noVector ? `  without a vector ${r.noVector}` : ""}`,
  ];
  if (r.tally.refused) lines.push(`  refused: ${r.tally.refused} ticket(s) whose text another thought holds (DUPLICATE_CONTENT) — facets patched, text left, stale until the holder moves`);
  const d = r.derived;
  if (d.captured + d.updated + d.patched + d.unchanged + d.refused) lines.push(`  sections (dated, as their own thoughts): captured ${d.captured}  updated ${d.updated}  patched ${d.patched}  unchanged ${d.unchanged}${d.refused ? `  refused ${d.refused}` : ""}`);
  // Said under --quiet too, as the errors are: a fault every section met is one line here, counted (SMD-3896 PR 3).
  if (r.support?.counts.size) lines.push(`  sections' support records (SMD-3896): ${[...r.support.counts].map(([k, n]) => `${k} ${n}`).join(", ")}${r.support.fault ? ` — ${r.support.fault}; the sections stand` : ""}`);
  if (r.chainRefusals.length) lines.push(`  chain refusals: ${r.chainRefusals.length} — ${r.chainRefusals.slice(0, 5).map((c) => `${c.identifier}: ${c.refusal}`).join("; ")}`);
  if (r.headWindow) lines.push(`  head-window vectors: ${r.headWindow} row(s) the provider refused whole — reembed.ts --retry-fallbacks repairs them`);
  if (r.stopped) lines.push(`  stopped: ${r.stopped} issue(s) left for the next pass`);
  if (r.childrenPast?.length) lines.push(`  children past the bound: ${r.childrenPast.length} issue(s) with more than ${CHILDREN_BOUND} sub-issues — ${r.childrenPast.slice(0, 5).join(", ")}${r.childrenPast.length > 5 ? ", …" : ""}: those past it are no parent_of links (SMD-5218)`);
  if (r.forgotten?.length) lines.push(`  forgotten: ${r.forgotten.length} ticket(s) whose text was forgotten (forget_thought), nothing written — ${r.forgotten.slice(0, 5).join(", ")}`);
  if (r.errors.length) lines.push(`  errors: ${r.errors.length} — ${r.errors.slice(0, 5).map((e) => `${e.identifier}: ${e.error}`).join("; ")}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// A closed ticket's claims (SMD-3600, migration 118). After each pass, one
// call ends every unreleased claim, live or lapsed, on a ticket whose head the
// brain records as settled (Done, Canceled or a Duplicate) — so an agent that
// merged and never released no longer leaves its claim on every read naming
// the ticket (SMD-3599's `claimed`). The database decides which tickets, from
// the rows this tool writes (an importer's head, never a key's); this pass's
// moves are among them. A dry run lists the claims and writes nothing; an
// audit does not call it.
// ---------------------------------------------------------------------------

/** One claim the call ended (or, in a dry run, would end): 115's claim json and the ticket's status. */
export type ClosedClaim = { id: string; issue: string; piece: string | null; holder: string; state: string; expires_at: string; released_at: string | null; ticket_status: string | null; ticket_status_type?: string | null };
export type ClosedClaimsStep = { run: (opts: { run: string; dryRun: boolean }) => Promise<ClosedClaim[]> };
const RELEASE_FN = "release_closed_ticket_claims(text, boolean, jsonb)";

/**
 * The step, when this brain and role can take it — asked once at start, as
 * 053 is: the function (118), EXECUTE on it and SELECT and UPDATE on
 * work_claims (the closedclaims group). Otherwise why not, said once by the
 * caller; the claims stay until their holders release them.
 */
export async function closedClaimsStep(sql: SQL, actor: Actor): Promise<{ step: ClosedClaimsStep } | { off: string }> {
  const [r] = await sql`SELECT to_regprocedure(${RELEASE_FN}) IS NOT NULL AS ok`;
  if (!(r as { ok: boolean }).ok) return { off: "migration 118 is not applied on this brain (cd db && bun migrate.ts --url …)" };
  const [g] = await sql`SELECT has_function_privilege(${RELEASE_FN}, 'EXECUTE') AND has_table_privilege('work_claims', 'SELECT') AND has_table_privilege('work_claims', 'UPDATE') AS ok`;
  if (!(g as { ok: boolean }).ok) return { off: "this role lacks the closedclaims grant group (cd db && bun migrate.ts --url … --grant <role> --groups closedclaims)" };
  return {
    step: {
      run: async ({ run, dryRun }) => {
        const [x] = await sql`SELECT release_closed_ticket_claims(${run}::text, ${dryRun}::boolean, ${actorPayload(actor)}::jsonb) AS r`;
        return ((x as { r: { released: ClosedClaim[] } }).r.released) ?? [];
      },
    },
  };
}

/** The step after a pass: its line said, a failure said and counted (1) so the pass fails; nothing when off or stopping. */
export async function releaseClosedClaims(step: ClosedClaimsStep | null, o: { run: string; dryRun: boolean; stopping: boolean; log: (line: string) => void; warn: (line: string) => void }): Promise<number> {
  if (!step || o.stopping) return 0;
  try {
    const line = formatClosedClaims(await step.run({ run: o.run, dryRun: o.dryRun }), o.dryRun);
    if (line) o.log(line);
    return 0;
  } catch (e) {
    o.warn(`  claims on closed tickets not released: ${(e as Error).message.split("\n")[0]}`);
    return 1;
  }
}

/** The pass's line for the claims it ended, ten named; null when none. A claim's state is what it was: lapsed when its lease ran out before the release. */
export function formatClosedClaims(released: ClosedClaim[], dryRun: boolean): string | null {
  if (!released.length) return null;
  const was = (c: ClosedClaim) => (c.released_at === null ? c.state : Date.parse(c.expires_at) <= Date.parse(c.released_at) ? "lapsed" : "live");
  // The board's status name is its words: one line, bounded, its type when blank, as 118 writes it into the reason (review pass 1).
  const status = (c: ClosedClaim) => (c.ticket_status ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 60) || c.ticket_status_type || "";
  const named = released.slice(0, 10).map((c) => `${c.issue}${c.piece === null ? "" : ` ${JSON.stringify(c.piece)}`} by ${c.holder} (${was(c)}${status(c) ? `, ${status(c)}` : ""})`);
  return `  claims on closed tickets: ${dryRun ? "would release" : "released"} ${released.length} — ${named.join(", ")}${released.length > 10 ? ", …" : ""}`;
}

// ---------------------------------------------------------------------------
// The tickets' priorities (SMD-3666). Linear's priority and due day, which the
// head rows carry as facets (`priority`, `due_date`), stated through 116 on
// each ticket as this tool's actor — the source tier once the operator has
// declared it a priority source (docs/priority.md, decision 4), its kind's
// until then. Read from the rows, not the fetch, so every ticket is kept, a
// ticket synced before this step among them, and the same board again writes
// nothing. "No priority", or a word Linear's row does not hold, is unknown:
// the tool's statement is cleared. A statement written before the declaration
// (or after its withdrawal) is stated again, so its tier follows. A dry run
// counts and writes nothing; an audit does not call it.
// ---------------------------------------------------------------------------

/** One ticket head as the step reads it: Linear's label and due day off its facets, and this tool's open statement on the ticket, if any. */
export type PriorityHead = { issue: string; label: string | null; due: string | null; level: number | null; due_at: string | null; reason: string | null; source: boolean | null };
/** What the step does for one ticket: state Linear's level and due day, or clear the tool's statement. */
export type PriorityMove = { issue: string; act: "assert"; level: PriorityLevel; due: string | null; reason: string } | { issue: string; act: "clear" };
/** The step's count: statements written and cleared (would be, in a dry run), and each ticket 116 refused, with its code. */
export type PriorityTally = { asserted: number; cleared: number; refused: string[] };
export type PriorityStep = { run: (opts: { dryRun: boolean }) => Promise<PriorityTally> };

/**
 * The moves for the heads, pure: a known level not already stated as it stands — the level, the due day, the
 * reason, and the tier the tool's declaration gives it now (`declared`) — is stated; an unknown one with a statement
 * open is cleared; the rest are left.
 */
export function priorityMoves(heads: readonly PriorityHead[], declared: boolean): PriorityMove[] {
  const moves: PriorityMove[] = [];
  for (const h of heads) {
    const level = levelOf("linear", h.label);
    if (level === null) {
      if (h.level !== null) moves.push({ issue: h.issue, act: "clear" });
      continue;
    }
    const due = dueInstant(h.due);
    const reason = reasonOf("linear", h.label!);
    const sameDue = h.due_at === null ? due === null : due !== null && Date.parse(h.due_at) === Date.parse(due);
    if (h.level === level && sameDue && h.reason === reason && h.source === declared) continue;
    moves.push({ issue: h.issue, act: "assert", level, due, reason });
  }
  return moves;
}

/**
 * The step, when this brain and role can take it — asked once at start, as the closed-claims step is: 116's two
 * writers, and every privilege the priority grant group gives (priority-writers.ts; review pass 2: EXECUTE, which
 * PUBLIC holds, said nothing). Otherwise why not, said once by the caller; the tickets' priorities stay as facets.
 * `problem` is the check, a self-check's stub in its place.
 */
export async function priorityStep(sql: SQL, actor: Actor, problem: (sql: SQL) => Promise<string | null> = priorityWritersProblem): Promise<{ step: PriorityStep } | { off: string }> {
  const off = await problem(sql);
  if (off !== null) return { off };
  const env = { ...actorPayload(actor), scope: "write" };
  return {
    step: {
      run: async ({ dryRun }) => {
        // Every head this tool or the ingester wrote (`source` linear), with the tool's newest open statement on its
        // ticket: one per maker is open, and a key that gained an agent id since has a second maker key.
        const heads = (await sql`
          SELECT DISTINCT ON (h.issue) h.issue, t.metadata->>'priority' AS label, t.metadata->>'due_date' AS due,
                 a.level::int AS level, to_jsonb(a.due_at) #>> '{}' AS due_at, a.reason, a.maker_source AS source
            FROM ob1_ticket_head h
            JOIN thoughts t ON t.id = h.head_id
            LEFT JOIN priority_assertions a ON a.item_kind = 'ticket' AND a.item_key = h.issue AND a.closed_at IS NULL AND a.maker_name = ${actor.name}
           WHERE t.metadata->>'source' = ${LINEAR_SYSTEM}
           ORDER BY h.issue, a.asserted_at DESC NULLS LAST`) as PriorityHead[];
        const [d] = await sql`SELECT EXISTS (SELECT 1 FROM priority_sources WHERE label = ${actor.name} AND withdrawn_at IS NULL) AS declared`;
        const moves = priorityMoves(heads, (d as { declared: boolean }).declared);
        const tally: PriorityTally = { asserted: 0, cleared: 0, refused: [] };
        for (const m of moves) {
          if (dryRun) { tally[m.act === "assert" ? "asserted" : "cleared"]++; continue; }
          const [x] = (m.act === "assert"
            ? await sql`SELECT assert_priority('ticket', ${m.issue}::text, ${m.level}::int, ${m.due}::timestamptz, NULL::timestamptz, NULL::text, NULL::text, ${m.reason}::text, false, ${env}::jsonb) AS r`
            : await sql`SELECT clear_priority('ticket', ${m.issue}::text, ${env}::jsonb) AS r`) as { r: { outcome: string; code: string | null } }[];
          if (x.r.outcome === "refused") tally.refused.push(`${m.issue} ${x.r.code ?? "UNKNOWN"}`);
          else if (x.r.outcome === "asserted") tally.asserted++;
          else if (x.r.outcome === "cleared") tally.cleared++;
        }
        return tally;
      },
    },
  };
}

/** The step after a pass: its line said when it moved anything, a failure said and counted (1) so the pass fails; nothing when off or stopping. */
export async function statePriorities(step: PriorityStep | null, o: { dryRun: boolean; stopping: boolean; log: (line: string) => void; warn: (line: string) => void }): Promise<number> {
  if (!step || o.stopping) return 0;
  try {
    const t = await step.run({ dryRun: o.dryRun });
    if (t.asserted || t.cleared || t.refused.length) {
      o.log(`  ticket priorities: ${o.dryRun ? "would state" : "stated"} ${t.asserted}, ${o.dryRun ? "would clear" : "cleared"} ${t.cleared}${t.refused.length ? `, refused ${t.refused.length} (${t.refused.slice(0, 10).join(", ")}${t.refused.length > 10 ? ", …" : ""})` : ""}`);
    }
    return t.refused.length ? 1 : 0;
  } catch (e) {
    o.warn(`  ticket priorities not stated: ${(e as Error).message.split("\n")[0]}`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Self-check — the pure parts, and the write decisions against two fakes: a
// recording store (which call each state gets) and a small brain that keeps
// rows, judges DUPLICATE_CONTENT by fingerprint and refuses a cycle, so a
// scenario can be run to a fixpoint across passes.
// ---------------------------------------------------------------------------

/** 016's rule without the hash: enough for a fake to judge "same text" as the database would. */
function fakeFingerprint(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

type FakeRow = { content: string; metadata: Record<string, unknown>; supersedes: string | null; created_at: string | null };

/** A brain in memory: rows, the fingerprint rule, DUPLICATE_CONTENT and WOULD_CYCLE, and what a pass reads back. */
function fakeBrain(seed: Record<string, FakeRow>) {
  const rows = new Map(Object.entries(seed).map(([id, r]) => [id, { ...r }]));
  const holder = (fp: string, except?: string) => [...rows.entries()].find(([id, r]) => id !== except && fakeFingerprint(r.content) === fp)?.[0] ?? null;
  const reaches = (from: string | null, target: string): boolean => { let cur = from; const seen = new Set<string>(); while (cur && !seen.has(cur)) { if (cur === target) return true; seen.add(cur); cur = rows.get(cur)?.supersedes ?? null; } return false; };
  let next = 1;
  const writes: string[] = [];
  const store: Writer["store"] = {
    captureThought: async (o) => {
      const fp = fakeFingerprint(o.content);
      const existing = holder(fp);
      if (existing) { rows.get(existing)!.metadata = { ...rows.get(existing)!.metadata, ...o.payload.metadata }; writes.push(`capture→existed ${existing}`); return { id: existing, existed: true, supersedes: null }; }
      const id = `n${next++}`;
      rows.set(id, { content: o.content, metadata: o.payload.metadata, supersedes: null, created_at: "2026-09-30T00:00:00Z" });
      writes.push(`capture ${id}`);
      return { id, existed: false, supersedes: null };
    },
    updateThought: async (o) => {
      const row = rows.get(o.id);
      if (!row) return { ok: false, error: "NOT_FOUND" };
      if (o.content !== undefined && holder(fakeFingerprint(o.content), o.id)) { writes.push(`update ${o.id} content → DUPLICATE_CONTENT`); return { ok: false, error: "DUPLICATE_CONTENT" }; }
      if (o.provenance && o.provenance.supersedes !== undefined && o.provenance.supersedes !== null) {
        if (!rows.has(o.provenance.supersedes)) return { ok: false, error: "SUPERSEDES_NOT_FOUND" };
        if (o.provenance.supersedes === o.id || reaches(o.provenance.supersedes, o.id)) { writes.push(`update ${o.id} supersedes=${o.provenance.supersedes} → WOULD_CYCLE`); return { ok: false, error: "WOULD_CYCLE" }; }
      }
      if (o.content !== undefined) row.content = o.content;
      if (o.metadataPatch) row.metadata = { ...row.metadata, ...o.metadataPatch };
      if (o.provenance && o.provenance.supersedes !== undefined) row.supersedes = o.provenance.supersedes;
      writes.push(`update ${o.id}${o.content !== undefined ? " content" : ""}${o.metadataPatch ? " patch" : ""}${o.provenance ? ` supersedes=${o.provenance.supersedes}` : ""}`);
      return { ok: true, id: o.id };
    },
  };
  const brainRows = (): BrainRow[] => [...rows.entries()].map(([id, r]) => ({ id, content: r.content, metadata: r.metadata, created_at: r.created_at, supersedes: r.supersedes, fingerprint: fakeFingerprint(r.content) }));
  return { rows, store, writes, brainRows, fingerprintOf: async (t: string) => fakeFingerprint(t), holderOf: async (fp: string) => { const id = holder(fp); return id ? brainRows().find((r) => r.id === id)! : null; } };
}

/**
 * The files a module reaches through its relative imports, transitively —
 * `import … from "./x.ts"`, `import "./x.ts"`, `export … from "./x.ts"`, and a
 * dynamic `import("./x.ts")` with a literal specifier — as paths relative to
 * the repository root. A regex over the source, not a
 * bundler: Daemonic Brain's imports are static relative specifiers with their
 * extensions written, which is all this needs to hold the container's mount
 * to what the sync loads (third review pass).
 */
export function importClosure(entry: string, root: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    const abs = resolve(file);
    if (seen.has(abs)) return;
    seen.add(abs);
    // A file the mount does not carry is in the closure (that is the finding)
    // and cannot be read further — inside the container the ingester's
    // evals/ imports are exactly such files.
    if (!existsSync(abs)) return;
    // Comments first: a docblock that shows an import shape is not an import
    // (fourth review pass — this function's own example was walked to a
    // phantom db/x.ts).
    const src = readFileSync(abs, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+"(\.{1,2}\/[^"]+)"|(?:^|\n)\s*import\s+"(\.{1,2}\/[^"]+)"|\bimport\(\s*"(\.{1,2}\/[^"]+)"\s*\)/g)) {
      walk(resolve(dirname(abs), m[1] ?? m[2] ?? m[3]));
    }
  };
  walk(entry);
  return [...seen].map((f) => relative(root, f)).sort();
}

/** The directories the coordinator's image takes its files from (db/ by name, which db/test-coordinator.ts holds to the passes' graph, and server-portable/) — everything this file loads must be under one of them. */
export const CONTAINER_MOUNTS = ["db/", "server-portable/"] as const;

function selfCheck(): Promise<number> {
  let bad = 0;
  const ok = (cond: boolean, label: string) => { if (!cond) { console.error(`FAIL ${label}`); bad++; } };

  // The image's directories are the boundary: every file this tool loads,
  // transitively, sits under db/ or server-portable/ (third review pass — an
  // import of ingest-records.ts reached evals/ and scripts/, which the
  // container does not mount, and the sync would have failed at load).
  {
    const here = dirname(fileURLToPath(import.meta.url));
    const root = resolve(here, "..");
    const closure = importClosure(resolve(here, "sync-linear.ts"), root);
    const outside = closure.filter((f) => !CONTAINER_MOUNTS.some((m) => f.startsWith(m)));
    ok(closure.length > 10 && outside.length === 0, `every file the sync loads is under ${CONTAINER_MOUNTS.join(" or ")} — the directories the coordinator's image takes from (${closure.length} files; outside: ${outside.join(", ") || "none"})`);
    // The walker sees through: the ingester's closure DOES reach evals/ and
    // scripts/, so a sync that imported it would fail the line above.
    const ingester = importClosure(resolve(here, "ingest-records.ts"), root);
    ok(ingester.some((f) => f.startsWith("evals/")) && ingester.some((f) => f.startsWith("scripts/")) && ingester.includes("db/ingest-structure.ts"), `…and the walker finds the ingester's evals/ and scripts/ imports, so the rule has teeth (${ingester.length} files)`);
  }

  // The adapter's sample issue, with the description the hand-capture shape was asserted on.
  const issue: LinearIssue = { ...SAMPLE_ISSUE, description: "## Problem\n\nSee <issue id=\"x\" href=\"https://linear.app/…\">SMD-1730</issue> and SMD-1250.\n", createdAt: "2026-09-22T00:00:00.000Z" };
  const text = renderIssue(issue);
  ok(text === "SMD-1936 — The SQL-safety guard rail\nProject: Open Brain — Release Engineering & Fork Maintenance · Status: Backlog (backlog) · Priority: Low · Parent: none · Labels: infrastructure\nhttps://linear.app/siggymd/issue/SMD-1936/the-sql-safety\n\n## Problem\n\nSee SMD-1730 and SMD-1250.", "renders the hand-capture shape: header, facets, url, blank, body with autolinks stripped");
  ok(HEADER_RE.test(text), "…and the rendered text matches the header grammar");
  const two = renderIssue({ ...issue, labels: { nodes: [{ name: "infrastructure" }, { name: "Improvement" }] }, parent: { identifier: "SMD-1850" }, project: null, description: null });
  ok(two === "SMD-1936 — The SQL-safety guard rail\nProject: none · Status: Backlog (backlog) · Priority: Low · Parent: SMD-1850 · Labels: Improvement, infrastructure\nhttps://linear.app/siggymd/issue/SMD-1936/the-sql-safety", `labels sorted and comma-joined, a parent named, no project and no description spelled (${JSON.stringify(two.split("\n")[1])})`);
  ok(stripAutolinks("a <issue id=\"1\" href=\"h\">SMD-1</issue> b <issue>SMD-2</issue>") === "a SMD-1 b SMD-2", "every autolink element becomes its identifier");
  ok(stripAutolinks("<issues> keep </issues>") === "<issues> keep </issues>", "…and only that element (a longer tag name is not it)");

  const f = issueFacets(issue);
  ok(f.source === "linear" && f.issue === "SMD-1936" && f.status === "Backlog" && f.status_type === "backlog" && JSON.stringify(f.labels) === '["infrastructure"]' && f.parent === null && f.linear_updated_at === issue.updatedAt && f.archived_at === null, "facets: source, issue, status, type, labels, parent, updatedAt; archived_at null when live");
  ok(issueFacets({ ...issue, archivedAt: "2026-10-01T00:00:00.000Z" }).archived_at === "2026-10-01T00:00:00.000Z", "…archived_at when Linear archived it");
  ok(JSON.stringify(facetPatch({ ...f, archived_at: "2026-10-01T00:00:00.000Z" }, f)) === JSON.stringify({ archived_at: null }), "…and a restored issue's archived_at is patched away, not kept (second review pass)");

  ok(ticketIdentifier({ content: text, metadata: { source: "mcp" } }) === "SMD-1936", "a hand capture is a ticket row by its header");
  ok(ticketIdentifier({ content: "SMD-1903 — DONE 2026-09-22: the egress gate landed\nProject: X · Status: Done\nhttps://linear.app/x", metadata: {} }) === "SMD-1903", "…the three-line header with a status suffices");
  ok(ticketIdentifier({ content: "SMD-1903 — DONE 2026-09-22: the egress gate landed in Open Brain (PR #99).", metadata: {} }) === null, "a note that only opens with an identifier is not a ticket row");
  ok(ticketIdentifier({ content: "anything", metadata: { issue: "SMD-12" } }) === "SMD-12", "an adopted row is a ticket row by its claim, whatever its text");
  ok(ticketIdentifier({ content: "anything", metadata: { issue: "not an id" } }) === null, "…a claim that is not an identifier is ignored");
  ok(ticketIdentifier({ content: "anything", metadata: { issue: "SMD-12 (old)" } }) === "SMD-12", "…a claim with a suffix yields the identifier it opens with, not the whole string");

  const row = (id: string, content: string, metadata: Record<string, unknown>, created_at: string | null, supersedes: string | null): BrainRow => ({ id, content, metadata, created_at, supersedes, fingerprint: fakeFingerprint(content) });
  const groups = groupTicketRows([
    row("b", text, {}, "2026-09-22T00:00:00Z", null),
    row("a", text, {}, "2026-09-21T00:00:00Z", null),
    row("c", text, {}, "2026-09-22T00:00:00Z", null),
    row("n", "SMD-1936 — a note", {}, "2026-09-23T00:00:00Z", null),
  ]);
  ok(groups.size === 1 && groups.get("SMD-1936")!.map((r) => r.id).join("") === "bca", "grouped by identifier, newest first, ties by id; the note excluded");
  const chained = groupTicketRows([row("old", text, {}, "2026-09-21T00:00:00Z", "new"), row("new", text, {}, "2026-09-22T00:00:00Z", null)]).get("SMD-1936")!;
  ok(chained.map((x) => x.id).join(",") === "old,new", `the unsuperseded row is current though older — the chain is the truth (${chained.map((x) => x.id).join(",")})`);

  const census: Census = [{ identifier: "SMD-1936", updatedAt: "2026-09-22T01:00:00.000Z" }, { identifier: "SMD-2000", updatedAt: "2026-09-22T02:00:00.000Z" }];
  const g2 = new Map<string, BrainRow[]>([
    ["SMD-1936", [row("b", text, { linear_updated_at: "2026-09-22T00:30:00.000Z" }, null, null)]],
    ["SMD-9", [row("z", "", { issue: "SMD-9" }, null, null)]],
  ]);
  const plan = planPass(census, g2);
  ok(JSON.stringify(plan) === JSON.stringify({ fetch: ["SMD-1936", "SMD-2000"], missing: ["SMD-2000"], stale: ["SMD-1936"], extra: ["SMD-9"], unchanged: 0, forgotten: [] }), `plan: an older linear_updated_at is stale, an absent row is missing, an unlisted row is extra (${JSON.stringify(plan)})`);
  // A ticket the brain forgot (SMD-1723): not missing, not fetched; one with a row again (reinstated) is read as usual.
  const planForgot = planPass(census, g2, false, new Set(["SMD-2000", "SMD-1936"].map(identityHash)));
  ok(JSON.stringify(planForgot) === JSON.stringify({ fetch: ["SMD-1936"], missing: [], stale: ["SMD-1936"], extra: ["SMD-9"], unchanged: 0, forgotten: ["SMD-2000"] }),
    `plan: a forgotten ticket with no row is left out, neither missing nor fetched; one with a row is planned as any (${JSON.stringify(planForgot)})`);
  // A row whose tags fell back at capture is not the plan's concern (SMD-2298's worker repairs tags for every thought).
  ok(planPass([{ identifier: "SMD-1936", updatedAt: issue.updatedAt }], new Map([["SMD-1936", [row("F", text, { ...issueFacets(issue), metadata_extraction_failed: "provider_timeout" }, null, null)]]])).unchanged === 1, "fallback tags on a current row do not make the ticket stale");
  const fresh = planPass(census, new Map([["SMD-1936", [row("b", text, { linear_updated_at: "2026-09-22T01:00:00.000Z" }, null, null)]], ["SMD-2000", [row("d", "", { linear_updated_at: "2026-09-22T02:00:00.000Z" }, null, null)]]]));
  ok(fresh.fetch.length === 0 && fresh.unchanged === 2, "an equal linear_updated_at is unchanged and fetches nothing");
  ok(planPass(census, new Map([["SMD-1936", [row("b", text, {}, null, null)]]])).stale[0] === "SMD-1936", "a hand capture with no linear_updated_at is stale — adopted on first sight");
  ok(planPass(census, g2, true).fetch.length === 2 && planPass([{ identifier: "SMD-1936", updatedAt: "2026-09-22T00:30:00.000Z" }], g2, true).unchanged === 0, "--full fetches the unchanged too");

  const adopt = facetPatch({ source: "mcp", status: "Backlog", labels: [] }, { source: "linear", status: "Backlog", labels: [] });
  ok(adopt !== null && Object.keys(adopt).join() === "source", "the patch names only the facets that differ");
  ok(facetPatch({ source: "linear", parent: null }, { source: "linear", parent: null }) === null, "…and is null when none do (absent and null agree)");

  // The chain a group should carry.
  const dp = (order: BrainRow[]) => desiredPointers(order).map((c) => `${c.row.id}→${c.wanted}`).join(" ");
  ok(dp([row("c", text, {}, null, null), row("b", text, {}, null, "a"), row("a", text, {}, null, null)]) === "c→b", "only the missing pointer (c→b; b→a stands; a→null stands)");
  ok(dp([row("c", text, {}, null, "x"), row("b", text, {}, null, null)]) === "c→b b→x", "a pointer to a thought outside the group moves to the chain's tail, not erased");
  ok(dp([row("T1", text, {}, null, null), row("C", text, {}, null, "T0"), row("T0", text, {}, null, "T1")]) === "T1→C T0→null", "the holder at the head: C→T0 stands, T0's pointer at the new head clears, the head points at C");
  // A capture-only key's outside pointer is never moved to another row: 082's
  // lapse clears it only where its capture wrote it (SMD-2670). One string
  // per change: the pointer, and the outside pointer it drops or does not carry.
  const keyed = (id: string, supersedes: string): BrainRow => ({ ...row(id, text, {}, null, supersedes), capture_pointer: true });
  const plain = (id: string, supersedes: string | null = null) => row(id, text, {}, null, supersedes);
  const dpn = (order: BrainRow[]) => desiredPointers(order).map((c) => `${c.row.id}→${c.wanted}${c.dropped ? ` dropped:${c.dropped.join()}` : ""}${c.notCarried ? ` notCarried:${c.notCarried}` : ""}`).join(" ");
  for (const [order, want, label] of [
    [[plain("H", "O"), keyed("S", "T"), plain("O")], "H→S S→O notCarried:T", "a key's paste in the middle: its pointer onto T is not carried to the tail O, and is named as not carried on its own change"],
    [[keyed("S", "T"), plain("H")], "S→H notCarried:T", "…at the head (the ticket's text moved): S→H, and H is not pointed at T"],
    [[plain("H"), keyed("S", "T")], "H→S", "…at the tail: it stays where its capture wrote it, untouched, and lapses there"],
    [[plain("H", "X"), keyed("S", "T")], "H→S dropped:X", "…at the tail behind another row's outside pointer: the key's stays, untouched, and the other is named as DROPPED on its own row's change"],
    [[keyed("K", "T"), plain("H", "X"), plain("O")], "K→H notCarried:T H→O O→X", "…ahead of another row's outside pointer: that one goes to the tail, the key's is not carried, nothing else dropped"],
    // A pointer onto the thought the tail keeps is not named as dropped (review pass 2).
    [[plain("A", "X"), plain("B", "X")], "A→B", "…two rows onto one outside thought: the one the tail keeps is not called dropped"],
    [[plain("H", "T"), keyed("S", "T")], "H→S", "…nor when the tail keeping it is a key's"],
    [[keyed("K", "X"), plain("J", "X"), keyed("S", "T")], "K→J notCarried:X J→S dropped:X", "…a key's and another's onto X behind a key's tail: X named dropped on the other's change, not carried on the key's"],
    [[plain("H"), plain("S", "T"), plain("O")], "H→S S→O O→T", "…and a pointer no capture-only key's capture wrote still moves to the tail"],
  ] as [BrainRow[], string, string][]) {
    const got = dpn(order);
    ok(got === want, `${label} (${got})`);
  }

  // The write decisions, against a recording store.
  const calls: string[] = [];
  const recorder: Writer = {
    store: {
      captureThought: async (o) => { calls.push(`capture ${o.payload.metadata.status === undefined ? "-" : JSON.stringify(o.payload.metadata.status)} vec=${o.embedding ? "yes" : "no"} type=${o.payload.metadata.type ?? "-"}${o.derivedFrom ? ` from=${o.derivedFrom.join(",")}` : ""}`); return { id: "new" }; },
      updateThought: async (o) => { calls.push(`update ${o.id}${o.content !== undefined ? " content" : ""}${o.metadataPatch ? ` patch(${Object.keys(o.metadataPatch).join(",")})` : ""}${o.provenance ? ` supersedes=${o.provenance.supersedes}` : ""}${o.embedding ? " vec" : ""}`); return { ok: true, id: o.id }; },
    },
    cfg: resolveEmbedConfig({ OB1_LLM_LOCAL: "1", OB1_EGRESS_POLICY: "off" }),
    embed: async () => { calls.push("embed"); return { embedding: [1], model: "m", chunks: [] }; },
    tags: async () => { calls.push("tags"); return { type: "task", topics: ["t"], status: "a guess" }; },
    fingerprintOf: async (t) => fakeFingerprint(t),
    holderOf: async () => null,
    actor: { name: ACTOR_NAME, via: SELF },
    dryRun: false,
    log: () => {},
  };
  const run = async (w: Writer, rows: BrainRow[], iss: LinearIssue = issue) => { calls.length = 0; const r = await syncIssue(w, iss, rows); return { r, calls: calls.slice() }; };
  const withFacets = { ...issueFacets(issue) };
  const done: LinearIssue = { ...issue, state: { name: "Done", type: "completed" }, updatedAt: "2026-09-22T02:00:00.000Z" };
  const doneText = renderIssue(done);
  return (async () => {
    let r = await run(recorder, []);
    ok(r.r.outcome === "captured" && r.calls.join("; ") === 'embed; tags; capture "Backlog" vec=yes type=task', `a new issue: embed, tags, capture with the facets over the tags (${r.calls.join("; ")})`);
    r = await run({ ...recorder, holderOf: async () => row("h1", ` ${text}`, {}, null, null) }, []);
    ok(r.r.outcome === "patched" && r.calls.join("; ") === "update h1 patch(source,issue,project,status,status_type,priority,labels,url,linear_updated_at,genre)", `no ticket row but a thought holding the text: adopted with a facet patch, no model call (${r.calls.join("; ")})`);
    r = await run({ ...recorder, holderOf: async () => row("h1", ` ${text}`, { ...withFacets, priority: "High" }, null, null) }, []);
    ok(r.r.outcome === "patched" && r.calls.join("; ") === "update h1 patch(priority)", `…and a holder already carrying the facets is patched for what differs alone, so it is not re-patched every pass (${r.calls.join("; ")})`);
    // Sixth review pass: a holder claimed by ANOTHER ticket is not re-keyed under this one, in either branch.
    r = await run({ ...recorder, holderOf: async () => row("h1", ` ${text}`, { ...withFacets, issue: "X-12" }, null, null) }, []);
    ok(r.r.outcome === "refused" && r.calls.length === 0, `no ticket row, the text held under another ticket's claim: refused without a write (${r.calls.join("; ")})`);
    r = await run({ ...recorder, holderOf: async () => row("P", ` ${doneText}`, { source: "mcp" }, "2026-09-25T00:00:00Z", null) }, [row("A", text, withFacets, "2026-09-22T00:00:00Z", null)], done);
    ok(r.r.outcome === "patched" && r.calls.join("; ") === "update P patch(source,issue,project,status,status_type,priority,labels,url,linear_updated_at,genre); update P supersedes=A",
      `a paste the grammar cannot read (a leading space) holding this ticket's text is folded in as the head too, as the no-row branch would adopt it (${r.calls.join("; ")})`);
    // A refused set undoes the clears before it, so a hand-set pointer survives.
    let sets = 0;
    const halfway: Writer["store"] = { captureThought: recorder.store.captureThought, updateThought: async (o) => { if (o.provenance && o.provenance.supersedes !== null && o.provenance.supersedes !== undefined && ++sets === 2) { calls.push(`update ${o.id} supersedes=${o.provenance.supersedes} → WOULD_CYCLE`); return { ok: false, error: "WOULD_CYCLE" }; } return recorder.store.updateThought(o); } };
    r = await run({ ...recorder, store: halfway }, [row("H", text, withFacets, "2026-09-23T00:00:00Z", "x"), row("N", text, {}, "2026-09-22T00:00:00Z", null)]);
    ok(r.r.chainRefusal !== undefined && r.calls.join("; ") === "update H supersedes=null; update H supersedes=N; update N supersedes=x → WOULD_CYCLE; update H supersedes=x" && r.r.twinsMarked === 0,
      `a refused set restores the pointer the clear removed — H→x is back, the chain reported as it was (${r.calls.join("; ")})`);
    // Fifth review pass: a hand paste of THIS ticket made after adoption is folded in as the head, not refused as an outside holder.
    r = await run({ ...recorder, holderOf: async () => row("P", doneText, { source: "mcp" }, "2026-09-25T00:00:00Z", null) }, [row("A", text, withFacets, "2026-09-22T00:00:00Z", null)], done);
    ok(r.r.outcome === "patched" && r.calls.join("; ") === "update P patch(source,issue,project,status,status_type,priority,labels,url,linear_updated_at,genre); update P supersedes=A",
      `a later hand paste holding Linear's text becomes the head, gets the facets and supersedes the adopted row — no embed, no refusal (${r.calls.join("; ")})`);
    ok(ticketIdentifier({ content: "x", metadata: { issue: "X-12" } }) === "X-12", "a one-letter team key is an identifier");
    r = await run({ ...recorder, store: { ...recorder.store, captureThought: async () => { calls.push("capture"); return { id: "h2", existed: true, supersedes: null }; } } }, []);
    ok(r.r.outcome === "patched" && r.calls.join("; ") === "embed; tags; capture", `upsert_thought's own existed is honoured: reported as an adoption, not a capture (${r.calls.join("; ")})`);
    r = await run(recorder, [row("cur", text, { source: "mcp", type: "task" }, "2026-09-22T00:00:00Z", null)]);
    // No `parent` in the patch: the row has none and Linear says null, and absent and null agree.
    ok(r.r.outcome === "patched" && r.calls.join("; ") === "update cur patch(source,issue,project,status,status_type,priority,labels,url,linear_updated_at,genre)", `a hand capture with the same text: one facet patch, no model call (${r.calls.join("; ")})`);
    r = await run(recorder, [row("cur", text, withFacets, null, null)]);
    ok(r.r.outcome === "unchanged" && r.calls.length === 0, "same text and facets: nothing written, nothing called");
    r = await run(recorder, [row("cur", `${text}\n`, withFacets, null, null)]);
    ok(r.r.outcome === "unchanged" && r.calls.length === 0, "the same text up to whitespace is the same text — judged by fingerprint, as the database judges it (second review pass)");
    r = await run(recorder, [row("cur", text, { ...withFacets, status: "Done", status_type: "completed" }, null, null)], { ...issue, state: { name: "In Progress", type: "started" } });
    // The whole facet set over the tags: the recorder's tags carry `status: "a guess"`, which must not win (fourth review pass).
    // Thirteenth review pass: only what differs is sent — no `metadata_extraction_failed: null` persisted on a row that never carried a marker, no facet re-sent unchanged.
    ok(r.r.outcome === "updated" && r.calls.join("; ") === "embed; tags; update cur content patch(type,topics,status,status_type) vec", `moved text: one embed, the tags extracted again, one edit with the vector, the tags and the facets that differ — every facet considered, only the moved ones sent (${r.calls.join("; ")})`);
    r = await run(recorder, [row("cur", text, { ...withFacets, status: "Done", status_type: "completed", metadata_extraction_failed: "provider_timeout", text_refused_by: "Z" }, null, null)], { ...issue, state: { name: "In Progress", type: "started" } });
    ok(r.calls[2]?.includes("metadata_extraction_failed") === true && r.calls[2]?.includes("text_refused_by") === true, `a stale failure marker and a stale refusal are nulled when the fresh tags arrive (${r.calls[2]})`);
    // A thought outside the group holds the new text: refused before any model call, the watermark not advanced, the holder named.
    // An outside holder: the same text under ANOTHER ticket's claim (an identical render is otherwise this ticket's paste, and is folded in above).
    const zHolder: Writer = { ...recorder, holderOf: async () => row("Z", doneText, { source: "linear", issue: "SMD-9999" }, null, null) };
    r = await run(zHolder, [row("b", text, withFacets, null, null)], done);
    ok(r.r.outcome === "refused" && r.calls.join("; ") === "update b patch(status,status_type,text_refused_by)", `held outside the group (a note, not a ticket row): no embed, no tags, facets without linear_updated_at, text_refused_by set (${r.calls.join("; ")})`);
    r = await run(zHolder, [row("b", text, withFacets, null, null)], { ...done, children: { nodes: [{ identifier: "SMD-7" }] } });
    ok(r.r.outcome === "refused" && r.calls.join("; ") === "update b patch(status,status_type,text_refused_by)",
      `…and no children facet without the links it names: the census still sees them moved, and re-reads the parent (SMD-5218) (${r.calls.join("; ")})`);
    r = await run(zHolder, [row("b", text, { ...withFacets, status: "Done", status_type: "completed", text_refused_by: "Z" }, null, null)], done);
    ok(r.r.outcome === "refused" && r.calls.length === 0, `…and a refusal already recorded costs the lookup and no write (${r.calls.join("; ")})`);
    // Once the head holds the text, a stale refusal on it or on a twin is cleared.
    r = await run(recorder, [row("b", text, { ...withFacets, text_refused_by: "Z" }, "2026-09-22T00:00:00Z", "a"), row("a", text, { text_refused_by: "Z" }, "2026-09-21T00:00:00Z", null)]);
    ok(r.calls.join("; ") === "update b patch(text_refused_by); update a patch(text_refused_by)", `a resolved refusal is cleared on the head and on the twin (${r.calls.join("; ")})`);
    // An edit with the chat call refused carries the refusal marker, as a capture does, not the old text's tags in silence.
    const chatDenied: Writer = { ...recorder, cfg: resolveEmbedConfig({ OB1_LLM_LOCAL: "1", OB1_CHAT_BASE_URL: "https://chat.example.com/v1", OB1_CHAT_API_KEY: "k", OB1_EGRESS_POLICY: "deny" }) };
    r = await run(chatDenied, [row("cur", text, withFacets, null, null)], done);
    // Eleventh review pass: every tag key the refusal does not set is nulled, so the old text's people and action items do not stand on the new text.
    ok(r.r.outcome === "updated" && r.calls.join("; ") === "embed; update cur content patch(metadata_extraction_failed,status,status_type,linear_updated_at) vec", `chat refused on an edit: the vector lands, the tags are not called, the marker says why; a row with no old tags gets no null keys (${r.calls.join("; ")})`);
    r = await run(chatDenied, [row("cur", text, { ...withFacets, people: ["someone"], topics: ["old"], type: "task" }, null, null)], done);
    ok(r.calls[1]?.includes("people") === true && r.calls[1]?.includes("topics") === true && r.calls[1]?.includes("type") === true, `…and a row with old tags has them nulled under the marker (${r.calls[1]})`);
    ok(JSON.stringify(tagsOverExisting({ type: "task", topics: ["t"], people: [] }, {})) === JSON.stringify({ metadata_extraction_failed: null, type: "task", topics: ["t"], people: [] }), "a full answer through tagsOverExisting nulls a stale marker and keeps every tag (twelfth review pass)");
    ok(JSON.stringify(tagsOverExisting(metadataRefused(), {})).includes('"type_raw":null'), "…and a refusal nulls the model's raw type too");
    ok(JSON.stringify(tagsOverExisting({ topics: ["uncategorized"], type: "observation", metadata_extraction_failed: "provider_timeout" }, {})) === JSON.stringify({ people: null, action_items: null, dates_mentioned: null, type_raw: null, topics: ["uncategorized"], type: "observation", metadata_extraction_failed: "provider_timeout" }), "a fallback answer nulls the keys it does not set (type_raw among them) and keeps its own");
    // SMD-4503: a full answer is the text's whole tag set — a key it leaves out that the row holds is cleared, a list to
    // [] and a type key to null (the re-tag worker's rule, now this one), a key the row lacks is not written, and a key
    // that is no tag's is left alone.
    ok(JSON.stringify(tagsOverExisting({ type: "task", topics: ["t"] }, { people: ["Old"], action_items: ["a"], dates_mentioned: null, type_raw: "todo", source: "linear" }))
        === JSON.stringify({ metadata_extraction_failed: null, people: [], action_items: [], dates_mentioned: [], type_raw: null, type: "task", topics: ["t"] }),
      "a full answer over a tagged row clears each tag key it leaves out that the row holds — the lists to [], type_raw to null — and writes no other key (SMD-4503)");
    ok(JSON.stringify(tagsOverExisting({ type: "task", topics: ["t"] }, { source: "linear" })) === JSON.stringify({ metadata_extraction_failed: null, type: "task", topics: ["t"] }),
      "…and over a row holding none of the keys it leaves out, adds none");
    ok(JSON.stringify(tagsOverExisting({ type: "task", topics: ["t"], metadata_extraction_failed: null }, { people: ["Old"] })) === JSON.stringify({ metadata_extraction_failed: null, people: [], type: "task", topics: ["t"] }),
      "…and the marker's value is read, not its presence: an answer carrying the cleared marker is a full answer still, not a fallback that nulls the lists");
    // …through the edit itself: the row's people from the old text, its type_raw from an earlier alias; the answer names neither.
    const patches: Record<string, unknown>[] = [];
    const patchRecorder: Writer = { ...recorder, store: { ...recorder.store, updateThought: async (o) => { if (o.metadataPatch) patches.push(o.metadataPatch); return recorder.store.updateThought(o); } } };
    r = await run(patchRecorder, [row("cur", text, { ...withFacets, people: ["Old"], type_raw: "todo", type: "task", topics: ["t"] }, null, null)], done);
    const sent = patches[0] ?? {};
    ok(r.r.outcome === "updated" && patches.length === 1 && JSON.stringify(sent.people) === "[]" && "type_raw" in sent && sent.type_raw === null
        && !["action_items", "dates_mentioned", "type", "topics", "metadata_extraction_failed"].some((k) => k in sent),
      `an edit whose full answer names no people clears the old text's people to [] and the old alias's type_raw to null; the tags it kept, and keys the row lacks, are not sent (SMD-4503) (${JSON.stringify(sent)})`);
    ok(planPass([{ identifier: "SMD-1936", updatedAt: issue.updatedAt }], new Map([["SMD-1936", [row("T", text, {}, "2026-09-25T00:00:00Z", null), row("H", text, withFacets, "2026-09-22T00:00:00Z", null)]]])).unchanged === 1, "the plan reads the newest watermark in the group, not the first row's — an unsuperseded hand twin does not keep the ticket stale");
    // A pointer the database refuses does not hold the ticket's write hostage.
    const cycling: Writer["store"] = { captureThought: recorder.store.captureThought, updateThought: async (o) => { if (o.provenance) { calls.push(`update ${o.id} supersedes=${o.provenance.supersedes} → WOULD_CYCLE`); return { ok: false, error: "WOULD_CYCLE" }; } return recorder.store.updateThought(o); } };
    r = await run({ ...recorder, store: cycling }, [row("c", text, {}, "2026-09-23T00:00:00Z", null), row("b", text, {}, "2026-09-22T00:00:00Z", null)]);
    ok(r.r.outcome === "patched" && r.r.chainRefusal !== undefined && r.calls[0].startsWith("update c patch(") && /WOULD_CYCLE/.test(r.calls[1]), `the head's write lands first; the refused pointer is reported, not thrown (${r.calls.join("; ")})`);
    ok(renderIssue({ ...issue, labels: { nodes: [{ name: "infrastructure" }, { name: "Improvement" }] } }) === renderIssue({ ...issue, labels: { nodes: [{ name: "Improvement" }, { name: "infrastructure" }] } }) && JSON.stringify(issueFacets({ ...issue, labels: { nodes: [{ name: "b" }, { name: "a" }] } }).labels) === '["a","b"]', "labels render and store in one order whatever order Linear returns them (third review pass)");
    r = await run(recorder, [row("c", text, withFacets, "2026-09-23T00:00:00Z", null), row("b", text, {}, "2026-09-22T00:00:00Z", "a"), row("a", text, {}, "2026-09-21T00:00:00Z", null)]);
    ok(r.r.twinsMarked === 1 && r.calls.join("; ") === "update c supersedes=b", `twins: only the missing pointer is set (c→b; b→a already stands), the head untouched (${r.calls.join("; ")})`);
    r = await run(recorder, [row("c", text, withFacets, "2026-09-23T00:00:00Z", "x"), row("b", text, {}, "2026-09-22T00:00:00Z", null)]);
    ok(r.r.twinsMarked === 2 && r.calls.join("; ") === "update c supersedes=null; update c supersedes=b; update b supersedes=x", `a hand-set pointer to another thought moves to the tail: clear first, then set (${r.calls.join("; ")})`);
    // The twin that already holds the new text is the head; no model call; the other row chained under it.
    r = await run(recorder, [row("b", text, withFacets, "2026-09-22T00:00:00Z", "a"), row("a", `${doneText} `, {}, "2026-09-21T00:00:00Z", null)], done);
    ok(r.r.outcome === "patched" && r.calls.join("; ") === "update a patch(source,issue,project,status,status_type,priority,labels,url,linear_updated_at,genre); update b supersedes=null; update a supersedes=b",
      `the twin holding Linear's text (up to whitespace) becomes the head: its facets patched first, then b's pointer cleared and a→b set, nothing embedded (${r.calls.join("; ")})`);
    // Held by a thought outside the group: parked, with linear_updated_at, outcome refused.
    const dupStore: Writer["store"] = { captureThought: recorder.store.captureThought, updateThought: async (o) => { if (o.content !== undefined) { calls.push(`update ${o.id} content → DUPLICATE_CONTENT`); return { ok: false, error: "DUPLICATE_CONTENT" }; } return recorder.store.updateThought(o); } };
    r = await run({ ...recorder, store: dupStore }, [row("b", text, withFacets, null, null)], done);
    // The fresh tags describe the new text, which the row does not hold, so the parked patch carries the facets alone.
    ok(r.r.outcome === "refused" && r.calls.join("; ") === "embed; tags; update b content → DUPLICATE_CONTENT; update b patch(status,status_type,text_refused_by)",
      `DUPLICATE_CONTENT at the write (the holder arrived after the lookup): the facets are patched WITHOUT the watermark, so the ticket stays stale and is retried, outcome refused (${r.calls.join("; ")})`);
    const refusing: Writer = { ...recorder, cfg: resolveEmbedConfig({ OB1_LLM_BASE_URL: "https://api.example.com/v1", OB1_LLM_API_KEY: "k", OB1_EGRESS_POLICY: "deny" }) };
    r = await run(refusing, []);
    ok(r.r.noVector && r.calls.join("; ") === 'capture "Backlog" vec=no type=-', `under deny to a hosted endpoint: no embed, no tags, the row lands bare (${r.calls.join("; ")})`);

    // The second review pass's scenario, to a fixpoint: C newest (Backlog),
    // T0 (In Progress), T1 oldest (Done), no pointers; Linear moves to Done.
    const brain = fakeBrain({
      C: { content: text, metadata: withFacets, supersedes: null, created_at: "2026-09-23T00:00:00Z" },
      T0: { content: renderIssue({ ...issue, state: { name: "In Progress", type: "started" } }), metadata: {}, supersedes: null, created_at: "2026-09-22T00:00:00Z" },
      T1: { content: doneText, metadata: {}, supersedes: null, created_at: "2026-09-21T00:00:00Z" },
    });
    const live: Writer = { ...recorder, store: brain.store, fingerprintOf: brain.fingerprintOf, holderOf: brain.holderOf, embed: async () => { brain.writes.push("embed"); return { embedding: [1], model: "m", chunks: [] }; } };
    const pass = async () => { brain.writes.length = 0; const rows = groupTicketRows(brain.brainRows()).get("SMD-1936")!; const r = await syncIssue(live, done, rows); return { r, writes: brain.writes.slice(), head: rows[0].id }; };
    let p = await pass();
    ok(p.r.outcome === "patched" && !p.writes.includes("embed") && !p.writes.some((w) => /WOULD_CYCLE|DUPLICATE/.test(w)), `pass 1: T1 promoted, no embed, no refusal (${p.writes.join("; ")})`);
    ok(brain.rows.get("T1")!.supersedes === "C" && brain.rows.get("C")!.supersedes === "T0" && brain.rows.get("T0")!.supersedes === null && brain.rows.get("T1")!.metadata.status === "Done", "…the chain is T1→C→T0 and T1 carries the facets");
    p = await pass();
    ok(p.head === "T1" && p.r.outcome === "unchanged" && p.writes.length === 0, `pass 2: T1 is the head by the chain and nothing is written (head ${p.head}; ${p.writes.join("; ")})`);
    // The same brain, the ticket moves again (In Progress): T0 holds that text and takes the head.
    const back: LinearIssue = { ...issue, state: { name: "In Progress", type: "started" }, updatedAt: "2026-09-22T03:00:00.000Z" };
    brain.writes.length = 0;
    const r3 = await syncIssue(live, back, groupTicketRows(brain.brainRows()).get("SMD-1936")!);
    ok(r3.outcome === "patched" && brain.rows.get("T0")!.supersedes === "T1" && brain.rows.get("T1")!.supersedes === "C" && brain.rows.get("C")!.supersedes === null && !brain.writes.some((w) => /WOULD_CYCLE/.test(w)), `moved again: T0 takes the head, chain T0→T1→C, no cycle refused (${brain.writes.join("; ")})`);
    ok(groupTicketRows(brain.brainRows()).get("SMD-1936")![0].id === "T0" && (await syncIssue(live, back, groupTicketRows(brain.brainRows()).get("SMD-1936")!)).outcome === "unchanged", "…and the pass after writes nothing");
    // A new ticket whose text a stray row already holds (a paste the grammar did not recognise).
    const stray = fakeBrain({ S: { content: ` ${text}`, metadata: { source: "mcp" }, supersedes: null, created_at: null } });
    const strayWriter: Writer = { ...live, store: stray.store, fingerprintOf: stray.fingerprintOf, holderOf: stray.holderOf };
    const adopted = await syncIssue(strayWriter, issue, []);
    ok(adopted.outcome === "patched" && stray.writes.join("; ") === "update S patch" && stray.rows.get("S")!.metadata.issue === "SMD-1936", `a stray holder is adopted by fingerprint, not captured twice (${stray.writes.join("; ")})`);

    // fetchIssues: one refused alias fails one identifier, not the batch.
    const fakeGql: Gql = async <T,>(_q: string, vars: Record<string, unknown> = {}) => {
      const data: Record<string, unknown> = {};
      const errors: { message: string; path?: (string | number)[] }[] = [];
      for (const [k, v] of Object.entries(vars)) {
        const alias = `a${k.slice(1)}`;
        if (v === "SMD-404") { data[alias] = null; errors.push({ message: "Entity not found", path: [alias] }); }
        else data[alias] = { ...issue, identifier: v as string };
      }
      return { data: data as T, errors };
    };
    // Ninth review pass: a rename the watermark cannot see, a chain write that throws, a batch refused whole.
    const c0: CensusRow = { identifier: "SMD-1936", updatedAt: issue.updatedAt, project: issue.project!.name, status: "Backlog", labels: ["infrastructure"] };
    ok(planPass([c0], new Map([["SMD-1936", [row("R", text, withFacets, null, null)]]])).stale.length === 0, "a census row whose names match the facets is unchanged");
    ok(planPass([{ ...c0, project: "Release Eng" }], new Map([["SMD-1936", [row("R", text, withFacets, null, null)]]])).stale.length === 1, "…a renamed project makes the ticket stale though updatedAt did not move");
    ok(planPass([{ ...c0, status: "Todo" }], new Map([["SMD-1936", [row("R", text, withFacets, null, null)]]])).stale.length === 1 && planPass([{ ...c0, labels: ["Improvement", "infrastructure"] }], new Map([["SMD-1936", [row("R", text, { ...withFacets, labels: ["infrastructure", "Improvement"] }, null, null)]]])).stale.length === 1, "…a renamed state or a changed label set too, the labels compared in one order");
    // A head holding the text with fallback tags is left to SMD-2298's worker: no model call, nothing written here.
    r = await run(chatDenied, [row("F", text, { ...withFacets, topics: ["uncategorized"], type: "observation", metadata_extraction_failed: "provider_timeout" }, null, null)]);
    ok(r.r.outcome === "unchanged" && r.calls.length === 0, `the head holding the text with fallback tags: nothing written, no call — the retag worker's job (${r.calls.join("; ")})`);
    // Tenth review pass: staleness is judged on the row that carries the watermark; a thrown fetch is a batch refused whole; the grammar is one spelling; the vector is paid for before the tags.
    ok(planPass([c0], new Map([["SMD-1936", [row("O", text, { ...withFacets, status: "Old", linear_updated_at: undefined as unknown as string }, "2026-09-23T00:00:00Z", null), row("W", text, withFacets, "2026-09-22T00:00:00Z", null)]]])).stale.length === 0,
      "the names and the tags are judged on the row carrying the newest watermark, not on rows[0] — a holder that could not be chained does not keep the ticket stale");
    const throwsHttp: Gql = async <T,>(_q: string, vars: Record<string, unknown> = {}) => { if (Object.values(vars)[0] === "SMD-1") throw new Error("Linear returned HTTP 429 Too Many Requests"); return fakeGql<T>(_q, vars); };
    const thrown = await fetchIssues(throwsHttp, ["SMD-1", "SMD-2"]);
    ok(thrown.issues.length === 0 && thrown.failed.length === 2 && /HTTP 429/.test(thrown.failed[0].error), `a non-2xx the client throws on is a batch refused whole, reported, never a pass aborted (${JSON.stringify(thrown.failed.map((f) => f.error.slice(0, 40)))})`);
    ok(new RegExp(HEADER_PATTERN).test(text) && !new RegExp(HEADER_PATTERN).test("SMD-1903 — DONE 2026-09-22: the egress gate landed in Open Brain.") && HEADER_RE.test(text), "the SQL pre-filter's pattern and the JS grammar are one spelling and agree on a ticket row and a note");
    const embedThrows: Writer = { ...recorder, embed: async () => { calls.push("embed"); throw new Error("returned no embedding"); } };
    let threw = false;
    calls.length = 0;
    try { await syncIssue(embedThrows, done, [row("cur", text, withFacets, null, null)]); } catch { threw = true; }
    ok(threw && calls.join("; ") === "embed", `an embedder that throws fails the edit before any chat call is paid for (${calls.join("; ")})`);
    // Thirteenth review pass: the order below the head is the chain, so an unchanged board writes nothing on the pass after a re-chain and a hand-set twin order stands.
    const chainBrain = fakeBrain({
      H: { content: text, metadata: withFacets, supersedes: null, created_at: "2026-09-23T00:00:00Z" },
      r1: { content: `${text} (older paste)`, metadata: {}, supersedes: "r2", created_at: "2026-09-21T00:00:00Z" },
      r2: { content: `${text} (oldest paste)`, metadata: {}, supersedes: null, created_at: "2026-09-22T00:00:00Z" },
    });
    const chainWriter: Writer = { ...live, store: chainBrain.store, fingerprintOf: chainBrain.fingerprintOf, holderOf: chainBrain.holderOf };
    const p1 = await syncIssue(chainWriter, issue, groupTicketRows(chainBrain.brainRows()).get("SMD-1936")!);
    const w1 = chainBrain.writes.slice(); chainBrain.writes.length = 0;
    const p2 = await syncIssue(chainWriter, issue, groupTicketRows(chainBrain.brainRows()).get("SMD-1936")!);
    ok(p1.twinsMarked === 1 && w1.join("; ") === "update H supersedes=r1" && p2.twinsMarked === 0 && chainBrain.writes.length === 0 && chainBrain.rows.get("r1")!.supersedes === "r2",
      `pass one chains the head onto the hand-set twins (H→r1→r2); the pass after writes nothing and the hand's r1→r2 stands (${w1.join("; ")} | ${chainBrain.writes.join("; ")})`);
    ok(groupTicketRows([row("H", text, {}, "2026-09-23T00:00:00Z", "r1"), row("r2", text, {}, "2026-09-22T00:00:00Z", null), row("r1", text, {}, "2026-09-21T00:00:00Z", "r2")]).get("SMD-1936")!.map((x) => x.id).join(",") === "H,r1,r2", "grouping follows the pointers from the head, not the ages below it");
    // A row that takes the text between the model calls and the write is adopted with the facets, not clobbered with a fallback tag set.
    let looks = 0;
    const lateWriter: Writer = { ...recorder, holderOf: async () => (++looks === 2 ? row("L", ` ${text}`, { type: "task", topics: ["real"] }, null, null) : null) };
    r = await run(lateWriter, []);
    ok(r.r.outcome === "patched" && r.calls.join("; ") === "embed; tags; update L patch(source,issue,project,status,status_type,priority,labels,url,linear_updated_at,genre)", `a holder found on the second look takes the facets alone; its tags stand (${r.calls.join("; ")})`);
    // A head-window vector is said and counted.
    r = await run({ ...recorder, embed: async () => { calls.push("embed"); return { embedding: [1], model: "m", chunks: [], wholeContentFellBack: true, wholeContentError: "413" }; } }, []);
    ok(r.r.headWindow === true, "a vector the provider refused whole is reported, not passed as a whole-text vector");
    // The set that builds the chain throws; the restore that follows it lands.
    const throwing: Writer["store"] = { captureThought: recorder.store.captureThought, updateThought: async (o) => { if (o.provenance?.supersedes === "N") { calls.push(`update ${o.id} supersedes=N → THROW`); throw new Error("connection reset"); } return recorder.store.updateThought(o); } };
    r = await run({ ...recorder, store: throwing }, [row("H", text, withFacets, "2026-09-23T00:00:00Z", "x"), row("N", text, {}, "2026-09-22T00:00:00Z", null)]);
    ok(r.r.chainRefusal !== undefined && /connection reset/.test(r.r.chainRefusal) && r.calls.join("; ") === "update H supersedes=null; update H supersedes=N → THROW; update H supersedes=x", `a pointer write that throws is undone like a refusal — H→x restored (${r.calls.join("; ")})`);
    const limited: Gql = async <T,>(_q: string, vars: Record<string, unknown> = {}) => (Object.values(vars)[0] === "SMD-1" ? { data: null, errors: [{ message: "RATELIMITED" }] } : fakeGql<T>(_q, vars));
    const many = Array.from({ length: 60 }, (_, i) => `SMD-${i === 0 ? 1 : 100 + i}`);
    const cut = await fetchIssues(limited, many);
    ok(cut.issues.length === 0 && cut.failed.length === 60 && /RATELIMITED/.test(cut.failed[0].error) && /not attempted/.test(cut.failed[59].error), `a batch refused whole stops the fetch; the batches behind it are reported not attempted (${cut.failed.length} failed)`);

    // Linear's rate limit (SMD-4133). When the window has room again, by the headers Linear sends.
    {
      const H = (h: Record<string, string>) => new Headers(h);
      const T = 1_800_000_000_000;
      const resets = [
        rateLimitReset(H({ "x-ratelimit-requests-remaining": "0", "x-ratelimit-requests-reset": String(T + 5), "x-ratelimit-complexity-remaining": "900", "x-ratelimit-complexity-reset": String(T + 9) }), T),
        rateLimitReset(H({ "x-ratelimit-requests-remaining": "40", "x-ratelimit-requests-reset": String(T + 9), "x-ratelimit-complexity-remaining": "0", "x-ratelimit-complexity-reset": String(T + 5) }), T),
        rateLimitReset(H({ "x-ratelimit-requests-reset": String(T + 5), "x-ratelimit-complexity-reset": String(T + 9) }), T),
        rateLimitReset(H({ "retry-after": "120" }), T),
        rateLimitReset(H({ "retry-after": new Date(T + 60_000).toUTCString() }), T),
        rateLimitReset(H({ "retry-after": "soon", "x-ratelimit-requests-reset": "1e12" }), T),
        rateLimitReset(H({}), T),
        // Neither limit exhausted: the refusal may be another limit's, so Retry-After before the hourly reset (review pass 1).
        rateLimitReset(H({ "retry-after": "30", "x-ratelimit-requests-remaining": "40", "x-ratelimit-requests-reset": String(T + 3_000_000) }), T),
        rateLimitReset(H({ "retry-after": "soon", "x-ratelimit-requests-remaining": "40", "x-ratelimit-requests-reset": String(T + 9) }), T),
      ];
      ok(JSON.stringify(resets) === JSON.stringify([T + 5, T + 5, T + 9, T + 120_000, T + 60_000, null, null, T + 30_000, T + 9]),
        `the reset is the exhausted limit's, else Retry-After's seconds or date, else the later reset; else none (${resets.map((r) => (r === null ? null : r - T)).join(", ")})`);
    }
    // The client says a rate limit by its own error, with the reset, from a 429 or from a body coded RATELIMITED.
    {
      const answering = (status: number, body: unknown, headers: Record<string, string> = {}) =>
        (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })) as unknown as typeof fetch;
      const outcome = async (f: typeof fetch) => {
        try { await linearClient("lin_api_x", f)("{ viewer { id } }"); return "answered"; }
        catch (e) { return isRateLimited(e) ? `limited:${e.resetAt}` : `error:${(e as Error).message.slice(0, 24)}`; }
      };
      const got = [
        await outcome(answering(429, "Rate limit exceeded. Only 2500 requests are allowed per 1 hour.", { "x-ratelimit-requests-remaining": "0", "x-ratelimit-requests-reset": "1800000000000" })),
        await outcome(answering(400, { errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }, { "x-ratelimit-requests-remaining": "0", "x-ratelimit-requests-reset": "1800000000005" })),
        await outcome(answering(200, { data: null, errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] })),
        await outcome(answering(500, "upstream down")),
        await outcome(answering(400, { errors: [{ message: "bad query", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] })),
        await outcome(answering(200, { data: { viewer: { id: "u" } } })),
        // `errors` not a list is read as the body it was, not a TypeError (review pass 1).
        await outcome(answering(200, { data: { viewer: { id: "u" } }, errors: "odd" })),
      ];
      ok(got.join(" | ") === "limited:1800000000000 | limited:1800000000005 | limited:null | error:Linear returned HTTP 500 | error:Linear returned HTTP 400 | answered | answered",
        `a 429, or a body coded RATELIMITED at any status, is a rate limit with its reset; any other failure an error as before (${got.join(" | ")})`);
    }
    // …and it ends the fetch, and so the pass, where any other refusal is a batch's.
    {
      const limitedNow: Gql = async () => { throw new LinearRateLimited("Linear returned HTTP 429, rate-limited", 1); };
      let ended = "returned";
      try { await fetchIssues(limitedNow, ["SMD-1", "SMD-2"]); } catch (e) { ended = isRateLimited(e) ? "thrown" : "other"; }
      ok(ended === "thrown", `a rate limit ends the fetch, rethrown, not reported as a batch (${ended})`);
    }
    // The hold: Linear's reset when it is ahead, capped at an hour; else two periods, doubling, capped at an hour.
    {
      const T = 1_800_000_000_000;
      const at = (reset: number | null, streak: number) => { const h = rateHold(new LinearRateLimited("x", reset), { now: T, intervalS: 300, streak }); return `${(h.until - T) / 1000}${h.by[0]}`; };
      const holds = [at(T + 900_000, 0), at(T + 9_000_000, 0), at(T - 1, 0), at(null, 0), at(null, 1), at(null, 2), at(null, 9)];
      ok(holds.join(",") === "900l,3600l,600b,600b,1200b,2400b,3600b", `a hold runs to Linear's reset (an hour at most), else backs off from two periods, doubling to an hour (${holds.join(",")})`);
    }
    // The ticket's Verify: a 429 with a reset makes the trigger wait until then, with no request in between —
    // each trigger before the reset runs no pass and stamps the hold, the first after it passes.
    {
      const T = 1_800_000_000_000;
      let clock = T;
      const sent: number[] = [];
      let answer: "limit" | "limit-bare" | "ok" = "limit";
      const linear = (async () => {
        sent.push((clock - T) / 1000);
        if (answer === "ok") return new Response(JSON.stringify({ data: { viewer: { id: "u" } } }), { status: 200 });
        return new Response("Rate limit exceeded", { status: 429, headers: answer === "limit" ? { "x-ratelimit-requests-remaining": "0", "x-ratelimit-requests-reset": String(T + 1000 * 1000) } : {} });
      }) as unknown as typeof fetch;
      const gql = linearClient("lin_api_x", linear);
      const marks: string[] = [];
      const stamper = {
        key: "heartbeat:board-sync",
        stamp: async (o: string) => { marks.push(`${(clock - T) / 1000}:${o}`); },
        end: async (o: string) => { marks.push(`end:${o}`); },
        during: <X,>(p: Promise<X>) => p,
        alive: async () => { marks.push(`${(clock - T) / 1000}:held`); },
        limited: (m: { until: string; by: string } | null) => { marks.push(m === null ? "clear" : `until ${(Date.parse(m.until) - T) / 1000} ${m.by}`); },
      } as unknown as PassStamper;
      // The coordinator's triggers on a fixed grid, every 300 s from T; each pass spends `passMs` before its request.
      const drive = async (script: (n: number) => void, triggers: number, passMs = 0) => {
        let n = 0;
        const lines: string[] = [];
        const code = await triggerPasses({
          once: async () => { clock += passMs; await gql("{ viewer { id } }"); return 0; },
          next: async () => { n++; clock = T + n * 300_000; script(n); }, stopped: () => n >= triggers,
          stamper, intervalS: 300, now: () => clock, log: (l) => lines.push(l), warn: (l) => lines.push(l),
        });
        return { code, lines };
      };
      // Reset at +1000 s, triggers every 300 s: the pass at 0 is refused; 300, 600 and 900 run none; 1200 passes.
      const first = await drive((n) => { if (n === 4) answer = "ok"; }, 5);
      ok(sent.join(",") === "0,1200" && marks.join(" | ") === "until 1000 linear | 0:failed | 300:held | 600:held | 900:held | clear | 1200:ok | end:stopped" && first.code === 0,
        `a 429 with a reset: no request until the reset, each trigger before it stamps the hold, the first after it passes and clears it (requests at ${sent.join(",")} s; ${marks.join(" | ")})`);
      ok(first.lines.filter((l) => l.includes("no pass: rate-limited by Linear until")).length === 3 && first.lines.some((l) => /pass held: Linear returned HTTP 429/.test(l)), `the log says each held trigger and the refusal (${first.lines.join(" / ").slice(0, 200)})`);
      // No reset sent: two periods, then four, then the pass — counted from the trigger, so a pass that takes time
      // (5 s before its request) holds no extra trigger (review pass 1: from the refusal, 0, 900, 2400).
      sent.length = 0; marks.length = 0; clock = T; answer = "limit-bare";
      await drive((n) => { if (n === 6) answer = "ok"; }, 7, 5_000);
      ok(sent.join(",") === "5,605,1805", `no reset sent: the passes back off two periods, then four, on the triggers' grid (requests at ${sent.join(",")} s; ${marks.join(" | ")})`);
      // At start (main's board read refused): the first trigger is held as a pass's refusal would hold it.
      sent.length = 0; marks.length = 0; clock = T; answer = "ok";
      const n0: { n: number } = { n: 0 };
      await triggerPasses({
        once: async () => { await gql("{ viewer { id } }"); return 0; },
        next: async () => { n0.n++; clock += 300_000; }, stopped: () => n0.n >= 3,
        stamper, intervalS: 300, now: () => clock, log: () => {}, warn: () => {},
        limitedAtStart: new LinearRateLimited("Linear returned HTTP 429, rate-limited", T + 500_000),
      });
      ok(sent.join(",") === "600" && marks.slice(0, 3).join(" | ") === "until 500 linear | 0:failed | 300:held", `a rate limit at start holds the first trigger before the reset, with no request (requests at ${sent.join(",")} s; ${marks.join(" | ")})`);
    }
    const fetched = await fetchIssues(fakeGql, ["SMD-1", "SMD-404", "SMD-2"]);
    ok(fetched.issues.map((i) => i.identifier).join(",") === "SMD-1,SMD-2" && fetched.failed.length === 1 && fetched.failed[0].identifier === "SMD-404" && /Entity not found/.test(fetched.failed[0].error), `a refused alias is reported by identifier and the rest proceed (${JSON.stringify(fetched.failed)})`);

    // A board: one initiative, one project, three issues (one trashed); the census, the plan, and --only.
    const board: Gql = async <T,>(q: string, vars: Record<string, unknown> = {}) => {
      if (/initiatives\(/.test(q)) return { data: { initiatives: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: [{ name: "Open Brain — self-hosted AI memory", projects: { pageInfo: { hasNextPage: vars.after === "more" }, nodes: [{ id: "p1", name: "P" }] } }] } } as T, errors: [] };
      if (/issues\(first: \d+/.test(q)) return { data: { issues: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: [
        { identifier: "SMD-1936", updatedAt: issue.updatedAt, trashed: null, project: { name: issue.project!.name }, state: { name: "Backlog" }, labels: { nodes: [{ name: "infrastructure" }] } },
        { identifier: "SMD-2000", updatedAt: "2026-09-22T02:00:00.000Z", trashed: false, project: { name: "P" }, state: { name: "Backlog" }, labels: { nodes: [] } },
        { identifier: "SMD-666", updatedAt: "2026-09-22T02:00:00.000Z", trashed: true, project: { name: "P" }, state: { name: "Backlog" }, labels: { nodes: [] } },
      ] } } as T, errors: [] };
      return fakeGql<T>(q, vars);
    };
    const census2 = await censusOf(board, ["p1"]);
    // SMD-5218: the census asks for each issue's children, bounded as the fetch is, and says when Linear has more.
    let censusQuery = "";
    const kids: Gql = async <T,>(q: string) => {
      censusQuery = q;
      return { data: { issues: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: [
        { identifier: "SMD-10", updatedAt: "2026-09-22T02:00:00.000Z", trashed: false, project: { name: "P" }, state: { name: "Backlog" }, labels: { nodes: [] }, children: { pageInfo: { hasNextPage: true }, nodes: [{ identifier: "SMD-12" }, { identifier: "SMD-11" }] } },
        { identifier: "SMD-20", updatedAt: "2026-09-22T02:00:00.000Z", trashed: false, project: { name: "P" }, state: { name: "Backlog" }, labels: { nodes: [] }, children: { pageInfo: { hasNextPage: false }, nodes: [] } },
      ] } } as T, errors: [] };
    };
    const census3 = await censusOf(kids, ["p1"]);
    ok(censusQuery.includes(`children(first: ${CHILDREN_BOUND}) { pageInfo { hasNextPage } nodes { identifier } }`)
        && JSON.stringify(census3.map((c) => [c.identifier, c.children, c.childrenMore])) === JSON.stringify([["SMD-10", ["SMD-11", "SMD-12"], true], ["SMD-20", [], false]]),
      `the census asks for each issue's children up to the fetch's bound, each row carrying them in one order and whether Linear has more (SMD-5218) (${JSON.stringify(census3)})`);
    // The plan: children compared with the row's facet, a row from before the facet read as none.
    const kidRow = (children?: string[]) => new Map([["SMD-10", [row("k", "", { linear_updated_at: "2026-09-22T02:00:00.000Z", ...(children ? { children } : {}) }, null, null)]]]);
    const kidCensus = (children: string[]): Census => [{ identifier: "SMD-10", updatedAt: "2026-09-22T02:00:00.000Z", children }];
    const kidPlans = [
      planPass(kidCensus(["SMD-12", "SMD-11"]), kidRow(["SMD-11", "SMD-12"])),
      planPass(kidCensus(["SMD-11", "SMD-12", "SMD-13"]), kidRow(["SMD-11", "SMD-12"])),
      planPass(kidCensus(["SMD-11"]), kidRow(["SMD-11", "SMD-12"])),
      planPass(kidCensus([]), kidRow()),
      planPass(kidCensus(["SMD-11"]), kidRow()),
      planPass(kidCensus(["SMD-11"]), kidRow(issueFacets({ ...issue, children: { nodes: [{ identifier: "SMD-11" }] } }).children as string[])),
    ].map((pl) => (pl.stale.length ? "stale" : "unchanged"));
    ok(JSON.stringify(kidPlans) === JSON.stringify(["unchanged", "stale", "stale", "unchanged", "stale", "unchanged"]),
      `a parent is re-read when a child is added or moves away though its updatedAt did not move; the same children in another order, and none on a row from before the facet, are unchanged; children on such a row re-read it, and once the write records them the plan settles (SMD-5218) (${kidPlans.join(", ")})`);
    const pastLine = formatReport({ initiative: "I", projects: 1, census: 1, plan: planPass([], new Map()), tally: { captured: 0, updated: 0, patched: 0, unchanged: 0, refused: 0 }, derived: noDerived(), twinsMarked: 0, noVector: 0, errors: [], chainRefusals: [], headWindow: 0, listed: [], childrenPast: ["SMD-10"] }, false);
    ok(pastLine.includes(`  children past the bound: 1 issue(s) with more than ${CHILDREN_BOUND} sub-issues — SMD-10: those past it are no parent_of links (SMD-5218)`),
      `the pass says which issues have more children than the bound (${pastLine.split("\n").at(-1)})`);
    ok(census2.map((c) => c.identifier).join(",") === "SMD-1936,SMD-2000", `a trashed issue falls out of the census, so its row would be extra and a fresh deletion is never captured (${census2.map((c) => c.identifier).join(",")})`);
    const onlyBrain = fakeBrain({ K: { content: text, metadata: withFacets, supersedes: null, created_at: null } });
    const onlyWriter: Writer = { ...live, store: onlyBrain.store, fingerprintOf: onlyBrain.fingerprintOf, holderOf: onlyBrain.holderOf, log: () => {} };
    const rep = await runPass({ gql: board, readRows: async () => onlyBrain.brainRows(), writer: onlyWriter, initiative: "Open Brain", full: false, only: ["SMD-1936", "SMD-9999"] });
    // A forgotten ticket stays out though named (SMD-1723 review pass 8): listed forgotten, nothing written.
    const forgotBrain = fakeBrain({ K: { content: text, metadata: withFacets, supersedes: null, created_at: null } });
    const forgotWriter: Writer = { ...onlyWriter, store: forgotBrain.store, fingerprintOf: forgotBrain.fingerprintOf, holderOf: forgotBrain.holderOf };
    const repForgot = await runPass({ gql: board, readRows: async () => forgotBrain.brainRows(), readForgotten: async () => new Set([identityHash("SMD-2000")]), writer: forgotWriter, initiative: rep.initiative, full: false, only: ["SMD-2000"] });
    ok(JSON.stringify(repForgot.forgotten) === '["SMD-2000"]' && repForgot.tally.captured === 0 && forgotBrain.writes.length === 0 && repForgot.errors.length === 0,
      `--only a forgotten ticket: left out, listed forgotten, nothing written (${JSON.stringify(repForgot.forgotten)}; ${forgotBrain.writes.length} write(s); ${JSON.stringify(repForgot.errors)})`);
    // The pass hands the ledger's set to the ticket's parts (SMD-1723 review pass 8: a pass that kept it to the plan
    // captured a forgotten section): a ticket fetched with a dated section the brain forgot writes the head, not it.
    const secDesc = "## Problem\n\nx\n\n## Update 2026-09-19 (board audit)\n\nStill open.";
    const sectionedBoard: Gql = async <T,>(q: string, vars?: Record<string, unknown>) => {
      const res = await board<T>(q, vars);
      const d = res.data as Record<string, unknown> | null;
      if (d) for (const [k, v] of Object.entries(d)) if (v && typeof v === "object" && "identifier" in v) d[k] = { ...v, description: secDesc };
      return res;
    };
    const secPart = linearAdapter.map({ ...issue, description: secDesc }).derived![0];
    const secBrain = fakeBrain({ K: { content: text, metadata: withFacets, supersedes: null, created_at: null } });
    const secCaptures: string[] = [];
    const secWriter: Writer = { ...onlyWriter, fingerprintOf: secBrain.fingerprintOf, holderOf: secBrain.holderOf, holderOfIdentity: async () => null, structure: async () => {},
      store: { ...secBrain.store, captureThought: async (o) => { if (o.derivedFrom) secCaptures.push("section"); return secBrain.store.captureThought(o); } } };
    const repSec = await runPass({ gql: sectionedBoard, readRows: async () => secBrain.brainRows(), readForgotten: async () => new Set([identityHash(secPart.identity.key)]), writer: secWriter, initiative: rep.initiative, full: false, only: ["SMD-1936"] });
    ok(secCaptures.length === 0 && repSec.derived.refused === 1 && repSec.errors.length === 0,
      `a pass over a ticket whose dated section the brain forgot leaves the section out (${secCaptures.length} section capture(s); ${JSON.stringify(repSec.derived)}; ${JSON.stringify(repSec.errors)})`);
    // A claimed row for another ticket beside an unadopted hand capture: the pass reads the headers because something is missing, and adopts (fourth review pass).
    const mixed = fakeBrain({
      K: { content: renderIssue({ ...issue, identifier: "SMD-2000", title: "other" }), metadata: { ...issueFacets({ ...issue, identifier: "SMD-2000" }), linear_updated_at: "2026-09-22T02:00:00.000Z" }, supersedes: null, created_at: null },
      H: { content: text, metadata: { source: "mcp" }, supersedes: null, created_at: null },
    });
    const scans: boolean[] = [];
    const mixedWriter: Writer = { ...live, store: mixed.store, fingerprintOf: mixed.fingerprintOf, holderOf: mixed.holderOf, log: () => {} };
    const repMixed = await runPass({ gql: board, readRows: async (scan) => { scans.push(scan); return mixed.brainRows().filter((r) => scan || "issue" in r.metadata); }, writer: mixedWriter, initiative: "Open Brain", full: false });
    ok(JSON.stringify(scans) === "[false,true]" && repMixed.tally.captured === 0 && repMixed.tally.patched === 1 && mixed.rows.get("H")!.metadata.issue === "SMD-1936" && mixed.rows.size === 2,
      `the hand capture is read on the second look and adopted, not captured beside (scans ${JSON.stringify(scans)}, ${JSON.stringify(repMixed.tally)})`);
    // Thirteenth review pass: a STALE ticket's pass scans the headers too, so a later paste of an adopted ticket with a text that is not Linear's is chained, not left as a second answer.
    const staleMixed = fakeBrain({
      A: { content: text, metadata: { ...withFacets, linear_updated_at: "2026-09-22T00:30:00.000Z" }, supersedes: null, created_at: "2026-09-22T00:00:00Z" },
      P: { content: renderIssue({ ...issue, state: { name: "Todo", type: "unstarted" } }), metadata: { source: "mcp" }, supersedes: null, created_at: "2026-09-23T00:00:00Z" },
    });
    const staleScans: boolean[] = [];
    const staleWriter: Writer = { ...live, store: staleMixed.store, fingerprintOf: staleMixed.fingerprintOf, holderOf: staleMixed.holderOf, log: () => {} };
    const repStale = await runPass({ gql: board, readRows: async (scan) => { staleScans.push(scan); return staleMixed.brainRows().filter((r) => scan || "issue" in r.metadata); }, writer: staleWriter, initiative: "Open Brain", full: false, only: ["SMD-1936"] });
    ok(JSON.stringify(staleScans) === "[false,true]" && repStale.tally.patched === 1 && repStale.tally.updated === 0 && staleMixed.rows.get("A")!.supersedes === "P" && staleMixed.rows.get("P")!.supersedes === null,
      `a stale ticket's pass reads the headers, patches the adopted holder of the current text and chains the later paste under it (scans ${JSON.stringify(staleScans)}, ${JSON.stringify(repStale.tally)}, P→${staleMixed.rows.get("P")!.supersedes}, A→${staleMixed.rows.get("A")!.supersedes})`);
    ok(rep.plan.unchanged === 1 && rep.tally.unchanged === 1 && rep.errors.length === 1 && /not in the census/.test(rep.errors[0].error) && rep.errors[0].identifier === "SMD-9999" && rep.tally.captured === 0,
      `--only fetches the named identifier though the plan calls it unchanged, and names the one the census lacks; the missing SMD-2000 is not touched (${JSON.stringify({ tally: rep.tally, errors: rep.errors })})`);
    // The census the findings step is handed (SMD-2681): every ticket the board lists — one the plan calls unchanged, one this pass did not touch — and not a trashed one.
    ok(JSON.stringify([...rep.listed].sort()) === JSON.stringify(["SMD-1936", "SMD-2000"]) && rep.plan.unchanged === 1,
      `the pass reports the whole census as listed, not what it fetched (${JSON.stringify(rep.listed)})`);
    let refusedProjects = false;
    try { await initiativeProjects(async <T,>(q: string) => board<T>(q, { after: "more" }), "Open Brain"); } catch (e) { refusedProjects = /more than 50 projects/.test((e as Error).message); }
    ok(refusedProjects, "an initiative with more projects than one page is refused, not silently shortened");

    // A moved text with a fallback answer: the old text's people fall with the tags the answer did not set (tagsOverExisting, the shared rule).
    r = await run({ ...recorder, tags: async () => { calls.push("tags"); return { topics: ["uncategorized"], type: "observation", metadata_extraction_failed: "provider_timeout" }; } }, [row("cur", text, { ...withFacets, people: ["someone"] }, null, null)], done);
    ok(r.r.outcome === "updated" && r.calls[2]?.includes("people") === true && r.calls[2]?.includes("metadata_extraction_failed") === true, `a fallback answer on an edit nulls the old text's people it did not set and carries the marker (${r.calls.join("; ")})`);
    // The update branch clears a twin's stale refusal too.
    r = await run(recorder, [row("B", text, { ...withFacets, status: "Done", status_type: "completed" }, "2026-09-23T00:00:00Z", "A"), row("A", text, { text_refused_by: "Z" }, "2026-09-22T00:00:00Z", null)], { ...issue, state: { name: "In Progress", type: "started" } });
    ok(r.calls.some((c) => c === "update A patch(text_refused_by)"), `after a text update the twin's refusal marker is cleared (${r.calls.join("; ")})`);
    ok(/DROPPED/.test(desiredPointers([row("H", text, {}, null, "X"), row("T", text, {}, null, "Y")]).map((c) => c.dropped?.join() ?? "").join()) === false && desiredPointers([row("H", text, {}, null, "X"), row("T", text, {}, null, "Y")]).at(-1)?.dropped?.join() === "Y", "a second outside pointer is named as dropped on the tail's change, not lost in silence");
    // A refused set undoes the sets that landed too, not the clears alone.
    sets = 0;
    const thirdFails: Writer["store"] = { captureThought: recorder.store.captureThought, updateThought: async (o) => { if (o.provenance && o.provenance.supersedes != null && ++sets === 3) { calls.push(`update ${o.id} supersedes=${o.provenance.supersedes} → WOULD_CYCLE`); return { ok: false, error: "WOULD_CYCLE" }; } return recorder.store.updateThought(o); } };
    r = await run({ ...recorder, store: thirdFails }, [row("H", text, withFacets, "2026-09-23T00:00:00Z", null), row("A", text, {}, "2026-09-22T00:00:00Z", "F"), row("B", text, {}, "2026-09-21T00:00:00Z", null)]);
    ok(r.r.chainRefusal !== undefined && r.calls.join("; ") === "update A supersedes=null; update H supersedes=A; update A supersedes=B; update B supersedes=F → WOULD_CYCLE; update H supersedes=null; update A supersedes=F",
      `every write before the refusal is undone, each row once, to what it held — H back to null, A back to F (${r.calls.join("; ")})`);
    // …but a capture-only key's pointer is not written back: board-sync's
    // write would make it a pointer 082's lapse never clears (SMD-2670).
    sets = 0;
    const secondFails: Writer["store"] = { captureThought: recorder.store.captureThought, updateThought: async (o) => { if (o.provenance && o.provenance.supersedes != null && ++sets === 2) { calls.push(`update ${o.id} supersedes=${o.provenance.supersedes} → WOULD_CYCLE`); return { ok: false, error: "WOULD_CYCLE" }; } return recorder.store.updateThought(o); } };
    const lines: string[] = [];
    r = await run({ ...recorder, store: secondFails, log: (l) => lines.push(l) }, [row("H", text, withFacets, "2026-09-23T00:00:00Z", null), { ...row("A", text, {}, "2026-09-22T00:00:00Z", "F"), capture_pointer: true }, row("B", text, {}, "2026-09-21T00:00:00Z", null)]);
    ok(r.calls.join("; ") === "update A supersedes=null; update H supersedes=A; update A supersedes=B → WOULD_CYCLE; update H supersedes=null; update A supersedes=null"
        && r.r.chainRefusal?.endsWith("the chain is as it was except A → F, a capture-only key's pointer, left cleared: written back by board-sync it would never lapse") === true,
      `a refused chain writes H back but leaves the key's A→F cleared, and says so (${r.calls.join("; ")}; ${r.r.chainRefusal})`);
    // …and when the key's row was already set before the refusal, it is put
    // back to cleared, not left on its new pointer (review pass 1).
    sets = 0;
    const thirdRefused: Writer["store"] = { captureThought: recorder.store.captureThought, updateThought: async (o) => { if (o.provenance && o.provenance.supersedes != null && ++sets === 3) { calls.push(`update ${o.id} supersedes=${o.provenance.supersedes} → WOULD_CYCLE`); return { ok: false, error: "WOULD_CYCLE" }; } return recorder.store.updateThought(o); } };
    r = await run({ ...recorder, store: thirdRefused }, [row("H", text, withFacets, "2026-09-23T00:00:00Z", "X"), { ...row("S", text, {}, "2026-09-22T00:00:00Z", "T"), capture_pointer: true }, row("O", text, {}, "2026-09-21T00:00:00Z", null)]);
    ok(r.calls.join("; ") === "update H supersedes=null; update S supersedes=null; update H supersedes=S; update S supersedes=O; update O supersedes=X → WOULD_CYCLE; update S supersedes=null; update H supersedes=X"
        && r.r.chainRefusal?.endsWith("the chain is as it was except S → T, a capture-only key's pointer, left cleared: written back by board-sync it would never lapse") === true,
      `a refusal after the key's row was set writes it back cleared, H back to X (${r.calls.join("; ")}; ${r.r.chainRefusal})`);
    lines.length = 0;
    r = await run({ ...recorder, log: (l) => lines.push(l) }, [row("H", text, withFacets, "2026-09-23T00:00:00Z", null), { ...row("A", text, {}, "2026-09-22T00:00:00Z", "F"), capture_pointer: true }, row("B", text, {}, "2026-09-21T00:00:00Z", null)]);
    ok(r.calls.join("; ") === "update A supersedes=null; update H supersedes=A; update A supersedes=B" && lines.some((l) => l.includes("A → B (was F) — its pointer onto F is a capture-only key's, which lapses only where its capture wrote it, and is DROPPED, not carried to the tail")),
      `the chain lands without carrying the key's pointer to B, and the pass says so (${r.calls.join("; ")}; ${lines.join(" ⏎ ")})`);
    // The structure hook (SMD-1867): called once, with the row that holds the
    // ticket and the adapter's mapping, after a capture, an adoption, a patch
    // and an edit; not on a dry run; not for a text another ticket claims.
    {
      const seen: string[] = [];
      const hooked: Writer = { ...recorder, structure: async (id, s) => { seen.push(`${id}:${s.identity.key}:${s.links.map((l) => `${l.relation}=${l.target}`).join("+")}:${s.mentions.length}`); } };
      const expectHook = async (label: string, rows: BrainRow[], iss: LinearIssue, want: string[]) => {
        seen.length = 0; calls.length = 0;
        await syncIssue(hooked, iss, rows);
        ok(JSON.stringify(seen) === JSON.stringify(want), `${label}: structure recorded ${JSON.stringify(want)} (got ${JSON.stringify(seen)})`);
      };
      const sig = "SMD-1936:references=SMD-1730:2";
      await expectHook("a capture", [], issue, [`new:${sig}`]);
      await expectHook("a facet patch on the head", [row("cur", text, { source: "linear", issue: "SMD-1936" }, null, null)], issue, [`cur:${sig}`]);
      await expectHook("an unchanged head", [row("cur", text, { ...issueFacets(issue) }, null, null)], issue, [`cur:${sig}`]);
      await expectHook("an edit", [row("cur", "old text", { ...issueFacets(issue), linear_updated_at: "2026-09-21T00:00:00.000Z" }, null, null)], issue, [`cur:${sig}`]);
      await expectHook("a parent and a relation", [], { ...issue, parent: { identifier: "SMD-949" }, relations: { nodes: [{ type: "blocks", relatedIssue: { identifier: "SMD-1814" } }] } }, ["new:SMD-1936:blocks=SMD-1814+child_of=SMD-949+references=SMD-1730:2"]);
      const held: Writer = { ...hooked, holderOf: async () => row("H", text, { source: "linear", issue: "SMD-2000" }, null, null) };
      seen.length = 0;
      await syncIssue(held, issue, []);
      ok(seen.length === 0, "a text held under another ticket's claim records no structure (the row is not this ticket's)");
      seen.length = 0;
      await syncIssue({ ...hooked, dryRun: true }, issue, []);
      ok(seen.length === 0, "a dry run records no structure");
      seen.length = 0;
      await syncIssue(recorder, issue, []);
      ok(seen.length === 0 && calls.length > 0, "a Writer without the hook writes rows alone (a brain before 053)");
      // A hook that fails after the row took this pass's watermark: the
      // watermark comes off so the next pass reads the ticket as stale and
      // retries the structure; the error still fails the issue (fourth review
      // pass, independent read — the ticket would otherwise read unchanged
      // and stay edge-less until it next moved in Linear).
      const failing: Writer = { ...recorder, structure: async () => { throw new Error("validator said no"); } };
      calls.length = 0;
      let thrown = "";
      try { await syncIssue(failing, issue, [row("cur", text, { source: "linear", issue: "SMD-1936" }, null, null)]); } catch (e) { thrown = (e as Error).message; }
      ok(/validator said no/.test(thrown) && /watermark cleared/.test(thrown) && calls.at(-1) === "update cur patch(linear_updated_at)", `a failing hook clears the watermark and fails the issue with the hook's reason (${thrown.slice(0, 80)}; ${calls.join("; ")})`);
      // The shape update_thought leaves (046's shallow merge keeps a JSON null), not an absent key (fifth review pass).
      const planAfter = planPass([{ identifier: "SMD-1936", updatedAt: issue.updatedAt }], new Map([["SMD-1936", [row("cur", text, { ...issueFacets(issue), linear_updated_at: null as unknown as string }, null, null)]]]));
      ok(planAfter.stale.length === 1, "…and a row whose watermark was nulled is stale to the next pass's plan");
      // A twin carrying the watermark makes the group read unchanged; the clear reaches it too.
      calls.length = 0;
      try { await syncIssue(failing, issue, [row("cur", text, { source: "linear", issue: "SMD-1936" }, null, null), row("twin", "older text", { ...issueFacets(issue) }, "2026-09-20T00:00:00Z", null)]); } catch { /* the hook's error */ }
      ok(calls.filter((c) => /patch\(linear_updated_at\)$/.test(c)).map((c) => c.split(" ")[1]).sort().join(",") === "cur,twin", `…and every row of the group carrying a watermark is cleared, not the head alone (${calls.filter((c) => /linear_updated_at\)$/.test(c)).join("; ")})`);
    }
    // A ticket's dated sections beside the head (SMD-2059): captured with the
    // ticket, derived_from its row, type observation over the model's guess;
    // found by identity on later passes and judged as the ticket's text is.
    {
      const sectioned: LinearIssue = { ...issue, description: "## Problem\n\nx\n\n## Update 2026-09-19 (board audit)\n\nStill open." };
      const part = linearAdapter.map(sectioned).derived![0];
      const seen: string[] = [];
      const parts: Writer = { ...recorder, structure: async (id, s) => { seen.push(`${id}:${s.identity.key}`); }, holderOfIdentity: async () => null };
      const headRow = row("cur", renderIssue(sectioned), { ...issueFacets(sectioned) }, null, null);
      calls.length = 0;
      let r = await syncIssue(parts, sectioned, []);
      ok(r.outcome === "captured" && r.derived?.captured === 1 && calls.join("; ") === 'embed; tags; capture "Backlog" vec=yes type=task; embed; tags; capture - vec=yes type=observation from=new' && seen.join(" ") === `new:SMD-1936 new:${part.identity.key}`, `a capture writes the ticket, then its dated section — a vector and tags of its own, type observation over the model's guess, no status, derived_from the head — and records both structures (${calls.join("; ")}; ${seen.join(" ")})`);
      const existed: Writer = { ...parts, store: { ...recorder.store, captureThought: async (o) => (o.derivedFrom ? { id: "other", existed: true, supersedes: null } : recorder.store.captureThought(o)) } };
      seen.length = 0;
      r = await syncIssue(existed, sectioned, []);
      ok(r.derived?.refused === 1 && r.derived.captured === 0 && seen.join(" ") === "new:SMD-1936", `a section's text taken by another row in the last instant is refused, not taken — the identity is not re-keyed onto that row (${JSON.stringify(r.derived)}; ${seen.join(" ")})`);
      // …and a holder known BEFORE the write is refused before any model call
      // is paid (second review pass, independent read: a near-twin section —
      // 016's fingerprint folds case and whitespace — cost two model calls and
      // a facet merge onto the holder every pass).
      const heldText: Writer = { ...parts, holderOf: async (fp) => (fp === fakeFingerprint(part.text) ? row("twin", part.text, { source: "linear", ticket: "SMD-1936" }, null, null) : null) };
      calls.length = 0; seen.length = 0;
      r = await syncIssue(heldText, sectioned, []);
      ok(r.derived?.refused === 1 && calls.join("; ") === 'embed; tags; capture "Backlog" vec=yes type=task' && seen.join(" ") === "new:SMD-1936", `a section whose text another thought holds is refused before the vector and the tags are paid for; the ticket's own capture is the only model work (${calls.join("; ")}; ${seen.join(" ")})`);
      const held: Writer = { ...parts, holderOfIdentity: async () => row("d1", part.text, { ...part.facets, source: "linear" }, null, null) };
      calls.length = 0; seen.length = 0;
      r = await syncIssue(held, sectioned, [headRow]);
      ok(r.outcome === "unchanged" && r.derived?.unchanged === 1 && calls.length === 0 && seen.join(" ") === `cur:SMD-1936 d1:${part.identity.key}`, `an unchanged ticket whose section already stands as written: no model call, both structures re-recorded (${calls.join("; ") || "no calls"}; ${seen.join(" ")})`);
      const movedPart: Writer = { ...parts, holderOfIdentity: async () => row("d1", "old section text", { ...part.facets, source: "linear" }, null, null) };
      calls.length = 0;
      r = await syncIssue(movedPart, sectioned, [headRow]);
      ok(r.derived?.updated === 1 && /^embed; tags; update d1 content patch\(.*\) vec$/.test(calls.join("; ")), `a section whose text moved is edited on its own row with a fresh vector and tags (${calls.join("; ")})`);
      // SMD-4503: the section's edit clears what the fresh answer leaves out, as the ticket's does — the old text's person
      // to [], an earlier alias's type_raw to null — and sends no tag key the row lacks.
      const sectionPatches: Record<string, unknown>[] = [];
      const taggedPart: Writer = {
        ...parts,
        holderOfIdentity: async () => row("d1", "old section text", { ...part.facets, source: "linear", people: ["Old"], type_raw: "todo" }, null, null),
        store: { ...recorder.store, updateThought: async (o) => { if (o.id === "d1" && o.content !== undefined && o.metadataPatch) sectionPatches.push(o.metadataPatch); return recorder.store.updateThought(o); } },
      };
      r = await syncIssue(taggedPart, sectioned, [headRow]);
      const sentPart = sectionPatches[0] ?? {};
      ok(r.derived?.updated === 1 && sectionPatches.length === 1 && JSON.stringify(sentPart.people) === "[]" && "type_raw" in sentPart && sentPart.type_raw === null
          && !["action_items", "dates_mentioned", "metadata_extraction_failed"].some((k) => k in sentPart),
        `a section whose text moved, its row holding the old text's person and an earlier alias's type_raw, is edited with people [] and type_raw null; keys the row lacks are not sent (SMD-4503) (${JSON.stringify(sentPart)})`);
      const behind: Writer = { ...parts, holderOfIdentity: async () => row("d1", part.text, { source: "linear", ticket: "SMD-1936" }, null, null) };
      calls.length = 0;
      r = await syncIssue(behind, sectioned, [headRow]);
      ok(r.derived?.patched === 1 && calls.join("; ") === "update d1 patch(section,observed_at,type,url,linear_updated_at,genre)", `a section row behind on its facets is patched alone, no model call (${calls.join("; ")})`);
      const dup: Writer = { ...movedPart, store: { ...recorder.store, updateThought: async (o) => (o.content !== undefined ? { ok: false, error: "DUPLICATE_CONTENT" } : recorder.store.updateThought(o)) } };
      r = await syncIssue(dup, sectioned, [headRow]);
      ok(r.derived?.refused === 1 && r.outcome === "unchanged", "a section whose new text another thought holds is refused and said; the ticket's own outcome stands");
      // SMD-5763: stored metadata that is no JSON object reaches the egress gate as it is, at the ticket's edit and at a
      // section's. Under allow with a deny term the rows whose metadata is a raw writer's string are edited with no
      // vector and no tags, each edit recording the rule unreadable-metadata; the same rows with the usual metadata are
      // embedded and tagged as before. The tooth: spread the metadata again at either call site and the string reaches
      // the gate as an object keyed by character, the deny term misses it, and the string-metadata row (the second) fails.
      {
        const facetsA = { source: "linear", status: "Done" };
        ok(([["health"], "health", 7, false] as unknown[]).every((m) => gateMetadata(m as Record<string, unknown>, facetsA) === m)
            && JSON.stringify(gateMetadata({ topics: ["t"], status: "Backlog" }, facetsA)) === JSON.stringify({ topics: ["t"], status: "Done", source: "linear" })
            && JSON.stringify(gateMetadata(undefined, facetsA)) === JSON.stringify(facetsA) && JSON.stringify(gateMetadata(null, facetsA)) === JSON.stringify(facetsA),
          "the gate's metadata for an edit: an array, a string, a number or a boolean as it is; an object under the facets; none or null the facets alone (SMD-5763)");
        const rules: string[] = [];
        const denyTopic: Writer = {
          ...parts,
          cfg: resolveEmbedConfig({ OB1_EGRESS_POLICY: "allow", OB1_EGRESS_DENY: "topic:health" }),
          store: { ...recorder.store, updateThought: async (o) => { if (o.content !== undefined) rules.push(`${o.id}:${o.actor?.egress?.embeddings?.rule ?? "none"}/${o.actor?.egress?.chat?.rule ?? "none"}`); return recorder.store.updateThought(o); } },
        };
        const tried = async (w: Writer, head: BrainRow): Promise<SyncOutcome | string> => {
          calls.length = 0; rules.length = 0;
          try { return await syncIssue(w, sectioned, [head]); } catch (e) { return (e as Error).message.split("\n")[0]; }
        };
        const unreadable = '{"topics":["health"]}' as unknown as Record<string, unknown>;
        const stringly = await tried({ ...denyTopic, holderOfIdentity: async () => row("d1", "old section text", unreadable, null, null) }, row("cur", text, unreadable, null, null));
        ok(typeof stringly !== "string" && stringly.outcome === "updated" && stringly.noVector && stringly.derived?.updated === 1
            && /^update cur content patch\([^)]*\); update d1 content patch\([^)]*\)$/.test(calls.join("; "))
            && rules.join(" ") === "cur:unreadable-metadata/unreadable-metadata d1:unreadable-metadata/unreadable-metadata",
          `under allow with a deny term, a ticket row and a section row whose stored metadata is a JSON string are edited with no vector and no model call, the rule unreadable-metadata on each edit (SMD-5763) (${typeof stringly === "string" ? `threw: ${stringly}` : stringly.outcome}; ${calls.join("; ")}; ${rules.join(" ")})`);
        const usual = await tried({ ...denyTopic, holderOfIdentity: async () => row("d1", "old section text", { ...part.facets, source: "linear" }, null, null) }, row("cur", text, { ...issueFacets(issue) }, null, null));
        ok(typeof usual !== "string" && usual.outcome === "updated" && !usual.noVector && usual.derived?.updated === 1
            && /^embed; tags; update cur content patch\([^)]*\) vec; embed; tags; update d1 content patch\([^)]*\) vec$/.test(calls.join("; "))
            && rules.join(" ") === "cur:no-deny-term/no-deny-term d1:no-deny-term/no-deny-term",
          `…and the same rows with the usual metadata are embedded and tagged as before (${typeof usual === "string" ? `threw: ${usual}` : usual.outcome}; ${calls.join("; ")}; ${rules.join(" ")})`);
      }
      ok((await syncIssue({ ...parts, dryRun: true }, sectioned, [])).derived?.captured === 0 && (await syncIssue(recorder, sectioned, [])).derived?.captured === 0, "a dry run and a brain before 053 (no identity lookup) write no sections");
      const failing: Writer = { ...parts, holderOfIdentity: async () => { throw new Error("identity lookup failed"); } };
      calls.length = 0;
      let thrownPart = "";
      try { await syncIssue(failing, sectioned, [headRow]); } catch (e) { thrownPart = (e as Error).message; }
      // A section the brain forgot (SMD-1723 review pass 8): with no row standing it is left out, no model call and no
      // write, the ticket's own structure recorded; one reinstated (a row stands) is judged as any; a part refused OB005
      // keeps its code through the recovery's rethrow, so the pass says forgotten, not an error.
      const forgotPart: Writer = { ...parts, forgotten: new Set([identityHash(part.identity.key)]) };
      calls.length = 0; seen.length = 0;
      r = await syncIssue(forgotPart, sectioned, [headRow]);
      ok(r.derived?.refused === 1 && r.derived.captured === 0 && calls.length === 0 && seen.join(" ") === "cur:SMD-1936",
        `a forgotten section with no row is left out: no model call, no write (${JSON.stringify(r.derived)}; ${calls.join("; ")}; ${seen.join(" ")})`);
      r = await syncIssue({ ...held, forgotten: forgotPart.forgotten }, sectioned, [headRow]);
      ok(r.derived?.unchanged === 1 && r.derived.refused === 0, `a forgotten section reinstated (its row stands) is judged as any (${JSON.stringify(r.derived)})`);
      const refusedPart: Writer = { ...parts, store: { ...recorder.store, captureThought: async (o) => { if (o.derivedFrom) throw Object.assign(new Error("this text was forgotten"), { errno: "OB005" }); return recorder.store.captureThought(o); } } };
      let refusedErrno: string | undefined;
      try { await syncIssue(refusedPart, sectioned, [headRow]); } catch (e) { refusedErrno = (e as { errno?: string }).errno; }
      ok(refusedErrno === "OB005", `a section refused OB005 keeps the code through the recovery's rethrow (${refusedErrno})`);
      ok(/identity lookup failed/.test(thrownPart) && /watermark cleared/.test(thrownPart) && calls.at(-1) === "update cur patch(linear_updated_at)", `a section that fails clears the ticket's watermark, as a failed structure does, so the next pass retries it (${thrownPart.slice(0, 70)})`);
    }
    // No projects is no board.
    let refusedEmpty = false;
    const empty: Gql = async <T,>() => ({ data: { initiatives: { pageInfo: { hasNextPage: false, endCursor: "" }, nodes: [{ name: "Open Brain", projects: { pageInfo: { hasNextPage: false }, nodes: [] } }] } } as T, errors: [] });
    try { await initiativeProjects(empty, "Open Brain"); } catch (e) { refusedEmpty = /no projects/.test((e as Error).message); }
    ok(refusedEmpty, "an initiative with no projects is refused by name, not an empty census");

    // A closed ticket's claims (SMD-3600): the step against a fake connection — off before 118 and without the
    // group, each said by name; on, one call carrying the run, the dry run and the writer's envelope.
    {
      const fakeSql = (answers: Record<string, unknown>[][], seen: unknown[][]) =>
        (async (_s: TemplateStringsArray, ...values: unknown[]) => { seen.push(values); return answers.shift() ?? []; }) as unknown as SQL;
      const before118 = await closedClaimsStep(fakeSql([[{ ok: false }]], []), { name: ACTOR_NAME });
      const ungranted = await closedClaimsStep(fakeSql([[{ ok: true }], [{ ok: false }]], []), { name: ACTOR_NAME });
      ok("off" in before118 && /^migration 118 is not applied/.test(before118.off) && "off" in ungranted && /lacks the closedclaims grant group .*--groups closedclaims/.test(ungranted.off),
        `the step is off before 118 and for a role without the closedclaims group, each said by name (${"off" in before118 ? before118.off.slice(0, 40) : "on"}; ${"off" in ungranted ? ungranted.off.slice(0, 50) : "on"})`);
      const seen: unknown[][] = [];
      const claimRow = { id: "c1", issue: "SMD-1", piece: "PR 1", holder: "codex", state: "released", expires_at: "2026-11-03T01:00:00Z", released_at: "2026-11-03T02:00:00Z", ticket_status: "Done" };
      const on = await closedClaimsStep(fakeSql([[{ ok: true }], [{ ok: true }], [{ r: { outcome: "released", released: [claimRow] } }]], seen), { name: ACTOR_NAME, via: SELF, session: "s" });
      const got = "step" in on ? await on.step.run({ run: "sync-linear.ts@T", dryRun: true }) : [];
      const call = seen.at(-1) ?? [];
      ok("step" in on && got.length === 1 && call[0] === "sync-linear.ts@T" && call[1] === true && (call[2] as { name?: string } | null)?.name === ACTOR_NAME,
        `on, the step makes one call with the run, the dry run and board-sync's envelope, and returns its claims (${JSON.stringify(call.slice(0, 2))})`);
      const line = formatClosedClaims([claimRow, { ...claimRow, id: "c2", piece: null, holder: "claude", expires_at: "2026-11-04T00:00:00Z" }], false);
      const dryLine = formatClosedClaims([{ ...claimRow, state: "live", released_at: null }], true);
      const many = formatClosedClaims(Array.from({ length: 12 }, (_, i) => ({ ...claimRow, id: `c${i}` })), false);
      const odd = formatClosedClaims([{ ...claimRow, ticket_status: `Done\n\t${String.fromCharCode(0x202e)}x${String.fromCharCode(7)}${"y".repeat(100)}` }, { ...claimRow, ticket_status: "  ", ticket_status_type: "canceled" }], false);
      ok(formatClosedClaims([], false) === null && line === `  claims on closed tickets: released 2 — SMD-1 "PR 1" by codex (lapsed, Done), SMD-1 by claude (live, Done)`
         && dryLine === `  claims on closed tickets: would release 1 — SMD-1 "PR 1" by codex (live, Done)` && many !== null && many.endsWith(", …") && many.split(" by ").length === 11
         && odd === `  claims on closed tickets: released 2 — SMD-1 "PR 1" by codex (lapsed, Done x ${"y".repeat(53)}), SMD-1 "PR 1" by codex (lapsed, canceled)`,
        `the pass's line: none says nothing; each claim with its piece quoted, its holder, whether it had lapsed when released and the ticket's status; a dry run says would; ten named, then … (${line})`);
      // After a pass: the dry run passed on, the line said; a failure said and counted; nothing when off or stopping.
      const asked: boolean[] = [], logged: string[] = [], warned: string[] = [];
      const o = { run: "r", log: (l: string) => logged.push(l), warn: (l: string) => warned.push(l) };
      const fine: ClosedClaimsStep = { run: async ({ dryRun }) => { asked.push(dryRun); return [claimRow]; } };
      const broken: ClosedClaimsStep = { run: async () => { throw new Error("permission denied for function release_closed_ticket_claims\nDETAIL"); } };
      const codes = [
        await releaseClosedClaims(fine, { ...o, dryRun: true, stopping: false }),
        await releaseClosedClaims(broken, { ...o, dryRun: false, stopping: false }),
        await releaseClosedClaims(null, { ...o, dryRun: false, stopping: false }),
        await releaseClosedClaims(fine, { ...o, dryRun: false, stopping: true }),
      ];
      ok(JSON.stringify(codes) === "[0,1,0,0]" && JSON.stringify(asked) === "[true]" && logged.length === 1 && /would release 1/.test(logged[0])
         && JSON.stringify(warned) === JSON.stringify(["  claims on closed tickets not released: permission denied for function release_closed_ticket_claims"]),
        `after a pass the step is asked with the pass's dry run and its line said; a failure is said on one line and fails the pass; off or stopping, it is not asked (${JSON.stringify(codes)}, ${JSON.stringify(asked)})`);
    }

    // The tickets' priorities (SMD-3666): the moves from the heads, the step's off and on, and its line after a pass.
    {
      const head = (h: Partial<PriorityHead>): PriorityHead => ({ issue: "SMD-1", label: "High", due: null, level: null, due_at: null, reason: null, source: null, ...h });
      const stated = { level: 3, reason: "Linear priority: High", source: false };
      const moves = priorityMoves([
        head({ issue: "SMD-1" }),                                                                   // no statement yet: stated
        head({ issue: "SMD-2", ...stated }),                                                        // as it stands: left
        head({ issue: "SMD-3", ...stated, label: "Urgent" }),                                       // a new level: stated
        head({ issue: "SMD-4", ...stated, due: "2026-12-01" }),                                     // a due day added: stated
        head({ issue: "SMD-5", ...stated, due: "2026-12-01", due_at: "2026-12-02T00:00:00+00:00" }), // the same instant (the day's end, SMD-3778), another spelling: left
        head({ issue: "SMD-6", ...stated, label: "No priority" }),                                  // unknown now: cleared
        head({ issue: "SMD-7", label: "No priority" }),                                             // unknown and none stated: left
        head({ issue: "SMD-8", ...stated, reason: null }),                                          // stated by an older writer's reason: stated
      ], false);
      const declaredMoves = priorityMoves([head({ issue: "SMD-2", ...stated }), head({ issue: "SMD-9", ...stated, source: true })], true);
      ok(JSON.stringify(moves.map((m) => `${m.issue} ${m.act}${m.act === "assert" ? ` ${m.level} ${m.due}` : ""}`)) === JSON.stringify(["SMD-1 assert 3 null", "SMD-3 assert 4 null", "SMD-4 assert 3 2026-12-02T00:00:00.000Z", "SMD-6 clear", "SMD-8 assert 3 null"])
         && JSON.stringify(declaredMoves.map((m) => m.issue)) === JSON.stringify(["SMD-2"]),
        `a ticket's priority is stated when none is, or the level, due day or reason moved; cleared when unknown; left as it stands; stated again when its tier would move with the declaration (${JSON.stringify(moves.map((m) => m.issue))} | ${JSON.stringify(declaredMoves.map((m) => m.issue))})`);
      const fakeSql = (answers: Record<string, unknown>[][], seen: unknown[][]) =>
        (async (_s: TemplateStringsArray, ...values: unknown[]) => { seen.push(values); return answers.shift() ?? []; }) as unknown as SQL;
      const before116 = await priorityStep(fakeSql([[{ ok: false }]], []), { name: ACTOR_NAME });
      const ungranted = await priorityStep(fakeSql([[{ ok: true }], [{ ok: false }]], []), { name: ACTOR_NAME });
      ok("off" in before116 && /^migration 116 is not applied/.test(before116.off) && "off" in ungranted && /^this role lacks SELECT on priority_assertions \(the priority grant group: .*--groups priority\)$/.test(ungranted.off),
        `the priority step is off before 116 and for a role without the priority group, the privilege it lacks named (${"off" in before116 ? before116.off.slice(0, 40) : "on"} | ${"off" in ungranted ? ungranted.off : "on"})`);
      const allowed = async () => null;
      const seen: unknown[][] = [];
      const on = await priorityStep(fakeSql([[head({ issue: "SMD-1" }), head({ issue: "SMD-6", ...stated, label: "No priority" })], [{ declared: false }],
        [{ r: { outcome: "asserted" } }], [{ r: { outcome: "refused", code: "ITEM_NOT_FOUND" } }]], seen), { name: ACTOR_NAME, via: SELF }, allowed);
      const dry = "step" in on ? await on.step.run({ dryRun: true }) : null;
      const onAgain = await priorityStep(fakeSql([[head({ issue: "SMD-1" }), head({ issue: "SMD-6", ...stated, label: "No priority" })], [{ declared: false }],
        [{ r: { outcome: "asserted" } }], [{ r: { outcome: "refused", code: "ITEM_NOT_FOUND" } }]], seen), { name: ACTOR_NAME, via: SELF }, allowed);
      const wrote = "step" in onAgain ? await onAgain.step.run({ dryRun: false }) : null;
      const assertCall = seen.at(-2) ?? [];
      ok(JSON.stringify(dry) === JSON.stringify({ asserted: 1, cleared: 1, refused: [] }) && JSON.stringify(wrote) === JSON.stringify({ asserted: 1, cleared: 0, refused: ["SMD-6 ITEM_NOT_FOUND"] })
         && assertCall[0] === "SMD-1" && assertCall[1] === 3 && assertCall[3] === "Linear priority: High" && (assertCall[4] as { name?: string; scope?: string }).name === ACTOR_NAME && (assertCall[4] as { scope?: string }).scope === "write",
        `on, a dry run counts the moves and writes nothing; a run states each as board-sync at write scope with Linear's word as the reason, and names a refusal (${JSON.stringify(dry)} | ${JSON.stringify(wrote)})`);
      const logged: string[] = [], warned: string[] = [];
      const o = { log: (l: string) => logged.push(l), warn: (l: string) => warned.push(l) };
      const codes = [
        await statePriorities({ run: async () => ({ asserted: 2, cleared: 1, refused: [] }) }, { ...o, dryRun: false, stopping: false }),
        await statePriorities({ run: async () => ({ asserted: 0, cleared: 0, refused: [] }) }, { ...o, dryRun: false, stopping: false }),
        await statePriorities({ run: async () => ({ asserted: 0, cleared: 0, refused: ["SMD-6 ITEM_NOT_FOUND"] }) }, { ...o, dryRun: false, stopping: false }),
        await statePriorities({ run: async () => { throw new Error("permission denied for function assert_priority\nDETAIL"); } }, { ...o, dryRun: false, stopping: false }),
        await statePriorities(null, { ...o, dryRun: false, stopping: false }),
      ];
      ok(JSON.stringify(codes) === "[0,0,1,1,0]" && JSON.stringify(logged) === JSON.stringify(["  ticket priorities: stated 2, cleared 1", "  ticket priorities: stated 0, cleared 0, refused 1 (SMD-6 ITEM_NOT_FOUND)"])
         && JSON.stringify(warned) === JSON.stringify(["  ticket priorities not stated: permission denied for function assert_priority"]),
        `after a pass the step's line is said when it moved anything, a refusal or a failure fails the pass, and off it is not asked (${JSON.stringify(codes)} | ${JSON.stringify(logged)})`);
    }

    if (bad === 0) console.log("sync-linear.ts self-check PASS");
    return bad === 0 ? 0 : 1;
  })();
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Every argument accounted for (db/cli.ts), as the other db/ scripts do it.
  const cli = commandLine("sync-linear.ts", {
    url: "one", initiative: "one", interval: "one", only: "one",
    "dry-run": "none", trigger: "none", loop: "none", audit: "none", full: "none", "self-check": "none", quiet: "none", "allow-refused": "none",
  }, { hints: { url: "<postgres://…>", initiative: "<name>", interval: "<seconds>", only: "<SMD-1,SMD-2>", loop: "(retired: --trigger, the coordinator's clock)" } });
  // The loop's clock is the coordinator's since SMD-3476: --trigger passes when it says.
  if (cli.has("loop")) { console.error("--loop is retired (SMD-3476): the coordinator runs board-sync's passes every OB1_BOARD_SYNC_INTERVAL seconds — name board-sync in OB1_PASSES; from a checkout, OB1_PASSES=board-sync bun db/coordinator.ts"); process.exit(2); }
  // The coordinator's clock (SMD-3476): a trigger starts the next pass when it
  // lands while the process waits for one (triggerGate). One during the start
  // or a pass is let go, so passes never overlap or queue: each starts on a
  // tick of the clock that found the process waiting.
  const trigger = cli.has("trigger");
  const gate = triggerGate();
  if (trigger) process.on(TRIGGER_SIGNAL, gate.trigger);
  // A dry run or an audit is a run of its own: under --trigger it would wait for a clock that never comes.
  for (const f of ["dry-run", "audit"] as const) if (trigger && cli.has(f)) { console.error(`--trigger takes no --${f}: it is the coordinator's mode, a pass at each of its triggers; run --${f} alone.`); process.exit(2); }
  if (cli.has("self-check")) process.exit(await selfCheck());
  // --audit is the whole board's census; --only would be read by nothing on that branch (fourth review pass).
  if (cli.has("audit") && cli.has("only")) { console.error("--audit takes no --only: the census is the whole board."); process.exit(2); }
  // …nor --full or --dry-run: the audit writes nothing and compares the census, not the text (eleventh review pass).
  for (const f of ["full", "dry-run"] as const) if (cli.has("audit") && cli.has(f)) { console.error(`--audit takes no --${f}: it writes nothing and compares the census alone.`); process.exit(2); }

  // Every knob from the environment, else the `.env` files on db/env.ts's search
  // path — the provider knobs too, so a checkout run resolves the endpoint and
  // the egress policy a server started from deploy/.env would (seventh review
  // pass; before it only the key was read from the files and the rest fell to
  // the defaults: deny, every ticket bare). A set variable is never overwritten.
  // In the container none of the files is on the mount, so this reads nothing.
  const envSources = loadEnv();
  /**
   * A refusal of the configuration: said, then exit 2 — and under --trigger,
   * the coordinator's mode, `heartbeat:board-sync` ended first with its kind,
   * so preflight gives the remedy and the coordinator's supervisor says it is
   * held for that cause (SMD-3214). A run of its own (a pass, a dry run, an
   * audit) writes no row; a database out of reach leaves the row alone.
   */
  const refuse = async (kind: StartRefusal, line: string): Promise<never> => {
    console.error(line);
    const at = databaseUrlIfAny(cli.value("url"));
    if (trigger && at !== null) {
      const own = openSql(at);
      try {
        // The period the coordinator handed in, where it reads as one: the row's every_s is the clock's.
        const handed = readNumber("--interval", (cli.value("interval") ?? "").trim(), BOARD_INTERVAL_RULE);
        await endOnRefusal({ sql: own, worker: "board-sync", intervalS: typeof handed === "number" ? handed : DEFAULT_INTERVAL_S, kind, onError: (e) => console.error(`  heartbeat ${stampKey("board-sync")} not ended on the refusal: ${e.message.split("\n")[0]}`) });
      } finally {
        await own.close().catch(() => {});
      }
    }
    process.exit(2);
  };
  const key = process.env.LINEAR_API_KEY?.trim();
  if (!key) return await refuse("linear-key", `LINEAR_API_KEY is not set, and no .env file supplied it. Create a personal API key at https://linear.app/settings/api and put it in a .env (gitignored; see evals/.env.example).\n  Read: ${describeEnv(envSources)}`);
  const url = databaseUrl(cli.value("url"));
  // Background calls held to their share, once for the process (SMD-3379 PR 2b-1): a local model server's by default (PR 2b-2b), OB1_BACKGROUND_SLOTS' own, or none under `off`. The
  // first signal leaves a wait for a slot to end, as the issue in hand finishes; the second kills (review pass 1).
  installBackgroundSlots({ url, raw: process.env.OB1_BACKGROUND_SLOTS, modelSlots: process.env.OB1_MODEL_SLOTS });
  const initiative = cli.value("initiative")?.trim() || process.env.OB1_LINEAR_INITIATIVE?.trim() || DEFAULT_INITIATIVE;
  const intervalRaw = cli.value("interval")?.trim() || process.env.OB1_BOARD_SYNC_INTERVAL?.trim();
  // Seconds as decimal digits, by the scanner's rule: Number() read "0x10" as 16 and "1e3" as 1000.
  // Under --trigger the coordinator's clock reads it by the same rule (BOARD_INTERVAL_RULE), so neither runs a period
  // the other refuses; a run of its own waits on no interval, so takes any from 10 up, as it did.
  const intervalRead = intervalRaw ? readNumber("--interval / OB1_BOARD_SYNC_INTERVAL", intervalRaw, trigger ? BOARD_INTERVAL_RULE : { min: 10 }) : DEFAULT_INTERVAL_S;
  if (typeof intervalRead !== "number") return await refuse("usage", `${intervalRead.error} (whole seconds).`);
  const interval = intervalRead;
  const dryRun = cli.has("dry-run");
  const quiet = cli.has("quiet");
  const only = cli.value("only")?.split(",").map((s) => s.trim()).filter(Boolean);

  // Every request counted, so each pass says what it spent of the Linear user's hour (SMD-4133): 2,500 requests an hour
  // per user, shared by every brain and tool under it — deploy/README.md, "What a pass costs", has the sum.
  const client = linearClient(key);
  let requests = 0;
  let firstPass = true;
  const gql: Gql = <T,>(query: string, variables?: Record<string, unknown>) => { requests++; return client<T>(query, variables); };
  const spent = () => `${requests} Linear request${requests === 1 ? "" : "s"}`;
  // One connection each: the reader and the store, serial by construction.
  const sql = openSql(url);
  const store = new SqlStore(url, { max: 1 });
  let stopping = false;
  let noFingerprintSaid = false;
  // Resolved once, as db/reembed.ts does; the embedder does not remember a
  // refusal across rows (each row's length is its own).
  const cfg = resolveEmbedConfig(process.env as EmbedEnv);
  // The refusal that does not depend on the row (db/reembed.ts asks the same
  // before claiming anything): every embedding would be refused, so every
  // ticket would land bare and read as synced — refused here unless the
  // operator says that is meant (seventh review pass). --audit embeds nothing.
  // Both endpoints (tenth review pass): a chat endpoint refused wholesale would
  // land every ticket with a vector and `egress_denied` for its tags, which
  // nothing revisits until the ticket next moves in Linear.
  // Judged without the findings step's own allow terms, which no ticket carries (SMD-2681).
  const ticketPolicy = withoutFindingTerms(cfg.egress);
  const wholesale = egressRefusal(cfg.embeddings, ticketPolicy)
    ?? (cfg.chat.base !== cfg.embeddings.base || cfg.chat.local !== cfg.embeddings.local ? egressRefusal(cfg.chat, ticketPolicy) : null);
  if (wholesale && !cli.has("allow-refused") && !cli.has("audit")) {
    await store.close();
    await sql.close();
    return await refuse("egress", `  Refusing to run: ${wholesale}. ${wholesaleAdvice(ticketPolicy)}\n  Read: ${describeEnv(envSources)}`);
  }
  const embedder = createEmbedder(() => cfg, { rememberRefusal: false });
  const session = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  // The structure hook needs 053. Asked once at boot: on a brain without it
  // the hook would fail for every ticket, and — since a failure clears the
  // watermark so the next pass retries — every ticket would be re-fetched and
  // re-patched every pass, forever (fifth review pass, independent read). The
  // Writer's contract says the hook is absent on such a brain; this is where.
  const has053 = ((await sql`SELECT to_regproc('record_thought_source') IS NOT NULL AS ok`)[0] as { ok: boolean }).ok;
  if (!has053 && !cli.has("audit")) console.error(`  migration 053 is not applied on this brain: tickets land without their canonical, links and mentions until it is (cd db && bun migrate.ts --url …)`);
  // A dated section's support record (SMD-3896 PR 3) is 173's: asked once, at start, as 053 is, so a brain migrated
  // while this runs is seen once board-sync is restarted (the coordinator recreated).
  const has173 = ((await sql`SELECT to_regprocedure('record_support(uuid, jsonb)') IS NOT NULL AS ok`)[0] as { ok: boolean }).ok;
  if (!has173 && !cli.has("audit")) console.error(`  migration 173 is not applied on this brain: dated sections land without their support records until it is (cd db && bun migrate.ts --url …) and board-sync is restarted (under the stack, the coordinator recreated): this is asked once, at its start`);
  // The findings step (SMD-2681, db/board-findings.ts): after each pass, a
  // consolidation finding between two tickets the board does not link is
  // posted as one comment on the newer ticket — on when LINEAR_COMMENT_API_KEY
  // is set, never under --audit or --only: a pass over a few named tickets has
  // not brought the rest of the board's links in (review pass 1). Its key is
  // not this tool's read key. A bad
  // cap is configuration, exit 2 as a bad interval is; a refusing egress
  // policy or a missing migration is said once here and the step stays off.
  let findings: FindingsStep | null = null;
  const wanted = findingsWanted(process.env, { readKey: key, audit: cli.has("audit"), only: !!only });
  if (wanted.run) {
    if (wanted.sameKey) console.error(`  LINEAR_COMMENT_API_KEY is the same key as LINEAR_API_KEY: posting with it can do whatever its owner can on the board — a key of its own that can only comment is the one to use`);
    const set = await findingsStep(sql, process.env, { dryRun });
    if ("error" in set) { await store.close(); await sql.close(); return await refuse("usage", set.error); }
    if ("off" in set) console.error(`  findings are not posted to the board: ${set.off}`);
    else { findings = set.step; console.log(`  ${set.banner}`); }
  }
  // One run name per pass, for thought_sources.ingest_run (SMD-1867); the
  // trigger's passes are told apart by it.
  let run = runName(SELF);
  const actor: Actor = { name: ACTOR_NAME, via: SELF, session };
  const writer: Writer = {
    store,
    cfg,
    embed: (content, subject) => embedder.embedCapture(content, subject),
    tags: (content, subject) => extractMetadata(content, subject, cfg),
    // The database's own rule (016), asked of the database — never a copy here.
    // A brain without the function (before 016) answers null, once said, and
    // the exact compare stands in, as the Writer's contract promises.
    fingerprintOf: async (text) => {
      try { const [r] = await sql`SELECT content_fingerprint_of(${text}) AS f`; return (r?.f as string | null) ?? null; }
      catch (e) {
        // Only "no such function" (SQLSTATE 42883 — the repo's idiom, as
        // db/ingest-records.ts reads 23505) is the brain-before-016 case the
        // contract's null is for; a dropped connection is an error and is one
        // (twelfth review pass: every error read as "not available").
        const sqlstate = (e as { errno?: string; code?: string }).errno ?? (e as { code?: string }).code;
        if (sqlstate !== "42883") throw e;
        if (!noFingerprintSaid) { noFingerprintSaid = true; console.error(`  content_fingerprint_of is not available (migration 016 not applied); same text is judged by exact compare this run`); }
        return null;
      }
    },
    // By the stored fingerprint, else by the rule computed over the rows 018
    // left unfingerprinted (a NULL fingerprint, so a small set) — such a holder
    // otherwise answered DUPLICATE_CONTENT only after the embed and the tags
    // were paid for, every pass (thirteenth review pass).
    holderOf: async (fp) => {
      const [r] = await sql`SELECT ${rowColumns(sql)} FROM thoughts WHERE content_fingerprint = ${fp}
        UNION ALL SELECT ${rowColumns(sql)} FROM thoughts WHERE content_fingerprint IS NULL AND content_fingerprint_of(content) = ${fp}
        LIMIT 1`;
      return (r as BrainRow | undefined) ?? null;
    },
    actor,
    dryRun,
    log: quiet ? () => {} : (line) => console.log(line),
    stopping: () => stopping,
    // The canonical, the links and the mentions beside the head row (053).
    // `take`: a ticket's head row moves when an older paste becomes the
    // chain's head, and the identity follows the head — without it the hook
    // would refuse IDENTITY_HELD by the old head on every pass (first review
    // pass).
    // One transaction: the takeover (the old head's links closed, its mentions
    // removed, its source row gone), the canonical, the links and the mentions
    // land together or not at all — three autocommit statements left a ticket
    // edge-less until it next moved when the second failed (third review pass,
    // independent read).
    ...(has053 ? {
      // The run's actor for the transaction (SMD-3895 PR 2): the verified import entry recordStructure writes names it.
      // An entry not written (a refusal, or a raise its savepoint kept from the structure) is said, as the importer's
      // summary counts it (review pass 2: the result was dropped).
      structure: async (id: string, s: Structure) => {
        const r = await sql.begin(async (tx) => { await tx`SELECT set_config('ob1.actor', ${JSON.stringify(actorPayload(actor))}, true)`; return recordStructure(tx, id, s, run, { take: true }); });
        if (r.upstream !== undefined && r.upstream !== "written" && r.upstream !== "unchanged") console.error(`  ${s.identity.system} ${s.identity.key}: its verified import entry ${r.upstream}`);
      },
      // A ticket's dated sections find their row by identity (SMD-2059).
      holderOfIdentity: async (system: string, key: string) => {
        const [r] = await sql`SELECT ${rowColumns(sql)} FROM thoughts WHERE id = source_thought(${system}, ${key})`;
        return (r as BrainRow | undefined) ?? null;
      },
    } : {}),
    // A dated section's support record (SMD-3896 PR 3), on a brain with 173.
    ...(has173 ? { support: sectionSupport(store, actor) } : {}),
  };

  // A closed ticket's claims (SMD-3600): asked once, as 053 is; off is said
  // once and the passes go on. Not under --audit, which writes nothing.
  let closed: ClosedClaimsStep | null = null;
  if (!cli.has("audit")) {
    const set = await closedClaimsStep(sql, writer.actor);
    if ("off" in set) console.error(`  claims on closed tickets are not released: ${set.off}; they stay until their holders release them`);
    else closed = set.step;
  }
  // The tickets' priorities (SMD-3666): asked once, as the claims step is; off is said once and the passes go on.
  let priorities: PriorityStep | null = null;
  if (!cli.has("audit")) {
    const set = await priorityStep(sql, writer.actor);
    if ("off" in set) console.error(`  ticket priorities are not stated: ${set.off}; they stay as facets alone`);
    else priorities = set.step;
  }

  let resolved: Board | undefined;
  const once = async (): Promise<number> => {
    const t0 = Date.now();
    // From zero each pass; the first counts the board read at start too, answered or refused (review pass 1: a
    // refused one was dropped by the first pass's reset).
    if (!firstPass) requests = 0;
    firstPass = false;
    run = runName(SELF);
    // planBoard asks for the header scan when it needs it; --audit always does (the census should see a hand paste too).
    const readRows: ReadRows = (scanHeaders, claimed) => readTicketRows(sql, { scanHeaders, claimed });
    const readForgotten = () => readForgottenIdentities(sql, LINEAR_SYSTEM);
    // The board the preflight resolved serves the first pass; later passes ask again, so a project added to the initiative is seen.
    const board = resolved; resolved = undefined;
    if (cli.has("audit")) {
      const { initiative: name, projects, census, plan } = await planBoard({ gql, readRows, readForgotten, initiative, full: false, scan: true, board });
      console.log(`  board: ${name} — ${projects.length} project(s), ${census.length} issue(s)`);
      console.log(`  missing ${plan.missing.length}${plan.missing.length ? ` (${plan.missing.join(", ")})` : ""}`);
      console.log(`  stale   ${plan.stale.length}${plan.stale.length ? ` (${plan.stale.slice(0, 20).join(", ")}${plan.stale.length > 20 ? ", …" : ""})` : ""}`);
      console.log(`  extra   ${plan.extra.length}${plan.extra.length ? ` (${plan.extra.join(", ")})` : ""}`);
      // A forgotten ticket is no drift: the brain refuses its text on purpose (SMD-1723).
      if (plan.forgotten.length) console.log(`  forgotten ${plan.forgotten.length} (${plan.forgotten.join(", ")}; left out, the brain forgot them)`);
      // Extra counts too: a row for a ticket Linear no longer lists is not lockstep (fifth review pass; the docs said so all along).
      const drift = plan.missing.length + plan.stale.length + plan.extra.length;
      console.log(`  in lockstep: ${drift === 0 ? "yes" : "NO"}  (${Date.now() - t0} ms, ${spent()})`);
      return drift ? 1 : 0;
    }
    const report = await runPass({ gql, readRows, readForgotten, writer, initiative, full: cli.has("full"), only, board });
    console.log(formatReport(report, dryRun));
    // After the pass, so the statuses it just wrote are the ones read; a
    // failed call fails the pass, so the heartbeat says so.
    const unreleased = await releaseClosedClaims(closed, { run, dryRun, stopping, log: (l) => console.log(l), warn: (l) => console.error(l) });
    // After the pass too, so the facets it just wrote are the ones stated; a refusal or a failure fails the pass.
    const unstated = await statePriorities(priorities, { dryRun, stopping, log: (l) => console.log(l), warn: (l) => console.error(l) });
    console.log(`  ${dryRun ? "dry run — nothing written" : "done"} (${Date.now() - t0} ms, ${spent()})`);
    // After the pass, so the links it just brought in are the ones read; a
    // failed post fails the pass, so the heartbeat says so.
    let told = 0;
    if (findings && !stopping) {
      try { told = await findings.run({ dryRun, stopped: () => stopping, board: boardOf(report.listed, report.errors.map((e) => e.identifier)) }); }
      catch (e) { told = 1; console.error(`  findings step failed: ${(e as Error).message.split("\n")[0]}`); }
    }
    return passCode(report.errors.length + unreleased + unstated, told);
  };

  // The initiative is configuration, resolved once before any pass: a name
  // that matches no initiative (or two) is exit 2 here, as a missing key is —
  // not a "pass failed" line every interval for as long as the trigger runs
  // (sixth review pass). Under --trigger the later passes ask Linear each
  // time, inside their heartbeat, so a board that gains a project is seen.
  let limitedAtStart: LinearRateLimited | undefined;
  try { resolved = await initiativeProjects(gql, initiative); }
  catch (e) {
    // Configuration exits 2; a transport error is a pass that failed — under
    // --trigger the first pass asks again, a one-shot run exits 1 (twelfth pass).
    // Linear's rate limit under --trigger holds the first pass as a pass's own would (SMD-4133).
    if (e instanceof BoardConfigError) { await store.close(); await sql.close(); return await refuse("board", `  ${(e as Error).message}`); }
    if (trigger && isRateLimited(e)) limitedAtStart = e;
    else console.error(`  ${(e as Error).message}`);
    if (!trigger) { await store.close(); await sql.close(); process.exit(1); }
  }

  // The signal handlers serve the one-shot pass too: a Ctrl-C mid-chain would
  // otherwise land between the clears and the sets with no undo (tenth review
  // pass). The pass ends after the issue in hand; a second signal is the
  // runtime's default and kills.
  const stop = () => { if (stopping) process.exit(130); stopping = true; gate.stop(); console.error(`  stopping after the issue in hand (a second signal kills)`); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  // The trigger's heartbeat (db/pass-stamp.ts, SMD-2261): stamped after every
  // pass, re-stamped while one runs, and "stopped" when the process ends. A run
  // of its own — a pass, a dry run, an audit, none under --trigger — stamps
  // nothing, so no row is left to go stale.
  const stamper = trigger
    ? passStamper({
        sql, worker: "board-sync", intervalS: interval,
        onError: (e) => console.error(`  heartbeat ${stampKey("board-sync")} not written: ${e.message.split("\n")[0]} — the role needs INSERT and UPDATE on ob1_config (the worker grant group); the passes go on`),
      })
    : null;
  let code = 0;
  try {
    if (!trigger) { code = await once(); return; }
    console.log(`  ${SELF}: a pass now and at each ${TRIGGER_SIGNAL}, which the coordinator sends every ${interval} s (run by hand nothing does, but a terminal's resize: one pass is a run without --trigger) against ${initiative}; SIGTERM/SIGINT ends it after the issue in hand`);
    code = await triggerPasses({ once, next: gate.next, stopped: () => stopping, stamper, intervalS: interval, limitedAtStart });
  } finally {
    await store.close();
    await sql.close();
    process.exitCode = code;
  }
}

/**
 * The wait between --trigger's passes (SMD-3476): `trigger` (the signal's
 * handler) ends a wait in progress and is let go otherwise — during the start
 * or a pass — and `stop` ends it, or the next, at once. While it waits it holds
 * a timer, so the process stays alive between passes by a handle of its own,
 * not by its caller's pending top-level await. Pure: the signal is main()'s.
 */
export function triggerGate(): { trigger: () => void; stop: () => void; next: () => Promise<void> } {
  let wake: (() => void) | null = null;
  let waiting: Promise<void> | null = null;
  let stopped = false;
  return {
    trigger: () => wake?.(),
    stop: () => { stopped = true; wake?.(); },
    // One wait at a time: a second call while one is pending is that wait, never a second timer.
    next: () => stopped ? Promise.resolve() : (waiting ??= new Promise<void>((resolve) => {
      const hold = setInterval(() => {}, 1 << 30);
      wake = () => { wake = null; waiting = null; clearInterval(hold); resolve(); };
    })),
  };
}

/**
 * --trigger: a pass, then the next trigger — the coordinator's clock, a
 * SIGWINCH every OB1_BOARD_SYNC_INTERVAL seconds (SMD-3476; --loop's own clock
 * before) — until a signal to stop. One process for every pass, so its start,
 * its handlers and its once-a-run notes come once. The last pass's result is
 * the exit code — a service whose every pass reported errors must not stop
 * clean (eleventh review pass). The heartbeat (SMD-2261) is stamped after
 * every pass, re-stamped while one runs, and "stopped" when it ends. Its own
 * function so the stamping is tested without Linear.
 */
export async function triggerPasses(opts: {
  once: () => Promise<number>;
  /** Settles at the next trigger, or at once on a stop. */
  next: () => Promise<void>;
  stopped: () => boolean;
  stamper: PassStamper | null;
  /** The trigger's period, the backoff's unit when Linear says no reset time. */
  intervalS: number;
  /** Linear's rate limit met before the first pass (main's board read at start): held as a pass's would be. */
  limitedAtStart?: LinearRateLimited;
  /** The clock, epoch ms: a test's own. */
  now?: () => number;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}): Promise<number> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((l: string) => console.log(l));
  const warn = opts.warn ?? ((l: string) => console.error(l));
  let code = 0;
  // Linear's rate limit (SMD-4133): no pass, and so no request, until `hold.until`; `streak` the passes in a row it refused.
  let hold: RateHold | null = null;
  let streak = 0;
  // `from`: the trigger that started the refused pass. A backoff counts its periods from there, on the coordinator's
  // grid of triggers; counted from the refusal, a pass's own seconds put the trigger at two periods just inside the
  // hold, and every backoff ran a period long (review pass 1).
  const limited = (e: LinearRateLimited, from: number): RateHold => {
    const h = rateHold(e, { now: from, intervalS: opts.intervalS, streak });
    streak++;
    opts.stamper?.limited?.({ until: new Date(h.until).toISOString(), by: h.by });
    warn(`  pass held: ${e.message.split("\n")[0]}`);
    warn(`  ${holdWords(h)}; the coordinator's triggers before then run no pass`);
    return h;
  };
  if (opts.limitedAtStart) {
    code = 1;
    hold = limited(opts.limitedAtStart, now());
    await opts.stamper?.stamp("failed");
    if (!opts.stopped()) await opts.next();
  }
  while (!opts.stopped()) {
    const h = hold;
    if (h !== null && now() < h.until) {
      // Held: the row re-stamped as it stands (alive, its last pass failed, rate-limited until), so it does not go stale.
      log(`▸ ${new Date(now()).toISOString()} — no pass: ${holdWords(h)}`);
      await opts.stamper?.alive();
      if (!opts.stopped()) await opts.next();
      continue;
    }
    const started = now();
    log(`▸ ${new Date(started).toISOString()}`);
    try {
      code = await (opts.stamper ? opts.stamper.during(opts.once()) : opts.once());
      hold = null;
      streak = 0;
      opts.stamper?.limited?.(null);
    } catch (e) {
      code = 1;
      if (isRateLimited(e)) hold = limited(e, started);
      else {
        // Any other failure ends a hold: the window had room for whatever request failed.
        hold = null;
        streak = 0;
        opts.stamper?.limited?.(null);
        warn(`  pass failed: ${(e as Error).message}`);
      }
    }
    await opts.stamper?.stamp(code === 0 ? "ok" : "failed");
    if (!opts.stopped()) await opts.next();
  }
  await opts.stamper?.end("stopped");
  return code;
}

/** The longest Linear's rate limit holds the passes: its window is an hour, so a reset later than that is not believed, and a backoff stops doubling there. */
export const RATE_HOLD_MAX_S = 3600;

/** A hold on the passes: until when (epoch ms), and whether Linear's own reset time said so (`linear`) or the backoff (`backoff`). */
export type RateHold = { until: number; by: "linear" | "backoff" };

/**
 * How long Linear's rate limit holds the passes (SMD-4133): until the reset
 * Linear said, when it said one still ahead; else a backoff of two trigger
 * periods, doubling with each pass in a row it refused (`streak`, 0 for the
 * first) — so at least one trigger runs no pass. Either way at most
 * RATE_HOLD_MAX_S. Pure.
 */
export function rateHold(e: LinearRateLimited, o: { now: number; intervalS: number; streak: number }): RateHold {
  const cap = o.now + RATE_HOLD_MAX_S * 1000;
  if (e.resetAt !== null && e.resetAt > o.now) return { until: Math.min(e.resetAt, cap), by: "linear" };
  return { until: Math.min(cap, o.now + o.intervalS * 1000 * 2 ** Math.min(o.streak + 1, 30)), by: "backoff" };
}

const holdWords = (h: RateHold) =>
  `rate-limited by Linear until ${new Date(h.until).toISOString()} (${h.by === "linear" ? "the reset time Linear sent" : "no reset time sent: backing off"}), no request before then`;

if (import.meta.main) await main();
