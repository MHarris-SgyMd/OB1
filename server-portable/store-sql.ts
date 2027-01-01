/**
 * store-sql.ts — direct SQL, the brain's one store (SMD-3152 retired the
 * PostgREST store it replaced).
 *
 * Uses Bun's built-in Postgres client, so it adds no driver dependency.
 *
 * ── Behaviour must not change ────────────────────────────────────────────────
 * Every query here reproduced what the PostgREST store asked for, including two
 * details that are easy to lose in translation and silent when lost:
 *
 *   1. `match_thoughts` compares `> match_threshold` STRICTLY. A row whose
 *      similarity exactly equals the threshold is excluded. Calling the stored
 *      function rather than reimplementing the ranking keeps that guaranteed.
 *
 *   2. jsonb parameters must arrive as objects. Bun.sql binds a JS *string* to a
 *      jsonb parameter as jsonb_typeof='string', and `p_payload->'metadata'` then
 *      returns NULL, so metadata is silently stored as {}. Migration 005 rejects
 *      that outright; this file never constructs the payload as a string.
 */

import { SQL } from "bun";
import type { JobSink, JobRow, PublicJob, JobStatus, JobProgress } from "./jobs.ts";
import { readDatabaseFacts, readHeartbeats, type DatabaseFacts, type ReadOptions, type ReadProgress } from "./brain-info.ts";
import { RESOLVE_LOCK_TIMEOUT_MS } from "./agents.ts";
import { PLUGIN_NAME_RE, pluginIdents, pluginLoginUrl } from "../db/plugin-logins.mjs";
import { quoteIdent } from "../db/plan-config.mjs";
import { HUNG_MARK, SUBJECT_POOL_PREFIX } from "../db/pass-keys.mjs";
import type { Lineage } from "./lineage.ts";
import type { EmbeddedChunk } from "./embed.ts";
import type { FindingKind, FindingStatus } from "./priority-kinds.ts";
import { reviewersOf, reviewProposal, type ReviewResult } from "./proposal-review.ts";
import { listParts, type PartPage, type PartsQuery, type PartStatus } from "./part-listing.ts";
import { reviewPart, type PartReviewResult } from "./part-review.ts";
import { partsAnswerChanged, partsFailure, partsOn, partsUnreadNow, type PartsRead, type PartsUnread } from "./parts-on.ts";
import { ItemRefused, itemProblemOf, normaliseItemAnswer, normaliseItemRecord, normaliseOpenItem, type ItemAnswer, type ItemListRow, type ItemRecord, type ItemStatus } from "./open-items.ts";
import { normaliseDeliverableAnswer, normaliseDeliverableRecord, type DeliverableAnswer, type DeliverableRecord, type VerifyStatus } from "./deliverables.ts";
import { normaliseProvenanceRead, normaliseRecordTextAnswer, normaliseWithdrawTextAnswer, ProvenanceInputRefused, provenanceProblemOf, type ProvenanceRead, type RecordTextAnswer, type WithdrawTextAnswer } from "./text-provenance.ts";
import { APPROVAL_SERVER_RAISE, ApprovalInputRefused, approvalProblemOf, normaliseApprovalsRead, normaliseApproveAnswer, normaliseWithdrawAnswer, type ApprovalsRead, type ApproveAnswer, type TextSource, type WithdrawAnswer } from "./approvals.ts";
import { normaliseValidity, type ValidityAnswer } from "./validity.ts";
import { normaliseImpact, type ImpactRead } from "./impact.ts";
import { noThoughtProvenance, normaliseThoughtProvenance } from "./thought-provenance.ts";
import { normaliseSupportDependent, normaliseSupportOf, normaliseSupportWrite, type SupportDependent, type SupportRead, type SupportRecordInput, type SupportWrite } from "./support.ts";
import { normaliseUpstreamsRead, normaliseUpstreamsWrite, normaliseWithdrawUpstream, type UpstreamInput, type UpstreamsRead, type UpstreamsWrite, type WithdrawUpstreamAnswer } from "./upstreams.ts";
import { visibleIn } from "./one-line.ts";
import { MENTION_ROLES, MENTION_TYPES } from "./mentions.ts";
import { faultCode, missingFunction, readFailedLine, sqlState } from "./sqlstate.ts";
import { ClaimRefused, claimProblemOf, normaliseWaitingAnswer, normaliseAgenda, normaliseReviewList, type ReviewListResult, normaliseEffectivePriority, normalisePriorityAnswer, normalisePriorityAssertion, PRIORITY_KINDS, type AgendaOrder, type AgendaResult, type EffectivePriority, type PriorityWeights, PriorityRefused, priorityProblemOf, type PriorityAnswer, type PriorityItem, type PriorityRecord, ListCursorRefused, normaliseClaimAnswer, normaliseWorkClaim, timeCastFailed, type ProposalPage, type SupersessionProposal, type ProposalPosition, actorPayload, captureEnvelope, isoTimestamp, msUp, isoTimestampOrNull, normaliseActionRows, normaliseAgentResolution, normaliseChange, normaliseDerivative, normaliseHybridRow, normaliseKeywordRow, normaliseListItem, normaliseMatchRow, normaliseMutation, normaliseForget, normaliseProposal, normaliseProvenanceNode, withWriters, WRITERS_MISSING, normaliseRecaptureLabel, normaliseResetStamp, normaliseSetWeights, normaliseSetCap, normaliseSetSubjectRepo, normaliseRecordMentions, type RecordMentionsResult, type StatedMention, normaliseReleaseHolder, normaliseOrderListenEnd, normaliseThoughtMeta, normaliseThoughtRecord, normaliseVectorlessRow, provenanceEnvelope, writeEventOf, RECENCY_DEFAULTS, UUID_RE, idList, labelReadFailed, labelReadOk, normaliseTicketStatusInputs, ticketList, TEXT_PAGE, normaliseThreadLink, normaliseThreadMember, normaliseThreadPlace, normaliseClaimedNeighbour, pickClaimedNeighbours, NEIGHBOUR_HUB_LINKS, NEIGHBOUR_TWO_HOP, TICKET_KEY_RE, type ClaimedNeighbour, type ClaimedNeighbours, THREAD_HEAD_CHARS, THREAD_LINKS_SHOWN, type ThreadLink, type ThreadPage, type ThreadPlace, type ThreadWindow, normaliseRelationEdge, type RelationEdge, type RelationsOf, type RelationsWindow, normaliseThoughtEntity, normaliseEntityRecord, normaliseEntityThought, normaliseEntityNeighbour, normaliseEntityListRow, SYMMETRIC_ENTITY_RELATIONS, type EntityListWindow, type EntityListPage, type EntityListPosition, type EntityCounts, type EntityPath, type EntityPathLink, type ThoughtEntityPosition, type ThoughtEntitiesPage, type EntityRecord, type EntityWindow, type EntityPage, type EntityNeighbour, type ClaimLease, type ClaimLeaseWork, type ClaimPage, type ClaimPlace, type PlaceFields, type ClaimPosition, type ClosedTicket, normalisePriorityFinding, normaliseReviewFinding, normalisePendingMarks, type PendingMarks, type FindingPosition, type PriorityFinding, type ReviewFindingResult } from "./store.ts";
import type {
  Actor,
  AgentResolution,
  RunFetch,
  RunCaller,
  RunClose,
  RunClosed,
  RunEndRecorded,
  RunEndState,
  RunHandleMade,
  RunOpen,
  RunOpened,
  RunScope,
  RunStanding,
  VersionAsk,
  VersionsRead,
  ThoughtWindow,
  ClaimAnswer,
  WaitingAnswer,
  WaitingUnread,
  WorkClaim,
  AuditChange,
  CaptureResult,
  ChangeFilters,
  Derivative,
  ListFilters,
  ListPosition,
  ThoughtListPage,
  DeleteResult,
  ForgetResult,
  RemoveThoughtOptions,
  ResetStampResult,
  SetWeightsResult,
  SetCapResult,
  SetSubjectRepoResult,
  ReleaseHolderResult,
  OrderListenEndResult,
  LatestListenOrder,
  ProvenanceNode,
  QueryActionLog,
  QueryAgendaLog,
  QueryPlanContextLog,
  QuerySearchLog,
  ThoughtHybridMatch,
  ThoughtKeywordMatch,
  LoggedSearchPage,
  WorkerStatusRow,
  HeartbeatRead,
  RetryFailedResult,
  ReleaseLeasesOpts,
  ReleaseLeasesResult,
  DryRunClaimResult,
  ThoughtIdPage,
  VectorlessRow,
  ThoughtMatch,
  RecencyOpts,
  ThoughtMeta,
  ThoughtStats,
  ThoughtRecord,
  ThoughtStore,
  TicketStatusInputs,
  PluginSql,
  UpdateProvenance,
  UpdateResult,
  WriteEvent,
} from "./store.ts";

/**
 * One of 115's writers, run and read (SMD-3598): its jsonb answer as a ClaimAnswer, a malformed argument (22023) or
 * an ingested key (42501, by its words) as ClaimRefused, any other raise rethrown as the store's fault. The SQLSTATE
 * is Bun's PostgresError's errno.
 */
async function claimCall(what: string, run: () => Promise<Record<string, unknown>[]>): Promise<ClaimAnswer>;
async function claimCall<T>(what: string, run: () => Promise<Record<string, unknown>[]>, read: (r: unknown, what: string) => T): Promise<T>;
async function claimCall<T>(what: string, run: () => Promise<Record<string, unknown>[]>, read?: (r: unknown, what: string) => T): Promise<T | ClaimAnswer> {
  let rows: Record<string, unknown>[];
  try {
    rows = await run();
  } catch (e) {
    const state = sqlState(e);
    const message = String((e as Error)?.message ?? "");
    if (state === "22023") throw new ClaimRefused("argument", claimProblemOf(message), message);
    if (state === "42501" && /is an ingested key/.test(message)) throw new ClaimRefused("ingested", "ingested", message);
    throw e;
  }
  return (read ?? normaliseClaimAnswer)(rows[0]?.r, what);
}

const approvalRefused = (message: string) => new ApprovalInputRefused(approvalProblemOf(message), message);
/** 176's malformed argument (SMD-5001 PR 2), as approvalRefused is 174's. */
const provenanceRefused = (message: string) => new ProvenanceInputRefused(provenanceProblemOf(message), message);
/**
 * One of 174's calls (SMD-5000 PR 1b), or 176's (SMD-5001 PR 2), run and read: its jsonb answer by `read`, a malformed
 * argument (22023) as `refused` makes it, ApprovalInputRefused or ProvenanceInputRefused naming it — required, so a
 * call names the refusal its core catches (review pass 5: a default of 174's would turn a 176 call's bad argument into
 * a fault). The raises about the server's own envelope (174's ob1_approval_actor's words, which 176 reads the key
 * through) stay the store's fault, as any other.
 */
async function ticketCall<T>(what: string, run: () => Promise<Record<string, unknown>[]>, read: (r: unknown, what: string) => T, refused: (message: string) => Error): Promise<T> {
  let rows: Record<string, unknown>[];
  try {
    rows = await run();
  } catch (e) {
    const message = String((e as Error)?.message ?? "");
    if (sqlState(e) === "22023" && !APPROVAL_SERVER_RAISE.test(message)) throw refused(message);
    throw e;
  }
  return read(rows[0]?.r, what);
}

/** How long a store remembers that 158's state of a claim was readable, and that 164's read of a thought's parts was, before it asks the catalog again. */
const WAITING_READABLE_MS = 60_000;

const textOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** A thought id's shape as SQL reads it: support_of's and thought_impact's ids filtered by it before the cast (SMD-3895 PR 3). */
const UUID_SHAPE_SQL = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/**
 * The fields 167's fill names as not recorded, and why (SMD-5193 review pass 3), or null where it names none. Only
 * the three fields and the two reasons are read: anything else in the answer is dropped, never shown.
 */
function placeFieldsOf(u: unknown): PlaceFields | null {
  if (u === null || typeof u !== "object") return null;
  const o: PlaceFields = {};
  for (const k of ["worktree", "branch", "session"] as const) {
    const v = (u as Record<string, unknown>)[k];
    if (v === "past_bound" || v === "empty") o[k] = v;
  }
  return Object.keys(o).length ? o : null;
}

/**
 * A claim's place as 167's fill takes it (SMD-5193): the fields given, or null where none is. A blank field is no field
 * given (review pass 1: `git branch --show-current` prints "" on a detached HEAD, and the fill cleaned it to NULL while
 * the answer said nothing went unrecorded).
 */
function placePayload(place: ClaimPlace | undefined): Record<string, string> | null {
  if (!place) return null;
  const o: Record<string, string> = {};
  for (const k of ["worktree", "branch", "session"] as const) {
    const v = place[k];
    if (typeof v === "string" && v.trim() !== "") o[k] = jsonbSafe(v);
  }
  return Object.keys(o).length ? o : null;
}

/**
 * A value jsonb takes (review pass 4): Postgres refuses a NUL and a lone surrogate in jsonb (22P05), which failed the
 * whole place, all three fields, the same way at every retry. A NUL becomes a space, as 115's cleaning makes every
 * control character, and a lone surrogate U+FFFD.
 */
function jsonbSafe(v: string): string {
  return v.replace(/\u0000/g, " ").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/**
 * Why a statement that reads 158's ob1_work_claim_waiting failed, when the reason is one the read gives way to
 * (SMD-4596): the function is not there (42883, a brain before 158), or the server's role lacks SELECT on
 * work_claim_waits (42501, a role holding the claims group's older grants alone: 158's header, WHO READS). Null for
 * any other failure, which stays the store's fault. The claims are then read without their state, never refused.
 * The net beneath the catalog's answer (SqlStore.waitingUnreadNow), for a state that changed since it was asked.
 */
export function waitingUnreadWhy(e: unknown): WaitingUnread | null {
  const state = sqlState(e);
  const message = String((e as Error)?.message ?? "");
  if (missingFunction(e, "ob1_work_claim_waiting")) return "before_158";
  if (state === "42501" && /\bwork_claim_waits\b/.test(message)) return "ungranted";
  return null;
}

/**
 * 116's and 117's raises about the server's own envelope (no maker, a malformed one, a plugin name it stamped) or a
 * raw write's state: the store's faults, not the caller's argument. Each anchored to how the function starts its
 * message — `<the call>: …` or `<the call> needs a maker` — never matched inside it, where the function quotes the
 * caller's own input (SMD-3665 PR 2 review pass 3: an id reading "needs a maker" answered 500).
 */
const SERVER_RAISE = /^[a-z_]+(?:\(\))?(?: needs a maker:|: p_actor must be a JSON object|: a maker's key name is at most|: the envelope's plugin .* is not a plugin's name$|: proposal \S+ was pending on an item)/;

/**
 * A 22023 from 116 as PriorityRefused, by its words; a time the schema took that Postgres cannot cast (22007, 22008,
 * 22009: a year 0000, an offset out of range) as one too, problem `time` (review pass 2: a 500); any other raise as it
 * was, the store's fault.
 */
function priorityRefusedOr(e: unknown, times = "due_at or not_before"): unknown {
  const message = String((e as Error)?.message ?? "");
  // The server's own envelope refused is its fault, as for the item calls (review pass 3).
  if (SERVER_RAISE.test(message)) return e;
  // `times`: the time arguments the call takes, so the words name no argument it has not (review_priority_finding: due_at).
  if (timeCastFailed(e)) return new PriorityRefused("time", `${times} is no time Postgres can read: ${message}`);
  return sqlState(e) === "22023" ? new PriorityRefused(priorityProblemOf(message), message) : e;
}

/** One of 116's writers, run and read (SMD-3664): its jsonb answer as a PriorityAnswer, a malformed argument as PriorityRefused. */
async function priorityCall(what: string, run: () => Promise<Record<string, unknown>[]>): Promise<PriorityAnswer> {
  let rows: Record<string, unknown>[];
  try {
    rows = await run();
  } catch (e) {
    throw priorityRefusedOr(e);
  }
  return normalisePriorityAnswer(rows[0]?.r, what);
}

/**
 * The maker's envelope for 116's and 117's calls: the actor's own, its scope stated, and the plugin a call came
 * through (SMD-3665 PR 2: a plugin's ctx.call names it, and 117 reads it there alone — a plugin row's item is the
 * plugin's — never from an argument). Only here: the actor's `scope` is otherwise a capture key's alone, which 082
 * reads off an audit row, and a write key's envelope on a thought write states none. A read key's states none either
 * (review_priority_finding's caller of the core's own, SMD-3671 PR 2), which the writers refuse.
 */
const itemEnvelope = (actor: Actor | undefined, scope: "write" | "capture" | undefined, plugin: string | undefined) =>
  (actor ? { ...actorPayload(actor), ...(scope !== undefined ? { scope } : {}), ...(plugin !== undefined ? { plugin } : {}) } : null);

/** What a support write takes: the thought, the record, the key's actor and its scope, and the text the call's own write wrote. */
export type SupportWriteOpts = { thought: string; record: SupportRecordInput; actor?: Actor; scope: "write" | "capture" | undefined; textWritten?: string };

/**
 * 173's writer after the thought's write, in a short transaction of its own (SMD-3896 PR 2; the maintainer,
 * 2026-12-18): a capture stays one statement, and the record's locks (the supersession advisory lock, then the rows)
 * are never taken inside a thought's write, whose order is the other way. record_support stamps the writer from
 * ob1.actor alone, so the key's envelope, its scope stated, is set for the transaction first; without it the record's
 * writer would be {}. A record that names no fingerprint, where the call's own write gave a text (`textWritten`), names
 * that text's (content_fingerprint_of, the hash record_support compares), so an edit between the two writes is refused
 * THOUGHT_MOVED rather than stamped (review pass 1). Hashed here, beside the call: the text is the write's, not read.
 * The store's recordSupport, and the importer's after its record's own transaction has committed (SMD-3896 PR 3,
 * db/ingest-records.ts): never called on a transaction that holds a thought's row.
 */
export async function recordSupportOn(sql: SQL, opts: SupportWriteOpts): Promise<SupportWrite> {
  const envelope = itemEnvelope(opts.actor, opts.scope, undefined);
  const text = opts.record.fingerprint === undefined && opts.textWritten !== undefined ? opts.textWritten : null;
  const rows = await sql.begin(async (tx) => {
    if (envelope) await tx`SELECT set_config('ob1.actor', ${JSON.stringify(envelope)}::text, true)`;
    return await tx`
      SELECT record_support(${opts.thought}::uuid, CASE WHEN ${text}::text IS NULL THEN ${opts.record}::jsonb
                                                        ELSE ${opts.record}::jsonb || jsonb_build_object('fingerprint', content_fingerprint_of(${text}::text)) END) AS r`;
  });
  return normaliseSupportWrite(rows[0]?.r, "record_support");
}

/** What an upstream write takes: the thought, the entries, the key's actor and its scope. */
export type UpstreamsWriteOpts = { thought: string; entries: UpstreamInput[]; actor?: Actor; scope: "write" | "capture" | undefined };

/**
 * 190's writer after the thought's write, in a short transaction of its own (SMD-3895 PR 2; the maintainer,
 * 2026-12-29), as recordSupportOn is: record_thought_upstreams stamps the writer from ob1.actor alone, and replaces that
 * writer's set, so the key's envelope, its scope stated, is set for the transaction first; without it the entries name
 * no writer and read unknown. The store's recordUpstreams; the importers call 190's record_import_upstream instead, on
 * their own transaction, the actor theirs (ingest-structure.ts).
 */
export async function recordUpstreamsOn(sql: SQL, opts: UpstreamsWriteOpts): Promise<UpstreamsWrite> {
  const envelope = itemEnvelope(opts.actor, opts.scope, undefined);
  const rows = await sql.begin(async (tx) => {
    if (envelope) await tx`SELECT set_config('ob1.actor', ${JSON.stringify(envelope)}::text, true)`;
    return await tx`SELECT record_thought_upstreams(${opts.thought}::uuid, (${JSON.stringify(opts.entries)}::text)::jsonb) AS r`;
  });
  return normaliseUpstreamsWrite(rows[0]?.r, "record_thought_upstreams");
}

/** A raise 117 means as a refused argument: its 22023, or a uuid Postgres could not cast (22P02); any other, the store's fault. */
function itemRefusedOr(e: unknown): unknown {
  const errno = sqlState(e);
  const message = String((e as Error)?.message ?? "");
  // 117's raises about the server's own envelope or a raw write's state are the store's faults, not the caller's
  // argument (review pass 2: a malformed envelope or a pending proposal on a settled item answered 400).
  if (SERVER_RAISE.test(message)) return e;
  return errno === "22023" || errno === "22P02" ? new ItemRefused(errno === "22P02" ? "id" : itemProblemOf(message), message) : e;
}

/** One of 117's writers, run and read: its jsonb answer as an ItemAnswer, a malformed argument as ItemRefused. */
async function itemCall(what: string, run: () => Promise<Record<string, unknown>[]>): Promise<ItemAnswer> {
  let rows: Record<string, unknown>[];
  try {
    rows = await run();
  } catch (e) {
    throw itemRefusedOr(e);
  }
  return normaliseItemAnswer(rows[0]?.r, what);
}

/** pgvector accepts a bracketed list; a JS number[] does not bind as a vector. */
function toVector(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}

/**
 * A Postgres array literal for a `::uuid[]` bind. Bun binds a JS array to a
 * text parameter comma-joined — no braces — so the literal is built by hand,
 * as toVector builds a vector. Ids are validated before they reach here (the
 * search results' own ids; normaliseActionRows for the query log); a null
 * element is the NULL element (the log's nullable agent column). By hand
 * rather than sql.array because the driver renders a null element as the text
 * `null`, which uuid[] refuses (probed, seventh review pass). Empty stays `{}`.
 */
function toUuidArray(ids: (string | null)[]): string {
  return `{${ids.map((x) => x ?? "NULL").join(",")}}`;
}

/**
 * A Postgres array literal for a `::real[]` bind, aligned to a uuid array. A
 * null or non-finite score is the keyword NULL (a returned id whose score the
 * retrieval path did not carry); a finite number is itself.
 */
function toRealArray(xs: (number | null)[]): string {
  return `{${xs.map((x) => (x === null || !Number.isFinite(x as number) ? "NULL" : String(x))).join(",")}}`;
}

/** The pool size when OB1_PG_POOL is unset. */
export const DEFAULT_PG_POOL = 10;

/**
 * OB1_PG_POOL as a pool size: a positive integer, else the default. `""` is
 * unset — deploy/compose.yaml forwards every optional knob as `${VAR:-}`, so a
 * composed server sees "" wherever deploy/.env set nothing, and Number("") is
 * 0, which Bun's SQL refuses at construction (`options.max` must be at least
 * 1) — the server would have failed preflight at the data layer over a
 * default that should have been 10 (SMD-1843; the same rule as embed.ts's
 * numberOr and db/config.mjs's ENV proxy).
 */
export function poolSizeFrom(raw: string | undefined, fallback = DEFAULT_PG_POOL): number {
  const n = raw && raw.trim() ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Connections in each plugin's own pool (SMD-2310): its handlers' transactions queue past two. */
const PLUGIN_POOL_SIZE = 2;

/**
 * Connections in the pool a run's close, its next handle and a reported end use (SMD-5501 PR 2). Each keeps one for
 * as long as it waits for its run's rows, so two waiting on held runs keep every other one queued for up to their
 * waits; the wait of one that queued counts its time there (withRunLocked). The sweep is not among them: it works
 * through the leader locks' connection (sweepClient), so no close a request makes holds it back (review pass 1).
 */
const RUN_END_POOL_SIZE = 2;

/**
 * The least a lock on one of a run's rows is given, in milliseconds, when the wait's budget is nearly spent, or the
 * whole wait where that is less: room for a lock nothing holds to be granted on a loaded server, and for the
 * setting's own statement beside it. So the two locks may carry a call up to twice this past its wait, or past its
 * time in the queue where that was longer.
 */
const RUN_LOCK_FLOOR_MS = 100;

/**
 * Whether an error is migration 180's refusal of a write the clock carried past its run's deadline: the run's guard
 * (an open run past its deadline can only be closed) or its input's (written only for an open run within its
 * deadline). Each reads the clock itself, after the statement that read the run inside its deadline, so a write
 * begun within a round trip of the deadline can meet it. Asked only where the run is known open, its row locked or
 * a close of it shut out, so the refusal is the deadline's.
 */
const pastDeadlineRefusal = (e: unknown): boolean =>
  sqlState(e) === "23001" && /past its deadline can only be closed|only for an open run within its deadline/.test(e instanceof Error ? e.message : "");

/**
 * A run as a close finds it (withRunLocked), read after both of its rows are locked: its state, whether it is inside
 * its deadline, whether a handle of it was ever spent, the failing node's name it holds, and of its input's row
 * whether it is there, whether its current handle is spent, and how many the run has had.
 */
type LockedRun = { state: "open" | RunEndState; within: boolean; fetched: boolean; failureNode: string | null; hasInput: boolean; spent: boolean; handlesMade: number | null };

/** A transaction as Bun's SQL hands one to `begin`: a tagged template over its one connection. */
type RunTx = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>;

/**
 * A run as its pair's next call finds it (SMD-5501): $1 the run's id (32 hex digits), $2 the presenting `run` key's
 * digest. The caller's revocation and the key's plugin are read here, fresh, not from the registry's cache: a
 * revocation stops a run at its next call. withRunHeld reads it after taking the run's row FOR SHARE by a statement of
 * its own; the input's row is read unlocked, which a close takes first, so the hold never waits on it.
 */
const RUN_STANDING_SQL = `
  SELECT r.plugin, r.declaration_kind, r.declaration, r.caller_name, r.caller_scope, r.caller_key_sha256,
         r.caller_agent_id::text AS caller_agent_id, r.caller_act_name, r.caller_act_agent_id::text AS caller_act_agent_id,
         r.bound, r.state = 'open' AS open, r.deadline > clock_timestamp() AS within, i.handles_made,
         (r.caller_key_sha256 IS NOT NULL AND EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.key_hash = r.caller_key_sha256 AND k.revoked_at IS NOT NULL)) AS caller_revoked,
         (SELECT a.metadata->>'plugin' FROM ob1_agent_keys k JOIN ob1_agents a ON a.canonical_agent_id = k.canonical_agent_id WHERE k.key_hash = $2::text) AS key_plugin
    FROM coordinator_runs r LEFT JOIN coordinator_run_inputs i ON i.run_sha256 = r.id_sha256
   WHERE r.id_sha256 = sha256(decode($1::text, 'hex'))`;

const runStandingOf = (r: Record<string, unknown>): RunStanding => ({
  plugin: String(r.plugin),
  declarationKind: r.declaration_kind as RunStanding["declarationKind"],
  declaration: String(r.declaration),
  callerName: String(r.caller_name),
  callerScope: r.caller_scope as RunStanding["callerScope"],
  callerKeyHash: r.caller_key_sha256 == null ? null : String(r.caller_key_sha256),
  callerAgentId: r.caller_agent_id == null ? null : String(r.caller_agent_id),
  actName: r.caller_act_name == null ? null : String(r.caller_act_name),
  actAgentId: r.caller_act_agent_id == null ? null : String(r.caller_act_agent_id),
  bound: r.bound as RunStanding["bound"],
  open: r.open === true,
  withinDeadline: r.within === true,
  handlesMade: r.handles_made == null ? null : Number(r.handles_made),
  callerRevoked: r.caller_revoked === true,
  keyPlugin: r.key_plugin == null ? null : String(r.key_plugin),
});

/** The longest the read of an operator's orders may run (SMD-4493 PR 3a): a second, in an answer the MCP server's pass waits ten for. */
export const LISTEN_ORDERS_READ_TIMEOUT_MS = 1_000;

/**
 * Caps the transaction that reads an operator's orders (latestListenOrders): its lock wait at RESOLVE_LOCK_TIMEOUT_MS,
 * as the registry's reads are, and each statement at LISTEN_ORDERS_READ_TIMEOUT_MS. A stricter setting of either is
 * kept, and 0, which is no limit, is capped. Local to the transaction, so the connection goes back as it came. Apart
 * and exported so that a suite reads the two settings it leaves, each by itself: a held table ends the read at the
 * first, whatever the second is (review pass 2).
 */
export async function capListenOrdersRead(tx: (strings: TemplateStringsArray, ...values: never[]) => PromiseLike<unknown>): Promise<void> {
  const run = tx as unknown as (strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown>;
  await run`SELECT set_config('lock_timeout', (CASE WHEN s.lt = 0 OR s.lt > ${RESOLVE_LOCK_TIMEOUT_MS}::int THEN ${RESOLVE_LOCK_TIMEOUT_MS}::int ELSE s.lt END)::text, true),
                   set_config('statement_timeout', (CASE WHEN s.st = 0 OR s.st > ${LISTEN_ORDERS_READ_TIMEOUT_MS}::int THEN ${LISTEN_ORDERS_READ_TIMEOUT_MS}::int ELSE s.st END)::text, true)
              FROM (SELECT (SELECT setting::int FROM pg_settings WHERE name = 'lock_timeout') AS lt, (SELECT setting::int FROM pg_settings WHERE name = 'statement_timeout') AS st) s`;
}

/**
 * record_thought_mentions' statements run one at a time per server (SMD-3339 PR 2, review pass 7). 162 takes the
 * brain-wide supersession lock for the whole statement, so statements serialise on it anyway; but each one waiting
 * there held a pool connection, and ten callers at once slowed every other key's reads to a second or two (the
 * default pool is ten, OB1_PG_POOL). Here a statement waits for the one before it in the process, holding no
 * connection, a second at most; past that it answers BUSY, as 162 does past its own wait. One gate per store, so per
 * server process.
 */
export const MENTIONS_GATE_WAIT_MS = 1_000;

/**
 * How the entity read pages a heavily mentioned entity's thoughts (SMD-2993 PR 1): by walking the brain's thoughts
 * newest first and probing each for a mention, once the entity is on `minMentions` thoughts or more under the read's
 * filters and on `minShare` of the brain; otherwise, by sorting its mentions. A walk reads windows of `minWindow` to `maxWindow` thoughts (about
 * eight times the page over the entity's share of the brain, and no more than the budget) and hands the page to the
 * sort once the page's probes pass a budget of `probesPerMention` a mention under the filters (a probe costs about a
 * sorted mention, so a fifth of the sort's cost), or after `windows` windows
 * that left it short. `force` and `lastPlan` are the suites': one forces a plan, the other says which ran.
 */
export const ENTITY_WALK: { minMentions: number; minShare: number; minWindow: number; maxWindow: number; windows: number; probesPerMention: number; force: "walk" | "sort" | null; lastPlan: string | null } = {
  minMentions: 5_000, minShare: 0.01, probesPerMention: 0.2, minWindow: 1_000, maxWindow: 50_000, windows: 4, force: null, lastPlan: null,
};
/**
 * SMD-2993 PR 2's listing walk (store.listEntities, the most recently seen first): a call reads windows of entities,
 * the first of `firstWindow` or four pages, whichever is more, each next four times the last up to `maxWindow`, and
 * `windows` of them at most; a page still short after them comes back with where the walk stopped. `lastPlan` is the
 * suites': which read answered.
 */
export const ENTITY_LIST: { firstWindow: number; maxWindow: number; windows: number; lastPlan: string | null } = {
  firstWindow: 100, maxWindow: 20_000, windows: 5, lastPlan: null,
};
/**
 * SMD-2993 PR 3's bounded path (store.entityPath): the search reads at most `budget` edge rows, and answers `bound`
 * when its next step would read past them. Measured on PR 1's bench graph at a million thoughts (14.3 million edge
 * rows, a hub on 36% of thoughts), warm: 20,000 rows answered random pairs at a p95 of 23 to 331 ms a run, one pair
 * in thirty `bound` at three hops and one in seven at four (1,260 and 1,560 pairs pooled over every run); a run on a
 * cold cache took seconds. One snapshot (review pass 5) against the search before it, pair by pair in one session: the
 * same answers for 580 pairs, the median 1 to 13 ms higher, the p95 the same within noise. The first measurement, the
 * side chosen by edge rows: 50,000 rows cost up to 1.9 s; chosen by entity count, 200,000 up to 97 s.
 * Each step counts the rows of the side that last expanded (both sides at the first), from the from- and to-indexes,
 * reading each no further than one row past the rows left.
 * `beforeExpand` is the suites': run before each frontier's neighbours are read, given the frontier.
 */
export const ENTITY_PATH: { budget: number; beforeExpand: ((front: string[]) => Promise<void>) | null } = { budget: 20_000, beforeExpand: null };
export class MentionsGate {
  private held = false;
  private readonly waiters: (() => void)[] = [];
  /** True once the caller holds the gate; false when it waited `waitMs` and the gate stayed held. */
  acquire(waitMs: number): Promise<boolean> {
    if (!this.held) {
      this.held = true;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const take = () => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        const at = this.waiters.indexOf(take);
        if (at >= 0) this.waiters.splice(at, 1);
        resolve(false);
      }, waitMs);
      this.waiters.push(take);
    });
  }
  /** Hands the gate to the next waiter, or frees it. */
  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.held = false;
  }
}

export class SqlStore implements ThoughtStore {
  readonly kind = "sql" as const;
  private sql: SQL;
  /** record_thought_mentions' one-at-a-time gate (review pass 7). */
  private readonly mentionsGate = new MentionsGate();

  /**
   * Each plugin's own pool (SMD-2310), made at its first transaction and
   * logged in as the plugin's own login role (SMD-2756): what a plugin's SQL
   * leaves on a session — a temp table, which Postgres searches before any
   * schema and so would stand in for `thoughts` in a core query that later
   * used the connection, a session setting, an advisory lock, a cursor held
   * past commit — stays on connections no core query and no other plugin
   * uses (review pass 1).
   */
  private readonly pluginPools = new Map<string, SQL>();
  /** The plugins whose pool has been seen logged in as the plugin's login role: checked once, at its first transaction. */
  private readonly pluginLogins = new Set<string>();
  /** The store's own database URL and OB1_PLUGIN_DB_PASSWORD: a plugin's login URL is built from them at its first transaction. */
  private readonly url: string;
  private readonly pluginPassword: string | undefined;
  /** The leader locks' own connection (the vector mender's, SMD-2889, and the run sweep's, whose work goes through it too: sweepClient): opened at the first tick, never one of the pool's. */
  private lockSql: SQL | null = null;
  /** How often that connection has closed: an unlock on a new session after one is no pooler's doing. */
  private lockCloses = 0;
  /** The pool that holds a run's row through each of its calls (SMD-5501, withRunHeld): opened at the first, never the store's own, and as large. */
  private runSql: SQL | null = null;
  /**
   * The pool a run's close, its next handle and a reported end use (SMD-5501 PR 2): opened at the first. Apart from
   * the store's own, which a held call writes through, so closes waiting on held calls never keep those calls from a
   * connection; and apart from the hold's, which held calls can fill, so a close never queues behind them.
   */
  private runEndSql: SQL | null = null;
  /** The store's own pool's size, which the hold's pool takes too. */
  private readonly poolMax: number;

  /**
   * When 158's state of a claim was last found readable here (SMD-4596): remembered a minute, so a brain that can
   * answer pays nothing more. "Unreadable" is never remembered: there the catalog is asked at each read (review pass 1).
   */
  private waitingReadableAt = 0;
  /** The same for migration 164's read of a thought's settled parts (SMD-4446 PR 3c-1's review pass 4): when it was last found readable. */
  private settledReadableAt = 0;
  /** The failure after which the catalog was last asked again about the parts' read, by its code and words (parts-on.ts's partsFailure): null once a read has answered or the catalog has ruled the read out. */
  private settledFailedAs: string | null = null;

  /** `pluginPassword`: OB1_PLUGIN_DB_PASSWORD, the secret each plugin's login password is derived from (SMD-2310, SMD-2756). */
  constructor(url: string, opts: { max?: number; pluginPassword?: string } = {}) {
    // A bounded pool. PostgREST was stateless HTTP, so nothing upstream limits
    // concurrency for us any more — an unbounded pool would let a burst of
    // captures exhaust the server's connection slots.
    this.poolMax = opts.max ?? poolSizeFrom(process.env.OB1_PG_POOL);
    this.sql = new SQL({ url, max: this.poolMax });
    // Kept, not turned into the login URL here: a URL that cannot carry the
    // login role (no host) is the plugin's transaction to refuse, not the
    // whole server's start (final review).
    this.url = url;
    this.pluginPassword = opts.pluginPassword;
  }

  async matchThoughts(opts: {
    embedding: number[];
    threshold: number;
    limit: number;
    filter: Record<string, unknown>;
  } & RecencyOpts): Promise<ThoughtMatch[]> {
    // Call the stored function rather than inlining the ranking, so the strict
    // threshold comparison and the ordering stay defined in exactly one place.
    // All six arguments, always — store.ts's RecencyOpts says why.
    const rows = await this.sql`
      SELECT id, content, metadata, similarity, created_at, score
      FROM match_thoughts(
        ${toVector(opts.embedding)}::vector,
        ${opts.threshold}::float,
        ${opts.limit}::int,
        ${opts.filter}::jsonb,
        ${opts.recencyWeight ?? RECENCY_DEFAULTS.weight}::float,
        ${opts.halfLifeDays ?? RECENCY_DEFAULTS.halfLifeDays}::float
      )`;
    return rows.map(normaliseMatchRow);
  }

  async keywordThoughts(opts: {
    query: string;
    limit: number;
    offset: number;
    filter: Record<string, unknown>;
    minTrust?: string;
  }): Promise<ThoughtKeywordMatch[]> {
    // Call the function rather than inlining the ILIKE, for the same reason
    // matchThoughts calls match_thoughts: the wildcard escaping and the stable
    // ORDER BY are correctness, and two copies of them is one copy too many.
    // min_trust (074, SMD-1724) is its fifth argument, sent only when set.
    const rows = opts.minTrust === undefined
      ? await this.sql`
          SELECT id, content, metadata, created_at, occurrences, total_count
          FROM search_thoughts_keyword(
            ${opts.query}::text,
            ${opts.limit}::int,
            ${opts.offset}::int,
            ${opts.filter}::jsonb
          )`
      : await this.sql`
          SELECT id, content, metadata, created_at, occurrences, total_count
          FROM search_thoughts_keyword(
            ${opts.query}::text,
            ${opts.limit}::int,
            ${opts.offset}::int,
            ${opts.filter}::jsonb,
            ${opts.minTrust}::text
          )`;
    return rows.map(normaliseKeywordRow);
  }

  async hybridThoughts(opts: {
    query: string;
    embedding: number[] | null;
    threshold: number;
    limit: number;
    filter: Record<string, unknown>;
    preferCurrent?: boolean;
    minTrust?: string;
  } & RecencyOpts): Promise<ThoughtHybridMatch[]> {
    // The function extracts the needles and does the fusion, so the server
    // has no copy of either rule to get out of step — the same reason the two
    // methods above call their functions rather than inlining them. Under
    // prefer_current the demotion is 059's function's too (SMD-2255); a tagged
    // template cannot bind a function name, so the two calls are two literals.
    // A null embedding is a query the provider could not embed (SMD-2891):
    // NULL::vector, on which match_thoughts returns nothing, so each function
    // answers its exact-literal arm alone, with the same needle facts.
    const weight = opts.recencyWeight ?? RECENCY_DEFAULTS.weight;
    const halfLife = opts.halfLifeDays ?? RECENCY_DEFAULTS.halfLifeDays;
    // min_trust (SMD-1724) is the eighth argument of 075's forms, which take
    // every argument; sent only when set, so the seven-argument call stays the
    // one a brain before 075 answers.
    if (opts.minTrust !== undefined) return this.hybridAtTrust(opts, weight, halfLife, opts.minTrust);
    const rows = opts.preferCurrent === true
      ? await this.sql`
          SELECT id, content, metadata, created_at, similarity,
                 matched_needles, needles, needle_counts, common_needles, literal_only, score,
                 fused, demoted, window_rows, window_known, window_demoted, window_synced_at, window_exact
          FROM search_thoughts_current(
            ${opts.embedding ? toVector(opts.embedding) : null}::vector,
            ${opts.query}::text,
            ${opts.threshold}::float,
            ${opts.limit}::int,
            ${opts.filter}::jsonb,
            ${weight}::float,
            ${halfLife}::float
          )`
      : await this.sql`
          SELECT id, content, metadata, created_at, similarity,
                 matched_needles, needles, needle_counts, common_needles, literal_only, score
          FROM search_thoughts_hybrid(
            ${opts.embedding ? toVector(opts.embedding) : null}::vector,
            ${opts.query}::text,
            ${opts.threshold}::float,
            ${opts.limit}::int,
            ${opts.filter}::jsonb,
            ${weight}::float,
            ${halfLife}::float
          )`;
    return rows.map((r: Record<string, unknown>) => normaliseHybridRow(r));
  }

  async literalFacts(query: string): Promise<{ literals: { needle: string; common: boolean }[]; textable: boolean }> {
    // 017's needles, each probed for its 101st matching row exactly as 075's
    // hybrid probes it — the pattern escaped as 012 escapes it (test-e2e-sql
    // [23] plants decoys only an unescaped `_`, `%` or `\` gets wrong), and the
    // OFFSET that plans it through the trigram index: a bare EXISTS plans a
    // sequential scan, the whole table for an absent needle (SMD-2891, review
    // pass 3: 150 ms a needle at 200,000 thoughts, 1 ms this way).
    // `textable` is 017's rule for a quoted span, on the whole query (review pass 5).
    const [row] = await this.sql`
      SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object('needle', n.needle, 'common',
                         EXISTS (SELECT 1 FROM thoughts t
                                 WHERE t.content ILIKE '%' || replace(replace(replace(n.needle, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'
                                 OFFSET 100 LIMIT 1)) ORDER BY n.ord)
                       FROM unnest(extract_search_needles(${query}::text)) WITH ORDINALITY AS n(needle, ord)), '[]'::jsonb) AS literals,
             length(btrim(${query}::text)) BETWEEN 3 AND 64 AND length(to_tsvector('english', ${query}::text)) > 0 AS textable`;
    const literals = (typeof row.literals === "string" ? JSON.parse(row.literals) : row.literals) as { needle: string; common: boolean }[];
    return { literals: literals.map((l) => ({ needle: String(l.needle), common: l.common === true })), textable: row.textable === true };
  }

  async textThoughts(opts: { query: string; limit: number; filter: Record<string, unknown>; minTrust?: string }): Promise<ThoughtKeywordMatch[]> {
    // 075's probe shape, bounded: the escaped pattern, the filter and the
    // trust floor in one scan that stops at the page's last row, then the
    // page ordered newest first. Never search_thoughts_keyword's function,
    // whose count(*) OVER () and per-row occurrences read the whole match set
    // (review pass 8). A row says how many the page held; a page past
    // TEXT_PAGE says "more than".
    const minTrust = opts.minTrust ?? null;
    const rows = await this.sql`
      WITH page AS (
        SELECT t.id, t.content, t.metadata, t.created_at
        FROM thoughts t
        WHERE t.content ILIKE '%' || replace(replace(replace(${opts.query}::text, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'
          AND (${opts.filter}::jsonb = '{}'::jsonb OR t.metadata @> ${opts.filter}::jsonb)
          AND (ob1_min_trust_rank(${minTrust}::text) = 0 OR ob1_trust_rank(t.metadata->>'trust') >= ob1_min_trust_rank(${minTrust}::text))
        LIMIT ${TEXT_PAGE + 1}
      )
      SELECT id, content, metadata, created_at, 1 AS occurrences, (SELECT count(*) FROM page)::int AS total_count
      FROM page
      ORDER BY created_at DESC NULLS LAST, id
      LIMIT ${opts.limit}::int`;
    return rows.map(normaliseKeywordRow);
  }

  /** hybridThoughts with min_trust: 075's 8-argument forms, the same columns as the 7's. */
  private async hybridAtTrust(opts: { query: string; embedding: number[] | null; threshold: number; limit: number; filter: Record<string, unknown>; preferCurrent?: boolean }, weight: number, halfLife: number, minTrust: string): Promise<ThoughtHybridMatch[]> {
    const rows = opts.preferCurrent === true
      ? await this.sql`
          SELECT id, content, metadata, created_at, similarity,
                 matched_needles, needles, needle_counts, common_needles, literal_only, score,
                 fused, demoted, window_rows, window_known, window_demoted, window_synced_at, window_exact
          FROM search_thoughts_current(
            ${opts.embedding ? toVector(opts.embedding) : null}::vector,
            ${opts.query}::text,
            ${opts.threshold}::float,
            ${opts.limit}::int,
            ${opts.filter}::jsonb,
            ${weight}::float,
            ${halfLife}::float,
            ${minTrust}::text
          )`
      : await this.sql`
          SELECT id, content, metadata, created_at, similarity,
                 matched_needles, needles, needle_counts, common_needles, literal_only, score
          FROM search_thoughts_hybrid(
            ${opts.embedding ? toVector(opts.embedding) : null}::vector,
            ${opts.query}::text,
            ${opts.threshold}::float,
            ${opts.limit}::int,
            ${opts.filter}::jsonb,
            ${weight}::float,
            ${halfLife}::float,
            ${minTrust}::text
          )`;
    return rows.map((r: Record<string, unknown>) => normaliseHybridRow(r));
  }

  async getThought(id: string): Promise<ThoughtRecord | null> {
    // `id` is a uuid column, so a malformed value is a cast error rather than a
    // not-found. Treat it as not-found: an MCP client passing a bad id should get
    // a clean answer, not a Postgres error string.
    if (!UUID_RE.test(id)) return null;

    const rows = await this.sql`
      SELECT id, content, metadata, created_at, updated_at, jsonb_typeof(metadata) AS metadata_type
      FROM thoughts WHERE id = ${id}::uuid LIMIT 1`;
    if (rows.length === 0) return null;
    return normaliseThoughtRecord(rows[0]);
  }

  async listThoughts(f: ListFilters): Promise<ThoughtListPage> {
    // Most filters are jsonb containment, `@>`; one left undefined is passed as NULL and short-circuited in SQL, which
    // keeps this one statement text instead of a concatenated query: Bun prepares it once a pattern of filters set.
    const since = f.days ? new Date(Date.now() - f.days * 86_400_000).toISOString() : null;
    // The ladder's words (SMD-1724) as an array literal, toUuidArray's way: Bun
    // binds a JS array comma-joined, without braces. Enum words, no quoting.
    const trustIn = f.trustIn ? `{${f.trustIn.join(",")}}` : null;
    const filters = this.sql`
          (${f.type ?? null}::text  IS NULL OR metadata @> jsonb_build_object('type', ${f.type ?? null}::text))
      AND (${f.topic ?? null}::text IS NULL OR metadata @> jsonb_build_object('topics', jsonb_build_array(${f.topic ?? null}::text)))
      AND (${f.person ?? null}::text IS NULL OR metadata @> jsonb_build_object('people', jsonb_build_array(${f.person ?? null}::text)))
      AND (${f.saidBy ?? null}::text IS NULL OR metadata @> jsonb_build_object('actor_kind', ${f.saidBy ?? null}::text))
      AND (${f.actor?.trim() || null}::text IS NULL OR metadata @> jsonb_build_object('actor_name', ${f.actor?.trim() || null}::text))
      AND (${trustIn}::text[] IS NULL OR metadata->>'trust' = ANY(${trustIn}::text[]))
      AND (${f.hasMetadata ?? null}::text IS NULL OR (metadata ? ${f.hasMetadata ?? null}::text AND (metadata -> ${f.hasMetadata ?? null}::text) IS NOT NULL))
      AND (${since}::timestamptz IS NULL OR created_at >= ${since}::timestamptz)`;
    // SMD-2995: a keyset on (created_at, id). Newest first is 001's index's
    // own order, `created_at DESC` with the undated first, ties by id; oldest
    // first is its reverse. Each order is two runs, the undated and the
    // dated, and each run is read by a plain index condition — `created_at IS
    // NULL`, or `created_at <=`/`>=` the cursor's — never a predicate OR-ing
    // the two, which the planner reads as a filter over every row before the
    // cursor (oldest first past a dated row read 150,001 rows to return 51,
    // measured). The first run left is read first; the next only when the
    // page is not yet full. One row past the page says whether more follow.
    const want = f.limit + 1;
    const oldest = f.sort === "oldest";
    const after = f.after ?? null;
    const pick = this.sql`SELECT id, content, metadata, created_at, created_at::text AS created_at_text FROM thoughts`;
    const undated = (id: string | null, limit: number) => oldest
      ? this.sql`${pick} WHERE ${filters} AND created_at IS NULL AND (${id}::uuid IS NULL OR id > ${id}::uuid) ORDER BY id ASC LIMIT ${limit}::int`
      : this.sql`${pick} WHERE ${filters} AND created_at IS NULL AND (${id}::uuid IS NULL OR id < ${id}::uuid) ORDER BY id DESC LIMIT ${limit}::int`;
    const dated = (pos: ListPosition | null, limit: number) => pos === null || pos.at === null
      ? oldest
        ? this.sql`${pick} WHERE ${filters} AND created_at IS NOT NULL ORDER BY created_at ASC, id ASC LIMIT ${limit}::int`
        : this.sql`${pick} WHERE ${filters} AND created_at IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT ${limit}::int`
      : oldest
        ? this.sql`${pick} WHERE ${filters} AND created_at >= ${pos.at}::timestamptz AND (created_at > ${pos.at}::timestamptz OR id > ${pos.id}::uuid) ORDER BY created_at ASC, id ASC LIMIT ${limit}::int`
        : this.sql`${pick} WHERE ${filters} AND created_at <= ${pos.at}::timestamptz AND (created_at < ${pos.at}::timestamptz OR id < ${pos.id}::uuid) ORDER BY created_at DESC, id DESC LIMIT ${limit}::int`;
    // The runs in this order's turn, each from where the cursor leaves it: newest first the undated then the dated,
    // oldest first the reverse. A cursor in the second run has passed the first.
    const runs: ((limit: number) => Promise<Record<string, unknown>[]>)[] = oldest
      ? after?.at === null ? [(n) => undated(after.id, n)] : [(n) => dated(after, n), (n) => undated(null, n)]
      : after === null ? [(n) => undated(null, n), (n) => dated(null, n)]
        : after.at === null ? [(n) => undated(after.id, n), (n) => dated(null, n)] : [(n) => dated(after, n)];
    const rows: Record<string, unknown>[] = [];
    try {
      for (const run of runs) {
        if (rows.length >= want) break;
        rows.push(...(await run(want - rows.length)));
      }
    } catch (e) {
      // A time cast that failed: the cursor's time is read alone, and if that fails too it is the caller's value of
      // the right shape Postgres cannot read, refused. Alone, so a cast error of anything else — `days` read back as
      // a time — is never taken for the cursor's (review pass 2), and only after a failure, so a good page pays no
      // round trip before it (review pass 3).
      if (!after?.at || !timeCastFailed(e)) throw e;
      const unread = await this.sql`SELECT ${after.at}::timestamptz`.then(() => false, (p: unknown) => (timeCastFailed(p) ? true : Promise.reject(p)));
      if (unread) throw new ListCursorRefused();
      throw e;
    }
    const shown = rows.slice(0, f.limit);
    const last = shown[shown.length - 1];
    return {
      thoughts: shown.map(normaliseListItem),
      next: rows.length > f.limit && last ? { at: last.created_at_text === null ? null : String(last.created_at_text), id: String(last.id) } : null,
    };
  }

  async countThoughts(): Promise<number> {
    const rows = await this.sql`SELECT count(*)::int AS c FROM thoughts`;
    return Number(rows[0].c);
  }

  async listThoughtIds(opts: { limit: number; after: string | null }): Promise<ThoughtIdPage> {
    // Keyset by id: a stable order a multi-row INSERT cannot disturb (unlike
    // created_at), so a paged walk never repeats or drops an id. A malformed
    // cursor reads as the start rather than a driver cast error.
    const after = opts.after && UUID_RE.test(opts.after) ? opts.after.toLowerCase() : null;
    const rows = await this.sql`
      SELECT id FROM thoughts
      WHERE (${after}::uuid IS NULL OR id > ${after}::uuid)
      ORDER BY id ASC
      LIMIT ${opts.limit}::int`;
    const ids = rows.map((r: { id: string }) => String(r.id));
    // A full page means more may follow; the cursor is its last id.
    // A full page (limit rows) means more may follow; its last id is the cursor. The
    // `> 0` guards a limit of 0 (unreachable via the tool, but a direct caller) from
    // an undefined cursor (review pass 3).
    const cursor = ids.length === opts.limit && ids.length > 0 ? ids[ids.length - 1] : null;
    // total and the whole-corpus digest ride the first page only — one extra scan,
    // skipped while paging. string_agg over zero rows is NULL, so an empty corpus
    // has a null digest (never mistaken for a match — the caller requires equal
    // NON-null digests before it skips enumeration).
    let total = 0;
    let digest: string | null = null;
    if (after === null) {
      const [agg] = await this.sql`
        SELECT count(*)::int AS total, md5(string_agg(id::text, ',' ORDER BY id)) AS digest FROM thoughts`;
      total = Number(agg.total);
      digest = (agg.digest as string | null) ?? null;
    }
    return { ids, total, digest, cursor };
  }

  async listVectorless(opts: { limit: number; after: string | null }): Promise<VectorlessRow[]> {
    // Through 100's partial index on (id) WHERE embedding IS NULL, both forms:
    // the page is the index's first rows from where it starts, 0.005-0.04 ms
    // at 100,000 thoughts with 0, 1 or 10% waiting (SMD-3056; before it, a scan
    // of every row whenever none waited past the cursor, 2-4 ms there).
    const after = opts.after && UUID_RE.test(opts.after) ? opts.after.toLowerCase() : null;
    // Two statements, not one with `$1 IS NULL OR id > $1`: under a generic
    // plan that form walked the index from its start every page (129 ms a
    // page at 100,000 thoughts, review pass 3); each of these has one plan.
    const origin = this.sql`(SELECT a.origin FROM thought_audit a WHERE a.thought_id = t.id AND a.action = 'capture' ORDER BY a.created_at ASC, a.id ASC LIMIT 1)`;
    const rows = after === null
      ? await this.sql`
          SELECT id, content, COALESCE(updated_at, created_at) AS updated_at, metadata, ${origin} AS origin
          FROM thoughts t WHERE embedding IS NULL ORDER BY id ASC LIMIT ${opts.limit}::int`
      : await this.sql`
          SELECT id, content, COALESCE(updated_at, created_at) AS updated_at, metadata, ${origin} AS origin
          FROM thoughts t WHERE embedding IS NULL AND id > ${after}::uuid ORDER BY id ASC LIMIT ${opts.limit}::int`;
    return rows.map((r: Record<string, unknown>) => normaliseVectorlessRow(r));
  }

  mendLock(): Promise<(() => Promise<boolean>) | null> {
    return this.leaderLock("ob1:vector-mender");
  }

  /** The run sweep's leader lock (SMD-5501 PR 2): on the mender's lock's connection, under a name of its own, so neither loop's lock shuts the other out. */
  sweepLock(): Promise<(() => Promise<boolean>) | null> {
    return this.leaderLock("ob1:run-sweep");
  }

  /**
   * The one connection the leader locks are taken on, and the run sweep works through (SMD-5501 PR 2): its look at
   * the catalogue (runsGrants), its read of the runs past their deadline, each close it makes and its deletion past
   * retention. So a tick's work is on the session that holds its lock, and waits behind no close a request makes. The
   * mender's lock and unlock, on the same connection, queue behind whatever of the sweep's is in flight there: a
   * close's transaction (its wait for a held run, then its write) or the hourly deletion, which has no bound of its
   * own. The mender is a background loop, and waits.
   */
  private sweepClient(): SQL {
    return (this.lockSql ??= new SQL({ url: this.url, max: 1, onclose: () => { this.lockCloses++; } }));
  }

  private async leaderLock(name: string): Promise<(() => Promise<boolean>) | null> {
    // A session-level lock, held for the tick, on a client of one connection
    // apart from every pool (the leader locks share it, and the run sweep
    // works through it: sweepClient): never a pool connection, so live requests do not wait on a
    // tick's provider calls, and a pool of one does not wedge — the tick's
    // own reads and writes went through the pool while its lock held the
    // pool's only connection (review pass 2: OB1_PG_POOL=1 hung the server).
    const lock = this.sweepClient();
    const closes = this.lockCloses;
    const [r] = await lock`SELECT pg_try_advisory_lock(hashtext(${name}::text)) AS got`;
    if (r.got !== true) return null;
    // False when the session that took it is not the one that lets it go —
    // a pooler in statement or transaction mode between here and Postgres —
    // and the lock is then left on a backend no tick will reach; the loop
    // that took it says so. Not when that session closed since (a restart, a dropped
    // connection): the lock went with it (review pass 3).
    return async () => {
      const [u] = await lock`SELECT pg_advisory_unlock(hashtext(${name}::text)) AS released`;
      return u.released === true || this.lockCloses !== closes;
    };
  }

  async listLoggedSearches(opts: { since: string | null; limit: number; caller: string | null }): Promise<LoggedSearchPage> {
    // The search rows of query_log (migration 034), most recent first, windowed by
    // `since`. One extra row over the limit tells the caller more matched without a
    // count query. query_log is opt-in (OB1_QUERY_LOG); when it was never on this
    // is simply empty.
    // "" is not a time: normalise it to null (no window) rather than cast it and
    // fail.
    const since = opts.since || null;
    // Whose searches (SMD-5056): every key's for a key the registry classifies
    // operator, by its agent id alone as the operator-only writes ask (a name lends
    // no kind); only the rows logged under the caller's agent id for any other. A
    // null caller is no operator and owns no row, so it reads none.
    const [k] = await this.sql`SELECT COALESCE(ob1_registry_kind(${opts.caller}::uuid, NULL) = 'operator', false) AS every` as { every: boolean }[];
    const every = k?.every === true;
    const rows = await this.sql`
      SELECT query, arm, tier, logged_at, match_count, threshold, recency_weight, filter
      FROM query_log
      WHERE kind = 'search'
        AND query IS NOT NULL
        AND (${since}::timestamptz IS NULL OR logged_at > ${since}::timestamptz)
        AND (${every}::boolean OR agent_id = ${opts.caller}::uuid)
      ORDER BY logged_at DESC, id DESC
      LIMIT ${opts.limit + 1}::int`;
    const truncated = rows.length > opts.limit;
    const searches = rows.slice(0, opts.limit).map((r: Record<string, unknown>) => ({
      query: r.query as string,
      arm: (r.arm as LoggedSearchPage["searches"][number]["arm"]) ?? null,
      tier: (r.tier as string | null) ?? null,
      loggedAt: isoTimestampOrNull(r.logged_at as string | null),
      matchCount: (r.match_count as number | null) ?? null,
      threshold: (r.threshold as number | null) ?? null,
      recencyWeight: (r.recency_weight as number | null) ?? null,
      filter: (r.filter as Record<string, unknown> | null) ?? {},
    }));
    return { searches, truncated, keys: every ? "every" : "own" };
  }

  async heartbeats(): Promise<HeartbeatRead> {
    return readHeartbeats(this.sql as never);
  }

  async workerStatus(): Promise<WorkerStatusRow[]> {
    // Per work_type: the four status counts as the workers count them — a stale
    // lease stays 'claimed' until the next claim_thoughts() reaps it, so it is in
    // `claimed`, not `pending` (migration 015). `stale` is the derived subset, with
    // the oldest lease's time and holder. One GROUP BY, read-only, no lock, no write.
    // `thoughts` (the corpus total) rides the SAME statement as the per-work_type
    // counts, so both come from one snapshot: pooled ≤ total always, and `unpooled`
    // can never read negative under a concurrent delete of a pooled thought (a
    // separate count query is a torn read that could — review pass 2). `unpooled` =
    // corpus − pooled; the PK (thought_id, work_type) makes a work_type's claim rows
    // exactly its pooled thoughts, so this equals db/extract-status.ts counts()'s
    // `NOT EXISTS` without the correlated scan. (reembed/consolidate keys pool by
    // model-aware rules; this generic definition matches extraction — fragment.)
    const rows = await this.sql`
      SELECT work_type,
             count(*) FILTER (WHERE status = 'pending')::int   AS pending,
             count(*) FILTER (WHERE status = 'claimed')::int   AS claimed,
             count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
             count(*) FILTER (WHERE status = 'failed')::int    AS failed,
             count(*) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now())::int AS stale,
             min(claimed_at) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now()) AS oldest_stale_claimed_at,
             (array_agg(worker_id ORDER BY claimed_at) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now()))[1] AS stale_worker_id,
             (SELECT count(*)::int FROM thoughts) AS thoughts
      FROM thought_work_claims
      GROUP BY work_type
      ORDER BY work_type`;
    // The active pools, from ob1_config: the extraction key and the subject pool's
    // (113, SMD-3306) verbatim, and the reembed key built from the recorded embedding
    // model and dim. consolidate records no key, so its work_types report active: null
    // rather than a false negative.
    const cfg = Object.fromEntries(
      (await this.sql`SELECT key, value FROM ob1_config WHERE key IN ('entity_extraction_key', 'subject_pool_key', 'embedding_model', 'embedding_dim')`)
        .map((r: { key: string; value: string }) => [r.key, r.value]),
    ) as Record<string, string | undefined>;
    const reembedKey = cfg.embedding_model && cfg.embedding_dim ? `reembed:${cfg.embedding_model}@${cfg.embedding_dim}` : null;
    const activeOf = (wt: string): boolean | null => {
      if (wt === cfg.entity_extraction_key || wt === cfg.subject_pool_key) return true;
      if (reembedKey !== null && wt === reembedKey) return true;
      if (wt.startsWith("consolidate:")) return null;
      return false;
    };
    return rows.map((r: Record<string, unknown>) => {
      const pending = Number(r.pending);
      const claimed = Number(r.claimed);
      const succeeded = Number(r.succeeded);
      const failed = Number(r.failed);
      const total = Number(r.thoughts);
      return {
        workType: String(r.work_type),
        pending,
        claimed,
        succeeded,
        failed,
        unpooled: total - (pending + claimed + succeeded + failed),
        thoughts: total,
        stale: Number(r.stale),
        oldestStaleClaimedAt: isoTimestampOrNull(r.oldest_stale_claimed_at as string | null),
        staleWorkerId: (r.stale_worker_id as string | null) ?? null,
        active: activeOf(String(r.work_type)),
      };
    });
  }

  async retryFailed(workType: string): Promise<RetryFailedResult> {
    // The write half of workerStatus, over thought_work_claims (SMD-2132): the
    // db/*.ts --retry-failed path as one statement, its pool's own. Scoped to the
    // one pool — WHERE work_type = $1 AND status = 'failed' — so a sibling pool's
    // failures are untouched; a fresh attempt clears the recorded error, the
    // finish time and the count (015's REQUEUE_SET_SQL shape). Extraction's keeps
    // its date, as extract-entities.ts's own retry does (db/sleep.ts dates its
    // stopped thoughts ahead, SMD-3008); a subject pool's, as its sweep's, puts a
    // failure dated ahead at the pool's head, a second before its first claim
    // pending, no later than now, and clears the pool's standing hang marks
    // (SMD-3306 PR 6b-1; review pass 8, cold read and claims audit: the head
    // reached every pool, extraction's forward dates undone, and no mark was
    // cleared). The caller has already gated the write scope. RETURNING the ids
    // feeds the audit.
    const rows = await this.sql`
      WITH unmarked AS (
        UPDATE thought_work_claims SET last_error = NULL
         WHERE work_type = ${workType} AND starts_with(${workType}::text, ${SUBJECT_POOL_PREFIX}) AND status IN ('pending', 'claimed')
           AND starts_with(last_error, ${HUNG_MARK}))
      UPDATE thought_work_claims
         SET status = 'pending', last_error = NULL, finished_at = NULL, attempt_count = 0,
             enqueued_at = CASE WHEN starts_with(${workType}::text, ${SUBJECT_POOL_PREFIX}) AND enqueued_at > now()
                                THEN LEAST(now(), (SELECT min(p.enqueued_at) FROM thought_work_claims p WHERE p.work_type = ${workType} AND p.status = 'pending') - interval '1 second')
                                ELSE enqueued_at END
       WHERE work_type = ${workType} AND status = 'failed'
      RETURNING thought_id`;
    const ids = rows.map((r: { thought_id: string }) => String(r.thought_id));
    return { workType, retried: ids.length, ids };
  }

  async releaseStaleLeases(opts: ReleaseLeasesOpts): Promise<ReleaseLeasesResult> {
    // The write half of workerStatus (SMD-2132): return `claimed` rows to the
    // pool, the release_claims_for_worker(...) path (migration 015:362-382) over a
    // tool. The SET mirrors that function — pending, TTL cleared, attempt
    // decremented (an un-run lease is not penalised, so a released row is not one
    // attempt closer to 'failed'). One static statement; the optional scoping and
    // the live-lease switch ride as parameters rather than composed SQL, so there
    // is no interpolation to escape (see the bun-sql template rules). Without
    // includeLive only past-ttl_expires_at leases match — a live lease is left for
    // its holder. The caller has gated the write scope and refused includeLive
    // without a workerId; this method trusts that and does the mutation.
    const workType = opts.workType ?? null;
    const workerId = opts.workerId ?? null;
    const includeLive = opts.includeLive === true;
    // Defense in depth: the surfaces refuse includeLive without a workerId as a
    // value (with a code), and never reach here without one — but a direct caller
    // must not be able to release EVERY live lease across every pool by omitting it.
    if (includeLive && (workerId === null || workerId.trim() === "")) {
      throw new Error("releaseStaleLeases: includeLive requires a workerId — refusing to release every live lease");
    }
    const rows = await this.sql`
      UPDATE thought_work_claims
         SET status = 'pending', ttl_expires_at = NULL, attempt_count = GREATEST(attempt_count - 1, 0)
       WHERE status = 'claimed'
         AND (${workType}::text IS NULL OR work_type = ${workType})
         AND (${workerId}::text IS NULL OR worker_id = ${workerId})
         AND (${includeLive} OR ttl_expires_at < now())
      RETURNING thought_id, worker_id`;
    const claimed = rows as Record<string, unknown>[];
    const ids = claimed.map((r) => String(r.thought_id));
    const workers = Array.from(new Set(
      claimed.map((r) => r.worker_id).filter((w): w is string => typeof w === "string"),
    ));
    return { released: ids.length, ids, workers };
  }

  async dryRunClaim(workType: string, limit?: number): Promise<DryRunClaimResult> {
    // The dry_run half of run_worker (SMD-2272): a pure SELECT preview, claiming
    // nothing. The census is workerStatus's per-work_type row, scoped to one pool
    // — the SAME four status counts and stale subset, and `unpooled` = corpus −
    // pooled — so a dry run and worker_status agree by construction (the guard's
    // "reports the same pool worker_status shows"). No GROUP BY: the aggregate over
    // a single work_type always returns exactly one row (all-zero when the pool has
    // no claim rows yet), so an un-enqueued pool reads unpooled = the whole corpus.
    // `thoughts` rides the same statement as the per-pool counts (one snapshot, so
    // unpooled can never read negative under a concurrent delete — workerStatus's
    // review-pass-2 reasoning). NO claim_thoughts, enqueue_thoughts or lease — the
    // executing drain is deferred to SMD-2304's callable core. SQL-backend only.
    const rows = await this.sql`
      SELECT count(*) FILTER (WHERE status = 'pending')::int   AS pending,
             count(*) FILTER (WHERE status = 'claimed')::int   AS claimed,
             count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
             count(*) FILTER (WHERE status = 'failed')::int    AS failed,
             count(*) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now())::int AS stale,
             (SELECT count(*)::int FROM thoughts) AS thoughts
        FROM thought_work_claims
       WHERE work_type = ${workType}`;
    const r = (rows[0] ?? {}) as Record<string, unknown>;
    const pending = Number(r.pending ?? 0);
    const claimed = Number(r.claimed ?? 0);
    const succeeded = Number(r.succeeded ?? 0);
    const failed = Number(r.failed ?? 0);
    const total = Number(r.thoughts ?? 0);
    const stale = Number(r.stale ?? 0);
    const unpooled = total - (pending + claimed + succeeded + failed);
    // A full pass reaps expired (stale) leases back to the pool BEFORE it claims —
    // claim_thoughts() "returns expired leases for the work_type to the pool, then
    // takes up to p_batch pending rows" (migration 015) — so a stale lease is
    // drainable now too, not only a `pending` or `unpooled` row. Hence backlog =
    // pending + stale + unpooled (the three disjoint drainable sets; live `claimed`
    // rows are held by a live worker and skipped). A stale row already at
    // p_max_attempts is failed rather than re-claimed, so this stays an upper bound.
    const backlog = pending + stale + unpooled;
    const wouldClaim = limit !== undefined ? Math.min(backlog, limit) : backlog;
    return {
      workType,
      pending,
      claimed,
      succeeded,
      failed,
      stale,
      unpooled,
      thoughts: total,
      backlog,
      wouldClaim,
      limit: limit ?? null,
    };
  }

  async databaseFacts(opts?: ReadOptions, progress?: ReadProgress): Promise<DatabaseFacts> {
    return readDatabaseFacts(this.sql, opts, progress);
  }

  async statsSummary(): Promise<ThoughtStats> {
    // Migration 024: the whole corpus aggregated in one statement. No page walk,
    // no cap — Postgres reads the table directly, so `aggregated` is the total
    // and the tool never prints a truncation note. jsonb comes back from Bun.sql already parsed into JS values.
    // One row, one jsonb, every key present — 024 builds the object with all
    // six, so no optional keys and no empty-object fallback: a missing key
    // would be a changed function, and isoTimestampOrNull throws on it.
    const rows = await this.sql`SELECT thought_stats_summary() AS s`;
    const s = rows[0].s as {
      total: number;
      first_ts: string | null;
      last_ts: string | null;
      types: Record<string, number>;
      topics: Record<string, number>;
      people: Record<string, number>;
    };
    const total = Number(s.total);
    return {
      total,
      oldest: isoTimestampOrNull(s.first_ts),
      newest: isoTimestampOrNull(s.last_ts),
      types: s.types,
      topics: s.topics,
      people: s.people,
      aggregated: total,
    };
  }

  async pageThoughtMeta(offset: number, limit: number): Promise<ThoughtMeta[]> {
    // No 1000-row cap: that was a PostgREST default, not a Postgres one. The
    // caller's paging bounds memory; no silent ceiling stands behind it.
    const rows = await this.sql`
      SELECT metadata, created_at
      FROM thoughts
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}::int OFFSET ${offset}::int`;
    return rows.map(normaliseThoughtMeta);
  }

  async captureThought(opts: {
    content: string;
    payload: { metadata: Record<string, unknown> };
    embedding: number[] | null;
    chunks?: EmbeddedChunk[];
    actor?: Actor;
    embeddingModel?: string;
    derivedFrom?: string[];
    supersedes?: string;
    lineage?: Lineage;
    event?: WriteEvent;
    recapture?: "keep";
  }): Promise<CaptureResult> {
    // One statement. No two-step fallback and no PGRST202 handling: over SQL a
    // missing function is a migration failure, and silently degrading to a
    // non-atomic write would reintroduce exactly the bug migration 004 removes.
    // `payload` is passed as an object — see the double-encoding note at the top.
    // The array is passed as an object, NOT JSON.stringify'd — see the
    // double-encoding note at the top of this file. A pre-stringified value binds
    // as a jsonb *scalar string*, and jsonb_array_length then fails with "cannot
    // get array length of a scalar".
    //
    // The 4-arg overload also replaces the thought's chunk rows, in the same
    // statement, so a long capture cannot end up half-chunked. The 3-arg form is
    // kept for the ordinary case rather than passing an empty array, so a
    // deployment that has not applied migration 007 keeps working unchanged.
    const chunks = opts.chunks ?? [];
    /**
     * The actor rides in the payload envelope, which migration 008's
     * upsert_thought reads into a transaction-local setting for the audit
     * trigger. Doing it here rather than with an explicit `set_config` around
     * the call keeps attribution in the function, for every caller — an
     * earlier version wrapped this in a transaction and left the PostgREST
     * store (retired in SMD-3152) unattributed.
     */
    // The model rides the same way (021): upsert_thought writes
    // p_payload.embedding_model beside the vector, and an envelope without the
    // key leaves the row's label unknown.
    // 025: derived_from / supersedes ride it too; upsert_thought validates
    // derived_from and refuses a bad one — see store.ts's captureEnvelope.
    // 061: the lineage envelope — the windows' and the tags' recipes — rides
    // the same way, and upsert_thought records them with the write.
    // 080: and the recapture word, "keep" for a key that cannot read.
    const envelope = captureEnvelope(opts.payload, opts.actor, opts.embeddingModel,
      { derivedFrom: opts.derivedFrom, supersedes: opts.supersedes }, opts.lineage, opts.event, opts.recapture);

    const rows = chunks.length
      ? await this.sql`
          SELECT upsert_thought(
            ${opts.content}::text,
            ${envelope}::jsonb,
            ${opts.embedding ? toVector(opts.embedding) : null}::vector,
            ${chunks.map((c) => ({ content: c.content, embedding: toVector(c.embedding), context: c.context ?? null }))}::jsonb
          ) AS r`
      : await this.sql`
          SELECT upsert_thought(
            ${opts.content}::text,
            ${envelope}::jsonb,
            ${opts.embedding ? toVector(opts.embedding) : null}::vector
          ) AS r`;

    const r = rows[0]?.r as { id?: string; fingerprint?: unknown; existed?: unknown; supersedes?: unknown; window?: { written?: unknown; from?: unknown; until?: unknown } } | undefined;
    const id = r?.id;
    if (!id) throw new Error("upsert_thought returned no id.");
    // 082: a key that can read landed on a row that already held the text —
    // recorded, so the row stops being its capturer's (SMD-2638), even when
    // the merge changed nothing and wrote no event. A second statement: a
    // pooler in statement mode passes it, and a failure here throws after the
    // capture landed, so the caller's retry lands on the row again and the
    // note is made then. A database before 082 has no such function, and the
    // capture stands without it.
    if (r?.existed === true && opts.recapture !== "keep") {
      try {
        await this.sql`SELECT ob1_note_recapture(${id}::uuid, ${actorPayload(opts.actor)}::jsonb)`;
      } catch (e) {
        if (sqlState(e) !== "42883") throw e;
      }
    }
    // 085: and when the row's stamp is still a capture-only key's, at a trust
    // above it, the stamp moves to this key (SMD-2664) — the trust this write
    // declares, checked against the text it captured. Made the way the note
    // is made, and after it, so a restamp that fails never holds up the note.
    // 090: through ob1_weigh_recapture, which says what it did to the label
    // (SMD-2898); a database at 085–089 has only ob1_restamp_recapture, which
    // moves it and says nothing, and one before 085 neither.
    let label;
    if (r?.existed === true && opts.recapture !== "keep") {
      const args = [id, typeof r.fingerprint === "string" ? r.fingerprint : null, actorPayload(opts.actor), opts.event?.trust ?? null] as const;
      try {
        label = normaliseRecaptureLabel((await this.sql`SELECT ob1_weigh_recapture(${args[0]}::uuid, ${args[1]}::text, ${args[2]}::jsonb, ${args[3]}::text) AS r`)[0]?.r);
      } catch (e) {
        // Only the function's own absence falls back: a 42883 from inside it
        // (a helper it calls gone) is a broken schema, said rather than
        // swallowed (review pass 1).
        if (!missingFunction(e, "ob1_weigh_recapture")) throw e;
        try {
          await this.sql`SELECT ob1_restamp_recapture(${args[0]}::uuid, ${args[1]}::text, ${args[2]}::jsonb, ${args[3]}::text)`;
        } catch (e2) {
          if (sqlState(e2) !== "42883") throw e2;
        }
      }
    }
    // 035: `existed` says the text was already there and the envelope's
    // provenance was not written. Passed on only when the body said (a
    // database before 035 returns none, and a guess would be a lie).
    return { id, ...(typeof r?.existed === "boolean" ? { existed: r.existed, supersedes: typeof r.supersedes === "string" ? r.supersedes : null } : {}), ...(label ? { label } : {}), ...(typeof r?.window?.written === "boolean" ? { window: { written: r.window.written, from: msUp(r.window.from ?? null), until: msUp(r.window.until ?? null) } } : {}) };
  }

  async updateThought(opts: {
    id: string;
    content?: string;
    metadataPatch?: Record<string, unknown>;
    embedding?: number[];
    chunks?: EmbeddedChunk[];
    ifUnchangedSince?: string;
    actor?: Actor;
    embeddingModel?: string;
    provenance?: UpdateProvenance;
    lineage?: Lineage;
    event?: WriteEvent;
  }): Promise<UpdateResult> {
    const chunks = (opts.chunks ?? []).map((c) => ({
      content: c.content,
      embedding: toVector(c.embedding),
      context: c.context ?? null,
    }));
    // Eleven arguments since migration 061: the model beside the vector (021),
    // the provenance envelope — NULL when the edit named none (032) — the
    // write event, NULL unless the edit declares a stance, cites (046; SMD-1733), a window (187) or an acquisition (188),
    // and the lineage envelope, the windows' and the tags' recipes (061) —
    // NULL when the edit carries neither.
    const rows = await this.sql`
      SELECT update_thought(
        ${opts.id}::uuid,
        ${opts.content ?? null}::text,
        ${opts.metadataPatch ?? null}::jsonb,
        ${opts.embedding ? toVector(opts.embedding) : null}::vector,
        ${chunks.length ? chunks : null}::jsonb,
        ${opts.ifUnchangedSince ?? null}::timestamptz,
        ${actorPayload(opts.actor)}::jsonb,
        ${opts.embeddingModel ?? null}::text,
        ${provenanceEnvelope(opts.provenance)}::jsonb,
        ${writeEventOf(opts.event) ?? null}::jsonb,
        ${opts.lineage ?? null}::jsonb
      ) AS r`;
    return normaliseMutation(rows[0]?.r as Record<string, unknown>);
  }

  async deleteThought(opts: RemoveThoughtOptions): Promise<DeleteResult> {
    // 042's third argument, always sent: the function's default is false, and
    // spelling it keeps the call to one signature.
    const rows = await this.sql`
      SELECT delete_thought(${opts.id}::uuid, ${actorPayload(opts.actor)}::jsonb, ${opts.detach === true}::boolean) AS r`;
    return normaliseMutation(rows[0]?.r as Record<string, unknown>);
  }

  async forgetThought(opts: RemoveThoughtOptions): Promise<ForgetResult> {
    // 139's three arguments, always sent, as delete_thought's are. One
    // statement: the function is one transaction, and READ COMMITTED alone
    // (ob1_priority_isolation refuses any other).
    const rows = await this.sql`
      SELECT forget_thought(${opts.id}::uuid, ${actorPayload(opts.actor)}::jsonb, ${opts.detach === true}::boolean) AS r`;
    return normaliseForget(rows[0]?.r);
  }

  async textForgottenAt(content: string): Promise<string | null> {
    try {
      const rows = await this.sql`SELECT ob1_text_forgotten_at(${content}::text) AS at`;
      return isoTimestampOrNull(rows[0]?.at ?? null);
    } catch (e) {
      // A brain before 144 has no such function: the refusal trigger (139)
      // still answers at the write, after the embedding.
      if (sqlState(e) === "42883") return null;
      throw e;
    }
  }

  async thoughtsKeyed(key: string): Promise<string[]> {
    if (!UUID_RE.test(key)) return [];
    const k = key.toLowerCase();
    // The standing thought keeping the key (112's unique index), then every thought a delete event's previous metadata
    // kept it for, not standing again, newest first — never the thought whose id it is. The deleted arm scans the
    // delete events (no index on the path): only a forget asks, and only by a name (review pass 1 measured 0.5 s at a
    // million deletes).
    const rows = await this.sql`
      SELECT id FROM (
        SELECT t.id::text AS id, 0 AS arm, now() AS at FROM thoughts t
         WHERE t.metadata->>'client_key' = ${k}::text AND t.id::text <> ${k}::text
        UNION ALL
        SELECT a.thought_id::text, 1, max(a.created_at) FROM thought_audit a
         WHERE a.action = 'delete' AND a.diff->'previous_metadata'->>'client_key' = ${k}::text AND a.thought_id::text <> ${k}::text
           AND NOT EXISTS (SELECT 1 FROM thoughts t WHERE t.id = a.thought_id)
         GROUP BY a.thought_id) x
      ORDER BY arm, at DESC`;
    return (rows as { id: string }[]).map((r) => String(r.id).toLowerCase());
  }

  async clientKeyOf(id: string): Promise<string | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await this.sql`
      SELECT COALESCE(
        (SELECT t.metadata->>'client_key' FROM thoughts t WHERE t.id = ${id}::uuid),
        (SELECT a.diff->'previous_metadata'->>'client_key' FROM thought_audit a
          WHERE a.thought_id = ${id}::uuid AND a.action = 'delete' ORDER BY a.created_at DESC LIMIT 1)) AS k`;
    const k = (rows[0] as { k: string | null } | undefined)?.k;
    return typeof k === "string" && UUID_RE.test(k) ? k.toLowerCase() : null;
  }

  async resetCaptureStamp(opts: { id: string; actor?: Actor }): Promise<ResetStampResult> {
    // 086: one statement, as the note and the restamp are made; the function
    // decides who may, and names the actor in the event it appends.
    const rows = await this.sql`SELECT ob1_reset_capture_stamp(${opts.id}::uuid, ${actorPayload(opts.actor)}::jsonb) AS r`;
    return normaliseResetStamp(rows[0]?.r);
  }

  // SMD-3339 PR 2: 162's statement of a thought's mentions, one statement. The set rides as JSON text cast to jsonb (a
  // bound array would arrive as a Postgres array); the function checks it, locks and writes, and appends the event.
  // A deadlock (40P01) is BUSY too (review pass 2): 162's block catches lock_not_available alone, and where Postgres
  // picks this statement as a deadlock's victim — its deadlock_timeout below the function's one-second lock_timeout, or
  // the two firing at once — the error ends the statement, which is its own transaction, so nothing was written and the
  // same call can land a moment later. A merge or an extraction writing the same entities is the other side (SMD-5148).
  async recordThoughtMentions(opts: { id: string; source: string; mentions: StatedMention[]; actor?: Actor }): Promise<RecordMentionsResult> {
    // One statement at a time per server, the rest waiting here with no connection (MentionsGate, review pass 7).
    if (!(await this.mentionsGate.acquire(MENTIONS_GATE_WAIT_MS))) {
      return { ok: false, error: "BUSY", id: opts.id, message: "another statement of mentions on this server held the gate past the wait; nothing was written, try again" };
    }
    try {
      let rows: { r?: unknown }[];
      try {
        rows = await this.sql`
          SELECT record_thought_mentions(${opts.id}::uuid, ${opts.source}::text, (${JSON.stringify(opts.mentions)}::text)::jsonb, ${actorPayload(opts.actor)}::jsonb) AS r`;
      } catch (e) {
        if (sqlState(e) === "40P01") {
          return { ok: false, error: "BUSY", id: opts.id, message: "deadlock detected: another write held an entity this statement names; nothing was written, try again" };
        }
        throw e;
      }
      return normaliseRecordMentions(rows[0]?.r);
    } finally {
      this.mentionsGate.release();
    }
  }

  // Work claims (migration 115, SMD-3598): one statement each, so each call is its own READ COMMITTED transaction
  // and takes one ticket's lock (115's rule: one writer call per transaction). Every value is a bind parameter: the
  // token above all, which a statement's text would show in pg_stat_activity and error lines.
  // The place (migration 167, SMD-5193): claim_work and renew_work_claim are 152's, untouched; where a place is given
  // and the call claimed or renewed, 167's fill_work_claim_place records it next, a call of its own (115's rule: one
  // writer call per transaction). The latest wins: each field the place records replaces the claim's own, by either
  // call (review pass 3: a fill of NULL fields alone kept a claim's first place for good); of two calls at once with
  // different places, the last fill to land. A brain before 167, asked
  // of the catalog at each such call (a claim is rare, and a brain migrated under a running server is read at once),
  // has no fill: the answer says the place was not recorded.
  async claimWork(opts: { issue: string; piece?: string; label?: string; leaseSeconds?: number; token?: string; actor?: Actor; place?: ClaimPlace }): Promise<ClaimAnswer> {
    const a = await claimCall("claim_work", () => this.sql`
      SELECT claim_work(${opts.issue}::text, ${opts.piece ?? null}::text, ${opts.label ?? null}::text, ${opts.leaseSeconds ?? 14400}::int,
                        ${opts.token ?? null}::text, ${actorPayload(opts.actor)}::jsonb) AS r`);
    // A new claim's token is its answer's; a renewal through claim_work was made with the caller's own.
    return this.fillPlace(a, a.token ?? opts.token, opts.place, opts.actor);
  }

  async renewClaim(opts: { id: string; token: string; leaseSeconds?: number; actor?: Actor; place?: ClaimPlace }): Promise<ClaimAnswer> {
    const a = await claimCall("renew_work_claim", () => this.sql`
      SELECT renew_work_claim(${opts.id}::uuid, ${opts.token}::text, ${opts.leaseSeconds ?? 14400}::int, ${actorPayload(opts.actor)}::jsonb) AS r`);
    return this.fillPlace(a, opts.token, opts.place, opts.actor);
  }

  /**
   * 167's fill after a claim or renewal that landed (SMD-5193): the answer's claim as the fill left it. The claim stands
   * whatever the fill does, and a new claim's token is in this answer alone, so the fill never throws out of here.
   * What the answer says of a place not all recorded (`placeUnrecorded`), each with a remedy that can work:
   *   - `before_167`: a brain without 167's columns;
   *   - `fill_missing`: 167's columns and no fill (an operator applies 167 again; preflight's claim place row names it);
   *   - `claim_changed`: the fill refused, the claim ended or changed hands between the two calls;
   *   - `not_filled` with `placeFields`: the fields the fill named (past its bound, nothing left once cleaned), the
   *     others recorded; `not_filled` alone: the fill failed, and a later renewal tries again.
   * Always called where a place is given (review pass 4: a skip where the answer's claim held the place given compared
   * raw values with cleaned ones, and decided on a read another call could overtake); the fill writes nothing when
   * nothing would change. The fill names what it did not record and the place as the row holds it (review pass 3/4:
   * the store had inferred both from the claim's jsonb).
   */
  private async fillPlace(a: ClaimAnswer, token: string | null | undefined, given: ClaimPlace | undefined, actor: Actor | undefined): Promise<ClaimAnswer> {
    const place = placePayload(given);
    if (!place || !token || !a.claim || (a.outcome !== "claimed" && a.outcome !== "renewed")) return a;
    const held = a.claim;
    try {
      const [h] = (await this.sql`
        SELECT to_regprocedure('fill_work_claim_place(uuid, text, jsonb, jsonb)') IS NOT NULL AS has,
               EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('work_claims') AND attname = 'worktree' AND NOT attisdropped) AS cols`) as { has: boolean; cols: boolean }[];
      if (h?.has !== true) return { ...a, placeUnrecorded: h?.cols === true ? "fill_missing" : "before_167" };
      const [row] = (await this.sql`
        SELECT fill_work_claim_place(${held.id}::uuid, ${token}::text, ${place}::jsonb, ${actorPayload(actor)}::jsonb) AS r`) as { r: unknown }[];
      const r = row?.r as Record<string, unknown> | undefined;
      // The fill's claim where it answers one (CLAIM_RELEASED does): the claim as it stands now, released, rather than
      // the claim call's live one (review pass 5: a hook learnt of a release one renewal late).
      if (r?.outcome === "refused") return { ...a, ...(r.claim ? { claim: normaliseWorkClaim(r.claim, "fill_work_claim_place") } : {}), placeUnrecorded: "claim_changed" };
      if (r?.outcome !== "filled" || !r.claim) return { ...a, placeUnrecorded: "not_filled" };
      const read = normaliseWorkClaim(r.claim, "fill_work_claim_place");
      const at = r.place !== null && typeof r.place === "object" ? (r.place as Record<string, unknown>) : null;
      const claim = at ? { ...read, worktree: textOrNull(at.worktree), branch: textOrNull(at.branch), session: textOrNull(at.session) } : read;
      const fields = placeFieldsOf(r.unrecorded);
      return fields ? { ...a, claim, placeUnrecorded: "not_filled", placeFields: fields } : { ...a, claim };
    } catch {
      // The fill's own fault, not the claim's: never its message, which may carry the caller's text.
      return { ...a, placeUnrecorded: "not_filled" };
    }
  }

  async releaseClaim(opts: { id: string; token?: string; reason?: string; force?: boolean; actor?: Actor }): Promise<ClaimAnswer> {
    return claimCall("release_work_claim", () => this.sql`
      SELECT release_work_claim(${opts.id}::uuid, ${opts.token ?? null}::text, ${opts.reason ?? null}::text, ${opts.force === true}::boolean,
                                ${actorPayload(opts.actor)}::jsonb) AS r`);
  }

  /**
   * Null when 158's state can be read, else why not: the reader is not there (a brain before 158), or this role holds
   * no SELECT on work_claim_waits (158's header, WHO READS).
   *
   * Asked of the catalog through to_regproc and to_regclass. Neither raises for a function or a table that is not
   * there, and each finds its object along the search path, as the statement itself does. (Asked of current_schema()
   * alone, a schema named for the login role, first on the default path, hid a reader that stands in public: review
   * pass 2.)
   *
   * What it costs: nothing while "readable" is remembered; where the state cannot be read, one small catalog read at
   * each listing and each labelled page, never a failed statement and its ERROR line in the Postgres log. Once the
   * brain is fixed (the migration, `migrate.ts --grant`) the next read carries the state.
   *
   * `timeoutMs`, a caller's deadline (claimedNeighbours, SMD-4517 PR 2): the question runs under it, and under 1 ms
   * left it is not asked and the call rejects as a cancelled statement (57014).
   */
  private async waitingUnreadNow(timeoutMs?: number): Promise<WaitingUnread | null> {
    if (Date.now() - this.waitingReadableAt < WAITING_READABLE_MS) return null;
    // Under the caller's deadline when it has one (SMD-4517 PR 2 review pass 2: claimedNeighbours' question ran
    // unbounded), and not asked once it is spent (review pass 3: underCeiling raises any timeout to 1 ms, so it would
    // still go out).
    if (timeoutMs !== undefined && timeoutMs < 1) throw Object.assign(new Error("canceling statement due to statement timeout (the caller's deadline spent before the catalog was asked)"), { errno: "57014" });
    const ask = (q: typeof this.sql) => q`
      SELECT to_regproc('ob1_work_claim_waiting') IS NOT NULL AS reader,
             CASE WHEN to_regclass('work_claim_waits') IS NULL THEN NULL ELSE has_table_privilege('work_claim_waits', 'SELECT') END AS granted` as Promise<{ reader: boolean; granted: boolean | null }[]>;
    const [r] = await (timeoutMs === undefined ? ask(this.sql) : this.underCeiling(timeoutMs, ask));
    const unread: WaitingUnread | null = !r?.reader ? "before_158" : r.granted === false ? "ungranted" : null;
    if (unread === null) this.waitingReadableAt = Date.now();
    return unread;
  }

  /**
   * Runs a read of claims with 158's state beside them, or without it where the state cannot be read, and says which.
   * The catalog is asked first (waitingUnreadNow). A statement that fails for one of the two reasons all the same —
   * "readable" was remembered from before a migration was undone or a grant revoked — is run again without the
   * state, and the memory dropped. Any other failure is the caller's to judge. `leftMs`, where the caller has a
   * deadline: what is left of it when the catalog is asked, its statement timeout.
   */
  private async withWaiting<T>(read: (waiting: boolean) => Promise<T>, opts: { leftMs?: () => number | undefined } = {}): Promise<{ value: T; unread: WaitingUnread | null }> {
    const known = await this.waitingUnreadNow(opts.leftMs?.());
    if (known !== null) return { value: await read(false), unread: known };
    try {
      return { value: await read(true), unread: null };
    } catch (e) {
      const why = waitingUnreadWhy(e);
      if (why === null) throw e;
      this.waitingReadableAt = 0;
      return { value: await read(false), unread: why };
    }
  }

  async setClaimWaiting(opts: { id: string; state: "work" | "maintainer" | "parked" | "lifted"; token?: string; behindIssue?: string; behindPiece?: string; note?: string; actor?: Actor }): Promise<WaitingAnswer> {
    // Migration 158 (SMD-4596): one statement, as 115's writers; the token a bind parameter. Its answer carries no token.
    return claimCall("set_work_claim_waiting", () => this.sql`
      SELECT set_work_claim_waiting(${opts.id}::uuid, ${opts.state}::text, ${opts.token ?? null}::text, ${opts.behindIssue ?? null}::text,
                                    ${opts.behindPiece ?? null}::text, ${opts.note ?? null}::text, ${actorPayload(opts.actor)}::jsonb) AS r`, normaliseWaitingAnswer);
  }

  async claimTokenIs(id: string, token: string): Promise<boolean> {
    const rows = await this.sql`
      SELECT EXISTS (SELECT 1 FROM work_claims WHERE id = ${id}::uuid AND token_hash = ob1_work_claim_token_hash(${token}::text)) AS mine` as { mine: boolean }[];
    return rows[0]?.mine === true;
  }

  async listClaims(opts: { issue?: string; holder?: string; includeEnded?: boolean; limit?: number; after?: ClaimPosition }): Promise<ClaimPage> {
    // Migration 115, under 143's eight-argument form. Eight arguments, always: 115 re-applied by hand lands its
    // four-argument form beside 143's, and a call both forms take is then ambiguous (42725, not unique) and fails;
    // eight resolve (preflight's ticket-claims check names the leftover by its signature). Its columns by name, never
    // `*`: a migration that adds one to the function leaves this statement's result type as it was, so the connection's
    // prepared plan is re-planned rather than failing 0A000 (SMD-3302).
    const a = opts.after;
    // 158's state (SMD-4596) beside the listing, as 152's count is: by the claim's id, in the one statement. The
    // function is not there on a brain before 158, and a role holding the claims group's older grants alone is refused
    // work_claim_waits; there the listing is read without the state, and the page says which (waitingUnread, from
    // withWaiting). A listing is never refused for it: who holds what is the read an agent starts from.
    const listed = (waiting: boolean) => this.sql`
        SELECT l.id, l.issue, l.piece, l.holder, l.holder_agent_id, l.holder_kind, l.label, l.claimed_at, l.renewed_at, l.expires_at,
               l.released_at, l.released_by, l.released_by_kind, l.release_reason, l.state, l.page_key, l.remaining,
               -- 152's count (SMD-4540) beside the listing: list_work_claims keeps 143's columns, as 143's CREATE OR REPLACE,
               -- re-applied, would refuse a new one. Through the row's jsonb, so a brain before 152 lists with null, not a missing
               -- column (review pass 1); by the claim's id, the primary key, not a hash of every claim's row (pass 2).
               -- 167's place (SMD-5193) is read the same way and for the same reason: null on a brain before 167. The row's
               -- jsonb is built once a claim, in the join below, for all four (SMD-5193 review pass 1).
               (wj.j ->> 'renewals')::int AS renewals,
               wj.j ->> 'worktree' AS worktree, wj.j ->> 'branch' AS branch, wj.j ->> 'session' AS session,
               ${waiting ? this.sql`(SELECT ob1_work_claim_waiting(w, now()) FROM work_claims w WHERE w.id = l.id)` : this.sql`NULL::jsonb`} AS waiting
          FROM list_work_claims(${opts.issue === undefined ? null : this.sql.array([opts.issue], "TEXT")}::text[], ${opts.holder ?? null}::text,
                                ${opts.includeEnded === true}::boolean, ${opts.limit ?? 100}::int,
                                ${a?.issue ?? null}::text, ${a?.pieceKey ?? null}::text, ${a?.claimedAt ?? null}::timestamptz, ${a?.id ?? null}::uuid)
               WITH ORDINALITY AS l
          LEFT JOIN LATERAL (SELECT to_jsonb(w) AS j FROM work_claims w WHERE w.id = l.id) wj ON true
         ORDER BY l.ordinality` as Promise<Record<string, unknown>[]>;
    let rows: Record<string, unknown>[];
    let waitingUnread: WaitingUnread | null = null;
    try {
      ({ value: rows, unread: waitingUnread } = await this.withWaiting(listed));
    } catch (e) {
      // list_thoughts' rule (SMD-2995): a time cast that failed is read alone, and only a cursor time Postgres cannot
      // read is the caller's, refused; anything else is the store's fault.
      if (!a || !timeCastFailed(e)) throw e;
      const unread = await this.sql`SELECT ${a.claimedAt}::timestamptz`.then(() => false, (p: unknown) => (timeCastFailed(p) ? true : Promise.reject(p)));
      if (unread) throw new ListCursorRefused();
      throw e;
    }
    // 143: each row's page_key is its place for the next call; remaining counts the selection from this page's first on,
    // so what follows the page is that less the rows listed, read off the listing as it came back.
    const remaining = rows.length ? Math.max(0, Number(rows[0].remaining) - rows.length) : 0;
    const lastKey = remaining > 0 ? JSON.parse(String(rows[rows.length - 1].page_key)) as string[] : null;
    const next: ClaimPosition | null = lastKey ? { issue: lastKey[0], pieceKey: lastKey[1], claimedAt: lastKey[2], id: lastKey[3] } : null;
    return { claims: rows.map((r) => normaliseWorkClaim(r, "list_work_claims")), next, remaining, waitingUnread };
  }

  async unreleasedClaimsOn(issues: string[], limit: number): Promise<WorkClaim[]> {
    // SMD-3599: 115's partial index on the unreleased claims (work_claims_one_unreleased, issue and piece key) finds
    // them; list_work_claims gives live ones, or every one, released included, which would spend the limit on history.
    // The keys are the ones a hit is filed under and names, upper-case as 115 stores them; the server role's existing SELECT reads the table.
    // 158's state (SMD-4596) in the same statement, so the label costs no read more; where it cannot be read (a brain
    // before 158, a role without the grant) the claims are read without it, as listClaims does, and say no state.
    const read = (waiting: boolean) => this.sql`
      SELECT ob1_work_claim_json(c, now()) AS j, ${waiting ? this.sql`ob1_work_claim_waiting(c, now())` : this.sql`NULL::jsonb`} AS w
        FROM work_claims c
       WHERE c.issue = ANY (${this.sql.array(issues, "TEXT")}::text[]) AND c.released_at IS NULL
       ORDER BY c.issue, c.piece_key, c.claimed_at, c.id
       LIMIT ${limit}::int` as Promise<{ j: unknown; w: unknown }[]>;
    const { value: rows } = await this.withWaiting(read);
    return rows.map((r) => normaliseWorkClaim(r.j !== null && typeof r.j === "object" ? { ...r.j, waiting: r.w } : r.j, "ob1_work_claim_json"));
  }

  async claimedNeighbours(keys: string[], opts: { timeoutMs?: number; known?: boolean } = {}): Promise<ClaimedNeighbours> {
    // SMD-4517: read from the claimed tickets inward. The board's links are many and the claims few: on the canary a
    // page's forward read found 14,652 neighbours in 0.5 s, this one the same notes in 90-130 ms (2026-12-11).
    const page = [...new Set(keys)].filter((k) => TICKET_KEY_RE.test(k));
    if (!page.length) return { neighbours: [], claims: [], waitingUnread: null, known: [] };
    const two = this.sql.array([...NEIGHBOUR_TWO_HOP], "TEXT");
    // A raw 053 link `a r b` read both ways, as fragments of the read's own query: how `b` stands to `a` (a row's own
    // child_of makes its target the parent, parent_of a child, duplicate_of the original), and how `a` stands to `b`.
    // A parent and child both synced hold the pair twice, child_of on one row and parent_of (169, SMD-5218) on the
    // other: both read to the same two edges, which the UNION keeps once each, and pickClaimedNeighbours keeps one
    // path per ticket pair besides (review pass 1: a UNION ALL mutant still listed such a child once).
    const read = (q: typeof this.sql, waiting: boolean) => {
      const fromRow = q`CASE r WHEN 'child_of' THEN 'parent' WHEN 'parent_of' THEN 'child' WHEN 'blocks' THEN 'blocked_by' WHEN 'blocked_by' THEN 'blocks' WHEN 'duplicate_of' THEN 'original' ELSE 'relates_to' END`;
      const toRow = q`CASE r WHEN 'child_of' THEN 'child' WHEN 'parent_of' THEN 'parent' WHEN 'duplicate_of' THEN 'duplicate' ELSE r END`;
      return q`
      WITH claimed AS MATERIALIZED (
        SELECT DISTINCT issue AS key FROM work_claims WHERE released_at IS NULL AND issue ~ '^[A-Z][A-Z0-9]*-[0-9]+$'),
      -- The page's keys as rows, so a generic plan joins them rather than testing an array per row (review pass 2: at
      -- 500 keys \`= ANY ($1)\` took 430-450 ms once Postgres switched to the generic plan, a join 108-117 ms).
      page AS MATERIALIZED (SELECT DISTINCT k FROM unnest(${this.sql.array(page, "TEXT")}::text[]) k),
      -- 053's live linear links touching a claimed ticket, at either end: a row's ticket \`a\`, its target \`b\`, the relation \`r\`.
      raw1 AS MATERIALIZED (
        SELECT t.metadata->>'issue' AS a, f.payload->>'target' AS b, f.payload->>'relation' AS r
          FROM thought_facets f JOIN thoughts t ON t.id = f.thought_id
         WHERE f.kind = 'link' AND f.valid_until IS NULL AND f.payload->>'system' = 'linear' AND t.metadata ? 'issue'
           AND f.payload->>'relation' IN ('child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to', 'duplicate_of')
           AND (t.metadata->>'issue' = ANY (ARRAY(SELECT key FROM claimed)) OR f.payload->>'target' = ANY (ARRAY(SELECT key FROM claimed)))),
      -- Each link both ways: \`y\` stands to \`x\` as \`rel\` says.
      e1 AS (
        SELECT a AS x, b AS y, ${fromRow} AS rel FROM raw1
        UNION SELECT b, a, ${toRow} FROM raw1),
      -- One hop: a claimed ticket \`c\` and how it stands to \`x\`.
      h1 AS (SELECT e1.x, e1.y AS c, e1.rel FROM e1 JOIN claimed ON claimed.key = e1.y
              WHERE e1.x <> e1.y AND e1.x ~ '^[A-Z][A-Z0-9]*-[0-9]+$'),
      -- A ticket between: settled, reached over relates_to or blocks, linked to at most NEIGHBOUR_HUB_LINKS Linear keys.
      cand AS (SELECT DISTINCT x AS m FROM h1 WHERE rel = ANY (${two}::text[]) AND ob1_node_settled('linear', x)),
      raw2 AS MATERIALIZED (
        SELECT t.metadata->>'issue' AS a, f.payload->>'target' AS b, f.payload->>'relation' AS r
          FROM thought_facets f JOIN thoughts t ON t.id = f.thought_id
         WHERE f.kind = 'link' AND f.valid_until IS NULL AND f.payload->>'system' = 'linear' AND t.metadata ? 'issue'
           AND f.payload->>'relation' IN ('child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to', 'duplicate_of')
           AND (t.metadata->>'issue' = ANY (ARRAY(SELECT m FROM cand)) OR f.payload->>'target' = ANY (ARRAY(SELECT m FROM cand)))),
      e2 AS MATERIALIZED (
        SELECT a AS x, b AS y, ${fromRow} AS rel FROM raw2
        UNION SELECT b, a, ${toRow} FROM raw2),
      mid AS (
        SELECT cand.m FROM cand
         WHERE (SELECT count(DISTINCT e2.y) FROM e2 WHERE e2.x = cand.m AND e2.y <> cand.m) <= ${NEIGHBOUR_HUB_LINKS}::int),
      paths AS (
        SELECT h1.x AS of, h1.c AS key, h1.rel AS relation, NULL::text AS via, NULL::text AS via_relation
          FROM h1 JOIN page ON page.k = h1.x
        UNION ALL
        -- Two hops: \`k\` on the page stands to the ticket between over relates_to or blocks, and the claimed one too. How
        -- the ticket between stands to \`k\` is that same link turned round, never another link between the two (review
        -- pass 2: a second, parent link labelled a path the relates_to one admitted).
        SELECT mk.y, h1.c, h1.rel, mid.m, CASE mk.rel WHEN 'blocks' THEN 'blocked_by' WHEN 'blocked_by' THEN 'blocks' ELSE mk.rel END
          FROM mid JOIN h1 ON h1.x = mid.m AND h1.rel = ANY (${two}::text[])
          JOIN e2 mk ON mk.x = mid.m AND mk.rel = ANY (${two}::text[])
          JOIN page ON page.k = mk.y
         WHERE mk.y <> h1.c)
      SELECT COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.of, p.key, p.via NULLS FIRST, p.relation, p.via_relation) FROM paths p WHERE p.of <> p.key), '[]'::jsonb) AS paths,
             COALESCE((SELECT jsonb_agg(jsonb_build_object('j', ob1_work_claim_json(w, now()), 'w', ${waiting ? q`ob1_work_claim_waiting(w, now())` : q`NULL::jsonb`})
                                        ORDER BY w.issue, w.piece_key, w.claimed_at, w.id)
                         FROM work_claims w WHERE w.released_at IS NULL AND w.issue IN (SELECT key FROM paths)), '[]'::jsonb) AS claims,
             -- SMD-5137 PR 2: the page's tickets the brain holds its own Linear row for, so an empty answer can be told
             -- from one about a ticket it never took in: 053's source identity, which board-sync writes, AND that row's
             -- thought still carrying the key as metadata.issue, under which the links above are read (review pass 1: a
             -- row whose metadata.issue a write key had patched read as known, its links read under another key, and its
             -- empty answer as none; SMD-5123). One probe of the (system, identity) key, and of thoughts by its id. Read
             -- only where asked (review pass 2: the agenda and plan_context paid for it and threw it away).
             ${opts.known ? q`COALESCE((SELECT jsonb_agg(s.identity ORDER BY s.identity) FROM thought_sources s JOIN thoughts t ON t.id = s.thought_id
                        WHERE s.system = 'linear' AND s.identity IN (SELECT k FROM page) AND t.metadata->>'issue' = s.identity), '[]'::jsonb)` : q`'[]'::jsonb`} AS known` as Promise<{ paths: unknown; claims: unknown; known: unknown }[]>;
    };
    // 158's state beside each claim where it can be read, as unreleasedClaimsOn reads it (review pass 2). One deadline
    // for the whole read (PR 2 review passes 1 and 2): the catalog's question and each of withWaiting's runs take what
    // is left of it, so a second run gets only what the first left; none left is a cancelled statement, as Postgres
    // says one, and the catalog is then not asked (review pass 3).
    const started = performance.now();
    const left = () => (opts.timeoutMs === undefined ? undefined : opts.timeoutMs - (performance.now() - started));
    const within = (waiting: boolean) => {
      const ms = left();
      if (ms === undefined) return read(this.sql, waiting);
      if (ms < 1) return Promise.reject(Object.assign(new Error("canceling statement due to statement timeout (claimedNeighbours' deadline spent)"), { errno: "57014" }));
      return this.underCeiling(ms, (q) => read(q, waiting));
    };
    const { value: [row], unread: waitingUnread } = await this.withWaiting(within, { leftMs: left });
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : typeof v === "string" ? JSON.parse(v) : []);
    const paths = list(row?.paths).map((p) => normaliseClaimedNeighbour(p as Record<string, unknown>)).filter((p): p is ClaimedNeighbour => p !== null);
    const neighbours = pickClaimedNeighbours(paths);
    const named = new Set(neighbours.map((n) => n.key));
    const claims = list(row?.claims).map((c) => {
      const { j, w } = (c ?? {}) as { j?: unknown; w?: unknown };
      return normaliseWorkClaim(j !== null && typeof j === "object" ? { ...j, waiting: w } : j, "ob1_work_claim_json");
    }).filter((c) => named.has(c.issue));
    const known = list(row?.known).filter((k): k is string => typeof k === "string" && TICKET_KEY_RE.test(k));
    return { neighbours, claims, waitingUnread, known };
  }

  async closedTicket(issue: string): Promise<ClosedTicket | null> {
    // SMD-3600: 118's own test of a closed ticket, the one board-sync's release reads, so a claim's reply and the
    // release agree. Its EXECUTE is PUBLIC's (the release's alone is held). A brain before 118 has none: open, as far as it says.
    try {
      const [r] = await this.sql`SELECT status, status_type FROM ob1_work_claim_closed_head(${issue}::text)` as { status: unknown; status_type: unknown }[];
      return r && typeof r.status_type === "string" ? { status: typeof r.status === "string" ? r.status : null, statusType: r.status_type } : null;
    } catch (e) {
      if (missingFunction(e, "ob1_work_claim_closed_head")) return null;
      throw e;
    }
  }

  // SMD-3654: the lease a renewal starts from, and what was claimed on the work while it had lapsed — two reads beside
  // 115's writers, the token a bind parameter matched by its hash, as claimTokenIs does. Neither returns a token or hash.
  async claimLease(token: string, id?: string, work?: ClaimLeaseWork): Promise<ClaimLease | null> {
    // Separate statements, not `$id IS NULL OR id = $id`: a generic plan would lose the primary key. claim_work's form
    // asks, with 115's own functions, whether the claim is the caller's on exactly the work asked: a ticket or piece
    // 115 would refuse raises here as it would there, and the writer then answers it; a piece blank once cleaned, which
    // 115 refuses rather than reading as the whole ticket, is no match (review pass 5). The caller's own: 115's holder
    // test, or — the registry away, so no agent id — a claim made with an id under the caller's name, as ownWhileAway
    // reads it for renew_claim (review pass 5: such a call made a new claim again).
    const rows = (id !== undefined
      ? await this.sql`SELECT id, issue, expires_at, released_at, released_by, released_by_kind, release_reason FROM work_claims WHERE id = ${id}::uuid AND token_hash = ob1_work_claim_token_hash(${token}::text)`
      : work === undefined
        ? await this.sql`SELECT id, issue, expires_at, released_at, released_by, released_by_kind, release_reason FROM work_claims WHERE token_hash = ob1_work_claim_token_hash(${token}::text)`
        : await this.sql`
            SELECT id, issue, expires_at, released_at, released_by, released_by_kind, release_reason, c.holder_agent_id IS NOT NULL AS by_agent_id,
                   (c.issue = ob1_work_claim_issue(${work.ticket}::text)
                    AND NOT (${work.piece ?? null}::text IS NOT NULL AND ob1_work_claim_text(${work.piece ?? null}::text, 100, 'a piece') IS NULL)
                    AND c.piece_key = COALESCE(lower(ob1_work_claim_text(${work.piece ?? null}::text, 100, 'a piece')), '')
                    AND (ob1_work_claim_is_holder(c, ${work.name}::text, ${work.agentId ?? null}::uuid, c.token_hash)
                         OR (${work.agentId ?? null}::uuid IS NULL AND c.holder_agent_id IS NOT NULL AND c.holder_name = ${work.name}::text))) AS own_on_this_work
              FROM work_claims c WHERE token_hash = ob1_work_claim_token_hash(${token}::text)`) as Record<string, unknown>[];
    const r = rows[0];
    if (!r || typeof r.id !== "string" || r.expires_at == null) return null;
    return {
      id: r.id, expiresAt: isoTimestampOrNull(r.expires_at) as string, releasedAt: isoTimestampOrNull(r.released_at ?? null),
      releasedBy: typeof r.released_by === "string" ? r.released_by : null, releaseReason: typeof r.release_reason === "string" ? r.release_reason : null,
      ...(typeof r.issue === "string" ? { issue: r.issue } : {}), releasedByKind: typeof r.released_by_kind === "string" ? r.released_by_kind : null,
      ...(work !== undefined ? { ownOnThisWork: r.own_on_this_work === true, byAgentId: r.by_agent_id === true } : {}),
    };
  }

  async claimsMadeSince(id: string, since: string, limit: number): Promise<{ claims: WorkClaim[]; total: number }> {
    // 115's overlap (ob1_work_claims_in_the_way): the same piece key, or either the whole ticket. Made or renewed
    // since: no overlapping claim was live while this one was, so either time after the lapse means live in it.
    const rows = await this.sql`
      SELECT ob1_work_claim_json(c, now()) AS j, count(*) OVER () AS total
        FROM work_claims c JOIN work_claims m ON m.id = ${id}::uuid AND c.issue = m.issue AND c.id <> m.id
       WHERE (c.claimed_at > ${since}::timestamptz OR c.renewed_at > ${since}::timestamptz)
         AND (c.piece_key = m.piece_key OR c.piece_key = '' OR m.piece_key = '')
       ORDER BY c.claimed_at, c.id
       LIMIT ${limit}::int` as { j: unknown; total: unknown }[];
    return { claims: rows.map((r) => normaliseWorkClaim(r.j, "ob1_work_claim_json")), total: rows.length ? Number(rows[0].total) : 0 };
  }

  // SMD-3664: 116's writers, the envelope stating the key's scope — 116 refuses one stating neither write nor capture,
  // and the server's actor carries a scope for a capture key alone — and every value a bind parameter.
  async assertPriority(opts: {
    kind: string; key: string; level: number; dueAt?: string; notBefore?: string; dueRef?: { kind: string; key: string }; reason?: string; inferred?: boolean;
    actor?: Actor; scope: "write" | "capture"; plugin?: string;
  }): Promise<PriorityAnswer> {
    // 117's envelope: the plugin a ctx.call came through, which owns the items its rows stand for (SMD-3665 PR 2).
    return priorityCall("assert_priority", () => this.sql`
      SELECT assert_priority(${opts.kind}::text, ${opts.key}::text, ${opts.level}::int, ${opts.dueAt ?? null}::timestamptz, ${opts.notBefore ?? null}::timestamptz,
                             ${opts.dueRef?.kind ?? null}::text, ${opts.dueRef?.key ?? null}::text, ${opts.reason ?? null}::text, ${opts.inferred === true}::boolean,
                             ${itemEnvelope(opts.actor, opts.scope, opts.plugin)}::jsonb) AS r`);
  }

  async clearPriority(opts: { kind: string; key: string; actor?: Actor; scope: "write" | "capture" }): Promise<PriorityAnswer> {
    return priorityCall("clear_priority", () => this.sql`
      SELECT clear_priority(${opts.kind}::text, ${opts.key}::text, ${itemEnvelope(opts.actor, opts.scope, undefined)}::jsonb) AS r`);
  }

  async priorityRecord(kind: string, key: string): Promise<PriorityRecord> {
    // One statement, so the winner and the history are one snapshot's: a write between two reads could leave a
    // winner the history does not hold. The item keyed once by 116's ob1_priority_item, the winner by its rule
    // (ob1_priority_winner), the statements aggregated once, by priority_history (review pass 1: priority_of's list
    // was a second aggregation, thrown away).
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        SELECT i.kind AS item_kind, i.key AS item_key, ob1_priority_item_exists(i.kind, i.key) AS exists,
               (SELECT ob1_priority_json(w) FROM ob1_priority_winner(i.kind, i.key) w WHERE w.id IS NOT NULL) AS winner,
               priority_history(i.kind, i.key) AS history
          FROM ob1_priority_item(${kind}::text, ${key}::text) i` as Record<string, unknown>[];
    } catch (e) {
      throw priorityRefusedOr(e);
    }
    const r = rows[0];
    if (!r || !(PRIORITY_KINDS as readonly unknown[]).includes(r.item_kind) || typeof r.item_key !== "string" || !Array.isArray(r.history)) {
      throw new Error("ob1_priority_item answered no item this server reads");
    }
    const winner = r.winner === null || r.winner === undefined ? null : normalisePriorityAssertion(r.winner, "ob1_priority_winner");
    return {
      item: { kind: r.item_kind as PriorityItem["kind"], key: r.item_key },
      exists: r.exists === true,
      level: winner?.level ?? null,
      winner,
      history: (r.history as unknown[]).map((a) => normalisePriorityAssertion(a, "priority_history")),
    };
  }

  async priorityItem(kind: string, key: string): Promise<{ item: PriorityItem; exists: boolean }> {
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        SELECT i.kind, i.key, ob1_priority_item_exists(i.kind, i.key) AS exists FROM ob1_priority_item(${kind}::text, ${key}::text) i` as Record<string, unknown>[];
    } catch (e) {
      throw priorityRefusedOr(e);
    }
    const r = rows[0];
    if (!r || !(PRIORITY_KINDS as readonly unknown[]).includes(r.kind) || typeof r.key !== "string") throw new Error("ob1_priority_item answered no item this server reads");
    return { item: { kind: r.kind as PriorityItem["kind"], key: r.key }, exists: r.exists === true };
  }

  // SMD-3667: 122's composed read, one statement (every function it calls STABLE: one snapshot). The items and the
  // weights ride as JSON text, cast in SQL (Bun binds a JS object as no jsonb); the clock is the database's unless pinned.
  // Its columns named, never `*`, so a migration adding one re-plans a prepared read rather than failing it (SMD-3302).
  async effectivePriority(items: { kind: string; key: string }[], opts: { weights?: Partial<PriorityWeights>; now?: string } = {}): Promise<EffectivePriority[]> {
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        SELECT item_kind, item_key, effective, level, inherited_from, due_at, due_from, urgency, overdue, unblocks, settled,
               not_before, waiting, terms, winner, passed_over
          FROM effective_priority((${JSON.stringify(items)}::text)::jsonb,
                                  (${opts.weights === undefined ? null : JSON.stringify(opts.weights)}::text)::jsonb,
                                  COALESCE(${opts.now ?? null}::timestamptz, now()))` as Record<string, unknown>[];
    } catch (e) {
      // A clock Postgres can't read is the clock's, not a due time's (review pass 1: it was named due_at or not_before).
      if (opts.now !== undefined && timeCastFailed(e)) throw new PriorityRefused("time", `now is no moment Postgres can read: ${String((e as Error)?.message ?? "")}`);
      throw priorityRefusedOr(e);
    }
    return rows.map((r) => normaliseEffectivePriority(r, "effective_priority"));
  }

  // SMD-4194: 128's span, the largest effective priority the brain's defaults allow, read as text (numeric). Under a
  // call's weights (SMD-4193), 131's: the zero-argument call stays 128's, so a brain before 131 reads it as before.
  async prioritySpan(weights?: Partial<PriorityWeights>): Promise<number> {
    const [r] = (weights === undefined
      ? await this.sql`SELECT ob1_priority_span()::text AS span`
      : await this.sql`SELECT ob1_priority_span((${JSON.stringify(weights)}::text)::jsonb)::text AS span`) as { span: string }[];
    const span = Number(r?.span);
    if (!Number.isFinite(span) || span <= 0) throw new Error("ob1_priority_span answered no span this server reads");
    return span;
  }

  // SMD-4193 PR 2: 132's operator write, one statement. The weights ride as JSON text, cast in SQL; null clears.
  async setPriorityWeights(opts: { weights: Partial<PriorityWeights> | null; actor?: Actor }): Promise<SetWeightsResult> {
    const rows = await this.sql`
      SELECT set_priority_weights((${opts.weights === null ? null : JSON.stringify(opts.weights)}::text)::jsonb, ${actorPayload(opts.actor)}::jsonb) AS r`;
    return normaliseSetWeights(rows[0]?.r);
  }

  // SMD-3606 PR 1b: 140's operator write, one statement. The cap rides as an integer (null clears); the function decides who may.
  async setWorkClaimCap(opts: { cap: number | null; actor?: Actor }): Promise<SetCapResult> {
    const rows = await this.sql`
      SELECT set_work_claim_cap(${opts.cap}, ${actorPayload(opts.actor)}::jsonb) AS r`;
    return normaliseSetCap(rows[0]?.r);
  }

  // SMD-3887 PR 3b-2: 155's operator write, one statement (its mapping inside it). The repository rides as text (null
  // clears), the remap as a boolean; the function decides who may.
  // On a brain with 153 and not 155 the setter is 153's, which scopes every key to the setting's repository where its
  // GitHub link names another: it is not called there, in the same statement, and the fault names 155.
  async setSubjectRepo(opts: { repo: string | null; remapPrevious: boolean; actor?: Actor }): Promise<SetSubjectRepoResult> {
    const rows = await this.sql`
      SELECT CASE WHEN to_regprocedure('ob1_subject_linked_key(text, text)') IS NOT NULL
                  THEN set_subject_repo(${opts.repo}::text, ${actorPayload(opts.actor)}::jsonb, ${opts.remapPrevious}::boolean) END AS r`;
    if (rows[0]?.r === null || rows[0]?.r === undefined) {
      throw new Error("migration 155's ob1_subject_linked_key is not applied, so 153's setter would scope a key to the setting's repository where its GitHub link names another; nothing is set");
    }
    return normaliseSetSubjectRepo(rows[0].r);
  }

  // SMD-3606 PR 3: 145's operator write, one statement. The holder and reason ride as text; the function decides who may and ends every live claim of the holder.
  async releaseHolderClaims(opts: { holder: string; reason: string; actor?: Actor }): Promise<ReleaseHolderResult> {
    const rows = await this.sql`
      SELECT release_holder_claims(${opts.holder}, ${opts.reason}, ${actorPayload(opts.actor)}::jsonb) AS r`;
    return normaliseReleaseHolder(rows[0]?.r);
  }

  // SMD-4493 PR 3a: 160's operator write, one statement. The name rides as given, whole; the function decides who may,
  // holds the least time between two orders on a name, and writes the order's row.
  async orderListenEnd(opts: { name: string; reason: string; actor?: Actor }): Promise<OrderListenEndResult> {
    const rows = await this.sql`
      SELECT order_listen_streams_end(${opts.name}::text, ${opts.reason}::text, ${actorPayload(opts.actor)}::jsonb) AS r`;
    return normaliseOrderListenEnd(rows[0]?.r);
  }

  // SMD-3671 PR 2: 142's findings, one statement. The matching rows are read narrow — the id and the order's keys
  // (FindingPosition) — for `total`, `before` (those at or ahead of the cursor) and the page, one more than `limit` so
  // `next` is read rather than guessed; the wide columns (evidence and outcome jsonb) are read for the page's rows alone.
  // The order is a strict total order: a group, a numeric key, the id. The selection is a fragment, not `($1 IS NULL OR
  // …)`: the pending listing says `status = 'pending'` in its text, so a cached generic plan can still use 142's partial
  // index on the pending (a parameter proves no partial index's predicate); each selection is a statement of its own.
  // The cursor is bound once, a one-row CTE.
  async listPriorityFindings(opts: { status: FindingStatus | null; kind: FindingKind | null; limit: number; after?: FindingPosition }): Promise<{ total: number; before: number; findings: PriorityFinding[]; next: FindingPosition | null }> {
    const a = opts.after;
    const status = opts.status === null ? this.sql`true` : opts.status === "pending" ? this.sql`f.status = 'pending'` : this.sql`f.status = ${opts.status}::text`;
    const kind = opts.kind === null ? this.sql`true` : this.sql`f.kind = ${opts.kind}::text`;
    const rows = await this.sql`
      WITH cur AS (SELECT ${a?.grp ?? null}::int AS grp, ${a?.sk ?? null}::numeric AS sk, ${a?.id ?? null}::uuid AS id),
      m AS (
        SELECT f.id, CASE WHEN f.status = 'pending' THEN 0 ELSE 1 END AS grp,
               CASE WHEN f.status = 'pending' THEN extract(epoch FROM f.found_at) ELSE -extract(epoch FROM COALESCE(f.decided_at, f.moot_at)) END AS sk
          FROM priority_findings f
         WHERE ${status} AND ${kind}),
      c AS (
        SELECT count(*)::int AS total, count(*) FILTER (WHERE cur.grp IS NOT NULL AND (m.grp, m.sk, m.id) <= (cur.grp, cur.sk, cur.id))::int AS before
          FROM m CROSS JOIN cur),
      p AS (
        SELECT m.id, m.grp, m.sk FROM m CROSS JOIN cur
         WHERE cur.grp IS NULL OR (m.grp, m.sk, m.id) > (cur.grp, cur.sk, cur.id)
         ORDER BY m.grp, m.sk, m.id
         LIMIT ${opts.limit + 1}::int)
      SELECT c.total, c.before, p.grp, p.sk::text AS sk, f.id::text AS id, f.kind, f.item_kind, f.item_key, f.status, f.evidence, f.window_days,
             f.found_at, f.refreshed_at, f.moot_at, f.decided_at, f.decided_by, f.decision_note, f.outcome, f.suppressed_until
        FROM c
        LEFT JOIN p ON true
        LEFT JOIN priority_findings f ON f.id = p.id
       ORDER BY p.grp, p.sk, p.id` as Record<string, unknown>[];
    const listed = rows.filter((r) => r.id != null);
    const page = listed.slice(0, opts.limit);
    const last = listed.length > opts.limit ? page[page.length - 1] : undefined;
    return {
      total: Number(rows[0]?.total ?? 0), before: Number(rows[0]?.before ?? 0), findings: page.map(normalisePriorityFinding),
      next: last ? { grp: Number(last.grp) === 0 ? 0 : 1, sk: String(last.sk), id: String(last.id) } : null,
    };
  }

  // SMD-3671 PR 3: the unreviewed mark's read, one statement for a page; SMD-5390 PR 2: the override mark's in the same
  // statement, its kind beside stale. Every literal is in its text, so a cached generic plan can still use 142's partial
  // index of the pending (kind, item_kind, item_key), as the pending listing's does; the items are two parallel arrays,
  // unnested in step. The database's now rides each row, so the days count on the clock that stamped the statements.
  // Under plan_context's deadline, the agenda's ceiling (review pass 1).
  async pendingMarksOn(items: readonly { kind: string; key: string }[], opts: { timeoutMs?: number } = {}): Promise<PendingMarks[]> {
    if (items.length === 0) return [];
    const read = (q: typeof this.sql) => q`
      SELECT f.id::text AS id, f.kind, f.item_kind, f.item_key, f.evidence, f.window_days, f.found_at, now() AS now
        FROM unnest(${q.array(items.map((i) => i.kind), "TEXT")}::text[], ${q.array(items.map((i) => i.key), "TEXT")}::text[]) AS i(kind, key)
        JOIN priority_findings f ON f.kind IN ('stale', 'override') AND f.status = 'pending' AND f.item_kind = i.kind AND f.item_key = i.key` as Promise<Record<string, unknown>[]>;
    const rows = opts.timeoutMs === undefined ? await read(this.sql) : await this.underCeiling(opts.timeoutMs, read);
    return normalisePendingMarks(rows);
  }

  /**
   * A read under a deadline (plan_context, SMD-2684): a statement-timeout ceiling, as readDatabaseFacts sets one — 0
   * (none) or a looser setting is lowered to it, a stricter one kept — local to the read's own transaction. The agenda's,
   * the unreviewed and override marks' (SMD-3671 PR 3 review pass 1, SMD-5390 PR 2), and the claimed neighbours' and
   * their catalog question's (SMD-4517 PR 2). It bounds the
   * statement, not a wait for a free pool connection, as the neighbours' ceiling says (NEIGHBOURS_CEILING_MS), unless
   * `fromCall` (SMD-5392 review passes 2 and 3): then it counts from the call, the time spent waiting for a connection
   * taken off it, so plan_context's two agenda calls, given one deadline and started together, run under it together on
   * a busy pool, or a pool of one, and not one deadline each, end to end. The agenda's deadline alone asks for that.
   * A deadline the wait spent sends no statement (review pass 3: raised to 1 ms, a quick one still answered past it):
   * the call rejects as a cancelled statement does, 57014, as claimedNeighbours' does for its own spent deadline.
   */
  private async underCeiling<T>(timeoutMs: number, run: (q: typeof this.sql) => Promise<T>, fromCall = false): Promise<T> {
    const asked = performance.now();
    return await this.sql.begin(async (tx) => {
      const left = timeoutMs - (fromCall ? performance.now() - asked : 0);
      if (fromCall && left < 1) throw Object.assign(new Error("canceling statement due to statement timeout (the deadline was spent waiting for a pool connection)"), { errno: "57014" });
      const ms = Math.max(1, Math.floor(left));
      await tx`SELECT set_config('statement_timeout', (CASE WHEN s.st = 0 OR s.st > ${ms}::int THEN ${ms}::int ELSE s.st END)::text, true)
                 FROM (SELECT setting::int AS st FROM pg_settings WHERE name = 'statement_timeout') s`;
      return run(tx as unknown as typeof this.sql);
    }) as T;
  }

  // SMD-3671 PR 2: 142's operator decision, one statement. The envelope states the key's scope (116's rule, which 142
  // reads: write scope alone decides), every value a bind parameter.
  async reviewPriorityFinding(opts: { id: string; decision: "accept" | "reject"; level?: number; dueAt?: string; clear?: boolean; note?: string; actor?: Actor; scope: "write" | "capture" | undefined }): Promise<ReviewFindingResult> {
    const envelope = itemEnvelope(opts.actor, opts.scope, undefined);
    // A due time Postgres cannot read, or a 22023 the writer inside raises, is set_priority's refusal (PriorityRefused),
    // not the store's fault: the same input answers the same through both.
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        SELECT review_priority_finding(${opts.id}::uuid, ${opts.decision}::text, ${opts.level ?? null}::int, ${opts.dueAt ?? null}::timestamptz,
                                       ${opts.clear === true}::boolean, ${opts.note ?? null}::text, ${envelope}::jsonb) AS r` as Record<string, unknown>[];
    } catch (e) {
      throw priorityRefusedOr(e, "due_at");
    }
    return normaliseReviewFinding(rows[0]?.r);
  }

  // SMD-3669, SMD-4162, SMD-4192: the agenda (nine arguments, or 129's ten for due), one statement. The scope, the
  // holder and the weights (SMD-4193) ride as JSON text, cast in SQL.
  async agenda(opts: {
    scope?: { source?: string; project?: string; label?: string; keys?: string[] }; holder?: { name: string; agentId?: string }; limit: number;
    includeBlocked: boolean; includeClaimed: boolean; includeProposed: boolean; includeStarted?: boolean; now?: string; timeoutMs?: number;
    order?: AgendaOrder; weights?: Partial<PriorityWeights>;
  }): Promise<AgendaResult> {
    const scope = opts.scope && Object.keys(opts.scope).length ? JSON.stringify(opts.scope) : null;
    const holder = opts.holder ? JSON.stringify({ name: opts.holder.name, agent_id: opts.holder.agentId ?? null }) : null;
    // The priority order is the nine-argument call, so it reads a brain before 129 as before (SMD-4192); due adds
    // the tenth argument, which only 129's agenda takes. One template, the tail a fragment (review pass 2).
    const call = (q: typeof this.sql) => q`
      SELECT agenda((${scope}::text)::jsonb, (${holder}::text)::jsonb, ${opts.limit}::int, ${opts.includeBlocked}::boolean,
                    ${opts.includeClaimed}::boolean, ${opts.includeProposed}::boolean, (${opts.weights === undefined ? null : JSON.stringify(opts.weights)}::text)::jsonb,
                    COALESCE(${opts.now ?? null}::timestamptz, now()), ${opts.includeStarted === true}::boolean${opts.order === "due" ? q`, 'due'::text` : q``}) AS a` as Promise<{ a: unknown }[]>;
    // The order answered is the one asked (review pass 2): a brain answering another would be labelled with it unseen.
    const asked = opts.order ?? "priority";
    const checked = (r: AgendaResult): AgendaResult => {
      if (r.order !== asked) throw new Error(`agenda answered the ${r.order} order where ${asked} was asked`);
      return r;
    };
    if (opts.timeoutMs === undefined) return checked(normaliseAgenda((await call(this.sql))[0]?.a, "agenda"));
    // A deadline (plan_context, SMD-2684): underCeiling's statement timeout, local to the call's own transaction, counted
    // from the call (SMD-5392 review pass 3: plan_context's two agenda calls share one deadline, started together).
    const rows = await this.underCeiling(opts.timeoutMs, call, true);
    return checked(normaliseAgenda(rows[0]?.a, "agenda"));
  }

  // SMD-4596 PR 3, migration 159: the review list, one statement, then its rows' place (below). Each argument is
  // given by name, so the rise age the call leaves out is the function's own default and not a second copy of it here.
  // The weights ride as JSON text.
  async reviewList(opts: { limit: number; riseHours?: number; weights?: Partial<PriorityWeights>; now?: string }): Promise<ReviewListResult> {
    const rows = await this.sql`
      SELECT review_list(p_limit => ${opts.limit}::int,
                         p_weights => (${opts.weights === undefined ? null : JSON.stringify(opts.weights)}::text)::jsonb,
                         p_now => COALESCE(${opts.now ?? null}::timestamptz, now())${opts.riseHours === undefined ? this.sql`` : this.sql`, p_rise_hours => ${opts.riseHours}::numeric`}) AS r` as { r: unknown }[];
    const list = normaliseReviewList(rows[0]?.r, "review_list");
    if (!list.items.length) return list;
    // Each row's place (migration 167, SMD-5193 PR 3): 159 builds its rows by name and carries none, so it is read here,
    // by the rows' claim ids, as list_claims reads it: through the claim's row as jsonb, built once a claim (review
    // pass 2), so a brain before 167 reads null, not a missing column. It runs after review_list, whose own check says
    // which claims table a role may not read. The place is detail beside the list: a read of it that fails leaves each
    // place null and the list stands, as on a brain before 167 (review pass 1: a failure failed the whole list).
    let places: { id: string; worktree: string | null; branch: string | null; session: string | null }[];
    try {
      places = await this.sql`
      SELECT w.id::text AS id, x.j ->> 'worktree' AS worktree, x.j ->> 'branch' AS branch, x.j ->> 'session' AS session
        FROM work_claims w CROSS JOIN LATERAL (SELECT to_jsonb(w) AS j) x
       WHERE w.id = ANY (${this.sql.array(list.items.map((i) => i.id), "TEXT")}::uuid[])` as typeof places;
    } catch (e) {
      console.error(`${readFailedLine("review_list: the claims' place could not be read", e)}; each row's place is null`);
      return list;
    }
    const at = new Map(places.map((p) => [p.id, p]));
    return { ...list, items: list.items.map((i) => ({ ...i, worktree: at.get(i.id)?.worktree ?? null, branch: at.get(i.id)?.branch ?? null, session: at.get(i.id)?.session ?? null })) };
  }

  async logPlanContext(row: QueryPlanContextLog): Promise<void> {
    await this.sql`
      INSERT INTO query_log (kind, tool, agent_id, query, match_count, filter, result_ids, result_scores, arm, result_items, tier)
      VALUES ('plan_context', 'plan_context', ${row.agentId ?? null}::uuid, ${row.query}::text, ${row.matchCount}::int, (${JSON.stringify(row.filter)}::text)::jsonb,
              ${toUuidArray(row.resultIds)}::uuid[], ${toRealArray(row.resultScores)}::real[], ${row.arm}::text,
              (${JSON.stringify(row.items)}::text)::jsonb, ${row.tier ?? null}::text)`;
  }

  async logAgenda(row: QueryAgendaLog): Promise<void> {
    await this.sql`
      INSERT INTO query_log (kind, tool, agent_id, match_count, filter, result_items, tier)
      VALUES ('agenda', 'agenda', ${row.agentId ?? null}::uuid, ${row.matchCount}::int, (${JSON.stringify(row.filter)}::text)::jsonb,
              (${JSON.stringify(row.items)}::text)::jsonb, ${row.tier ?? null}::text)`;
  }

  // SMD-3665 PR 2: 117's writers, the envelope stating the key's scope and the plugin a call came through, and every
  // value a bind parameter. A due time rides as text: 117 reads it (ISO 8601, UTC without an offset).
  async openItem(opts: { text: string; owner?: string; dueAt?: string; originThought?: string; pluginRow?: string; proposed?: boolean; actor?: Actor; scope: "write" | "capture"; plugin?: string }): Promise<ItemAnswer> {
    return itemCall("open_item", () => this.sql`
      SELECT open_item(${opts.text}::text, ${opts.owner ?? null}::text, ${opts.dueAt ?? null}::text, ${opts.originThought ?? null}::uuid,
                       ${opts.pluginRow ?? null}::text, ${opts.proposed === true}::boolean, ${itemEnvelope(opts.actor, opts.scope, opts.plugin)}::jsonb) AS r`);
  }

  async updateItem(opts: { id: string; changes: { text?: string; owner?: string | null; dueAt?: string | null }; actor?: Actor; scope: "write" | "capture"; plugin?: string }): Promise<ItemAnswer> {
    // Only the fields given: a JSON null clears owner or due_at, an absent one keeps it.
    const c = opts.changes;
    const changes = { ...(c.text !== undefined ? { text: c.text } : {}), ...(c.owner !== undefined ? { owner: c.owner } : {}), ...(c.dueAt !== undefined ? { due_at: c.dueAt } : {}) };
    return itemCall("update_item", () => this.sql`
      SELECT update_item(${opts.id}::text, ${changes}::jsonb, ${itemEnvelope(opts.actor, opts.scope, opts.plugin)}::jsonb) AS r`);
  }

  async setItemStatus(opts: { id: string; status: "open" | "done" | "dropped"; reason?: string; actor?: Actor; scope: "write" | "capture"; plugin?: string }): Promise<ItemAnswer> {
    return itemCall("set_item_status", () => this.sql`
      SELECT set_item_status(${opts.id}::text, ${opts.status}::text, ${opts.reason ?? null}::text, ${itemEnvelope(opts.actor, opts.scope, opts.plugin)}::jsonb) AS r`);
  }

  async proposeItemClose(opts: { id: string; status: "done" | "dropped"; evidenceThought?: string; label?: string; reason?: string; actor?: Actor; scope: "write" | "capture"; plugin?: string }): Promise<ItemAnswer> {
    return itemCall("propose_item_close", () => this.sql`
      SELECT propose_item_close(${opts.id}::text, ${opts.status}::text, ${opts.evidenceThought ?? null}::uuid, ${opts.label ?? null}::text, ${opts.reason ?? null}::text,
                                ${itemEnvelope(opts.actor, opts.scope, opts.plugin)}::jsonb) AS r`);
  }

  async decideItemClose(opts: { proposal: string; accept: boolean; reason?: string; actor?: Actor; scope: "write" | "capture"; plugin?: string }): Promise<ItemAnswer> {
    return itemCall("decide_item_close", () => this.sql`
      SELECT decide_item_close(${opts.proposal}::uuid, ${opts.accept}::boolean, ${opts.reason ?? null}::text, ${itemEnvelope(opts.actor, opts.scope, opts.plugin)}::jsonb) AS r`);
  }

  async itemHistory(id: string): Promise<ItemRecord> {
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`SELECT open_item_history(${id}::text) AS r` as Record<string, unknown>[];
    } catch (e) {
      throw itemRefusedOr(e);
    }
    return normaliseItemRecord(rows[0]?.r, "open_item_history");
  }

  async listItems(opts: { statuses: ItemStatus[]; overdue: boolean; originThought?: string; plugin?: string; limit: number }): Promise<{ items: ItemListRow[]; truncated: boolean }> {
    // One more than the limit, so `truncated` is read rather than guessed. Overdue on the read's clock (now()): an
    // open or proposed item due before it. The pending count is the item's closes still waiting on a decision.
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        SELECT ob1_item_json(i) AS j,
               (i.status IN ('open', 'proposed') AND i.due_at < now()) AS overdue,
               (SELECT count(*)::int FROM open_item_close_proposals p WHERE p.item_id = i.item_id AND p.decision IS NULL) AS pending
          FROM open_items i
         WHERE i.status = ANY(${this.sql.array(opts.statuses, "TEXT")}::text[])
           AND (NOT ${opts.overdue}::boolean OR (i.status IN ('open', 'proposed') AND i.due_at < now()))
           AND (${opts.originThought ?? null}::uuid IS NULL OR i.origin_thought_id = ${opts.originThought ?? null}::uuid)
           AND (${opts.plugin ?? null}::text IS NULL OR i.plugin = ${opts.plugin ?? null}::text)
         ORDER BY i.due_at NULLS LAST, i.noted_at DESC, i.item_id
         LIMIT ${opts.limit + 1}::int` as Record<string, unknown>[];
    } catch (e) {
      throw itemRefusedOr(e);
    }
    const items = rows.slice(0, opts.limit).map((r) => ({ ...normaliseOpenItem(r.j, "ob1_item_json"), overdue: r.overdue === true, pendingProposals: Number(r.pending ?? 0) }));
    return { items, truncated: rows.length > opts.limit };
  }

  // SMD-1715 PR 2: 134's writers, the envelope stating the key's scope (a capture's own envelope states none, and 134
  // refuses a writer without write: review pass 4 of PR 1), every value a bind parameter. The finding rides as 134's
  // p_outcome.
  async recordDeliverable(opts: { thought: string; spec: string; checkpoint: string; actor?: Actor }): Promise<DeliverableAnswer> {
    const rows = await this.sql`
      SELECT record_deliverable(${opts.thought}::text, ${opts.spec}::text, ${opts.checkpoint}::text, ${itemEnvelope(opts.actor, "write", undefined)}::jsonb) AS r`;
    return normaliseDeliverableAnswer(rows[0]?.r, "record_deliverable");
  }

  async verifyDeliverable(opts: { thought: string; status: VerifyStatus; method: string; finding: string; actor?: Actor }): Promise<DeliverableAnswer> {
    const rows = await this.sql`
      SELECT verify_deliverable(${opts.thought}::text, ${opts.status}::text, ${opts.method}::text, ${opts.finding}::text,
                                ${itemEnvelope(opts.actor, "write", undefined)}::jsonb) AS r`;
    return normaliseDeliverableAnswer(rows[0]?.r, "verify_deliverable");
  }

  async deliverableHistory(thought: string): Promise<DeliverableRecord> {
    const rows = await this.sql`SELECT deliverable_history(${thought}::text) AS r`;
    return normaliseDeliverableRecord(rows[0]?.r, "deliverable_history");
  }

  // SMD-5000 PR 1b: 174's writers, the envelope stating the write scope (the server's own envelope states a scope for a
  // capture key alone, and 174 refuses any but write, READ_ONLY_KEY: review pass 5 of PR 1a), every value a bind
  // parameter. The read takes no actor.
  async approveTicket(opts: { ticket: string; policy?: string; reasons?: string; titleSha256?: string; descriptionSha256?: string; actor?: Actor }): Promise<ApproveAnswer> {
    return ticketCall("approve_ticket", () => this.sql`
      SELECT approve_ticket(${opts.ticket}::text, ${opts.policy ?? null}::text, ${opts.reasons ?? null}::text, ${opts.titleSha256 ?? null}::text,
                            ${opts.descriptionSha256 ?? null}::text, ${itemEnvelope(opts.actor, "write", undefined)}::jsonb) AS r`, normaliseApproveAnswer, approvalRefused);
  }

  async withdrawTicketApproval(opts: { ticket: string; actor?: Actor }): Promise<WithdrawAnswer> {
    return ticketCall("withdraw_ticket_approval", () => this.sql`
      SELECT withdraw_ticket_approval(${opts.ticket}::text, ${itemEnvelope(opts.actor, "write", undefined)}::jsonb) AS r`, normaliseWithdrawAnswer, approvalRefused);
  }

  async ticketApprovals(opts: { ticket?: string; beforeSeq?: number; includeText?: boolean }): Promise<ApprovalsRead> {
    // SMD-5658: the copy's text, from the row 174's ob1_approval_copy hashed (board-sync's canonical of the issue in
    // thought_sources, the server group's SELECT since 059), in the same statement, so the same snapshot as the
    // hashes: ticket_approvals is STABLE and reads the calling statement's. Read only where the read found a copy,
    // which the CASE settles before the cast is tried, so a copy 174 found not JSON is never cast here. The reader
    // holds the text to the hashes.
    if (opts.ticket !== undefined && opts.includeText) {
      // MATERIALIZED: q.r is read three times, and a STABLE call in a subquery the planner flattens is made once a
      // read. The cursor goes as given, so 174 refuses one with a ticket here too (22023), as on the read without text
      // (review pass 1).
      return ticketCall("ticket_approvals", () => this.sql`
        WITH q AS MATERIALIZED (SELECT ticket_approvals(${opts.ticket}::text, ${opts.beforeSeq ?? null}::bigint) AS r)
        SELECT q.r || jsonb_build_object('copy_text', CASE WHEN q.r->'copy' ? 'title_sha256' THEN (
                 SELECT jsonb_build_object('title', x.j->>'title', 'description', x.j->'description')
                   FROM (SELECT s.canonical::jsonb AS j FROM thought_sources s
                          WHERE s.system = 'linear' AND s.identity = q.r->>'issue'
                            AND s.media_type = 'application/vnd.linear.issue+json') x) END) AS r
          FROM q`, (r, what) => normaliseApprovalsRead(r, what, true), approvalRefused);
    }
    return ticketCall("ticket_approvals", () => this.sql`
      SELECT ticket_approvals(${opts.ticket ?? null}::text, ${opts.beforeSeq ?? null}::bigint) AS r`, normaliseApprovalsRead, approvalRefused);
  }

  // SMD-5001 PR 2: 176's writers, the envelope stating the write scope as 174's do, every value a bind parameter (the
  // sources as JSON text, cast). The read takes no actor.
  async recordTicketText(opts: { ticket: string; sources?: TextSource[]; note?: string; titleSha256?: string; descriptionSha256?: string; actor?: Actor }): Promise<RecordTextAnswer> {
    return ticketCall("record_ticket_text", () => this.sql`
      SELECT record_ticket_text(${opts.ticket}::text, (${opts.sources === undefined ? null : JSON.stringify(opts.sources)}::text)::jsonb, ${opts.note ?? null}::text,
                                ${opts.titleSha256 ?? null}::text, ${opts.descriptionSha256 ?? null}::text, ${itemEnvelope(opts.actor, "write", undefined)}::jsonb) AS r`, normaliseRecordTextAnswer, provenanceRefused);
  }

  async withdrawTicketText(opts: { id: string; actor?: Actor }): Promise<WithdrawTextAnswer> {
    return ticketCall("withdraw_ticket_text", () => this.sql`
      SELECT withdraw_ticket_text(${opts.id}::uuid, ${itemEnvelope(opts.actor, "write", undefined)}::jsonb) AS r`, normaliseWithdrawTextAnswer, provenanceRefused);
  }

  async ticketTextProvenance(opts: { ticket: string; titleSha256?: string; descriptionSha256?: string }): Promise<ProvenanceRead> {
    return ticketCall("ticket_text_provenance", () => this.sql`
      SELECT ticket_text_provenance(${opts.ticket}::text, ${opts.titleSha256 ?? null}::text, ${opts.descriptionSha256 ?? null}::text) AS r`, normaliseProvenanceRead, provenanceRefused);
  }

  async thoughtValidity(ids: string[]): Promise<ValidityAnswer> {
    // The ids as given: thought_validity de-duplicates, caps and keeps their order (149). Each is a UUID already (the
    // operation's schema), so the cast refuses nothing a caller could send.
    const rows = await this.sql`SELECT thought_validity(${this.sql.array(ids, "TEXT")}::uuid[]) AS r`;
    return normaliseValidity(rows[0]?.r, "thought_validity");
  }

  async thoughtVersions(rows: readonly VersionAsk[]): Promise<VersionsRead> {
    // SMD-3900 PR 2: the version as 165's thought_validity reads it, the stored key else the text's and the log's
    // highest seq, so what a hit carries is what revalidate compares. Only for a row whose text (by its SHA-256, as
    // UTF-8) and metadata (as jsonb, a SQL NULL or a JSON null read as {}, as the store's rows read both) are still the
    // read's: the read that returned it and this one are two statements, and a version taken after an edit or a stamp
    // between them would let a client hold, as read, what it never saw.
    const asked = rows.filter((r) => UUID_RE.test(r.id));
    if (asked.length === 0) return { versions: {}, auditUnread: false };
    const ids = this.sql.array(asked.map((r) => r.id.toLowerCase()), "TEXT");
    const texts = this.sql.array(asked.map((r) => new Bun.CryptoHasher("sha256").update(r.content).digest("hex")), "TEXT");
    const metas = this.sql.array(asked.map((r) => JSON.stringify(r.metadata ?? {})), "TEXT");
    const read = (audit: boolean) => audit
      ? this.sql`
        SELECT t.id::text AS id, COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) AS fingerprint,
               (SELECT max(a.seq) FROM thought_audit a WHERE a.thought_id = t.id) AS seq
          FROM unnest(${ids}::uuid[], ${texts}::text[], ${metas}::text[]) AS u(id, text_key, meta)
          JOIN thoughts t ON t.id = u.id
         WHERE encode(sha256(convert_to(t.content, 'UTF8')), 'hex') = u.text_key AND COALESCE(NULLIF(t.metadata, 'null'::jsonb), '{}'::jsonb) = u.meta::jsonb`
      : this.sql`
        SELECT t.id::text AS id, COALESCE(t.content_fingerprint, content_fingerprint_of(t.content)) AS fingerprint, NULL::bigint AS seq
          FROM unnest(${ids}::uuid[], ${texts}::text[], ${metas}::text[]) AS u(id, text_key, meta)
          JOIN thoughts t ON t.id = u.id
         WHERE encode(sha256(convert_to(t.content, 'UTF8')), 'hex') = u.text_key AND COALESCE(NULLIF(t.metadata, 'null'::jsonb), '{}'::jsonb) = u.meta::jsonb`;
    let got: Record<string, unknown>[];
    let auditUnread = false;
    try {
      got = await read(true);
    } catch (e) {
      // A role that may not read the audit log reads the fingerprints alone, as 165 does (its r_audit, by the same
      // privilege). Any other refusal, of thoughts or of content_fingerprint_of, is the caller's to say.
      if (sqlState(e) !== "42501") throw e;
      const [p] = await this.sql`SELECT has_table_privilege('thought_audit', 'SELECT') AS audit`;
      if ((p as { audit?: unknown } | undefined)?.audit !== false) throw e;
      auditUnread = true;
      got = await read(false);
    }
    const versions: VersionsRead["versions"] = {};
    for (const r of got) {
      const seq = r.seq === null || r.seq === undefined ? null : Number(r.seq);
      if (typeof r.fingerprint !== "string" || (seq !== null && !Number.isSafeInteger(seq))) throw new Error(`thoughtVersions: a row of no version's shape for ${String(r.id)}`);
      versions[String(r.id)] = { fingerprint: r.fingerprint, seq };
    }
    return { versions, auditUnread };
  }

  // SMD-3896 PR 2: 173's writer after the thought's write, in a short transaction of its own (recordSupportOn).
  async recordSupport(opts: SupportWriteOpts): Promise<SupportWrite> {
    return recordSupportOn(this.sql, opts);
  }

  async thoughtVersion(id: string): Promise<{ at: string | null; fingerprint: string } | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await this.sql`
      SELECT COALESCE(updated_at, created_at) AS at, COALESCE(content_fingerprint, content_fingerprint_of(content)) AS fingerprint
        FROM thoughts WHERE id = ${id}::uuid` as { at: unknown; fingerprint: unknown }[];
    const r = rows[0];
    if (!r) return null;
    return { at: r.at == null ? null : isoTimestamp(r.at), fingerprint: String(r.fingerprint) };
  }

  // SMD-3895 PR 2: 190's writer after the thought's write (recordUpstreamsOn); the withdrawal with the write scope
  // stated, as 176's writers send it; the read, one statement.
  async recordUpstreams(opts: UpstreamsWriteOpts): Promise<UpstreamsWrite> {
    return recordUpstreamsOn(this.sql, opts);
  }

  async withdrawUpstream(opts: { id: string; reason: "withdrawn" | "unavailable"; actor?: Actor }): Promise<WithdrawUpstreamAnswer> {
    const rows = await this.sql`SELECT withdraw_thought_upstream(${opts.id}::uuid, ${opts.reason}::text, ${itemEnvelope(opts.actor, "write", undefined)}::jsonb) AS r`;
    return normaliseWithdrawUpstream(rows[0]?.r, "withdraw_thought_upstream");
  }

  async upstreamsOf(thought: string): Promise<UpstreamsRead> {
    const rows = await this.sql`SELECT thought_upstreams(${thought}::uuid) AS r`;
    return normaliseUpstreamsRead(rows[0]?.r, "thought_upstreams");
  }

  async supportOf(thought: string, opts: { provenance?: boolean } = {}): Promise<SupportRead> {
    if (opts.provenance) {
      // SMD-3895 PR 3: the sources' provenance in the same statement, one snapshot; a brain before 191 reads without it.
      try {
        const rows = await this.sql`
          SELECT s AS r, thought_provenance(ARRAY(
                   SELECT (e->>'source_id')::uuid FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s->'entries') = 'array' THEN s->'entries' ELSE '[]'::jsonb END) WITH ORDINALITY x(e, n)
                    WHERE e->>'source_id' ~* ${UUID_SHAPE_SQL} ORDER BY n)) AS p
            FROM support_of(${thought}::uuid) s`;
        const read = normaliseSupportOf(rows[0]?.r, "support_of");
        return read.found ? { ...read, provenance: normaliseThoughtProvenance(rows[0]?.p, "thought_provenance") } : read;
      } catch (e) {
        if (!noThoughtProvenance(e)) throw e;
        const read = await this.supportOf(thought);
        return read.found ? { ...read, provenance: null } : read;
      }
    }
    const rows = await this.sql`SELECT support_of(${thought}::uuid) AS r`;
    return normaliseSupportOf(rows[0]?.r, "support_of");
  }

  async supportDependents(source: string, limit: number): Promise<SupportDependent[]> {
    const rows = await this.sql`
      SELECT thought_id::text AS thought_id, origin, relation, set_no, facet_id::text AS facet_id
        FROM support_dependents(${source}::uuid, ${limit}::int)` as Record<string, unknown>[];
    return rows.map((r) => normaliseSupportDependent(r, "support_dependents"));
  }

  // SMD-3897 PR 2: 177's report, one statement; the walk runs again for every page (177's COST).
  // SMD-3895 PR 3: the page's thought rows' provenance in the same statement, one snapshot; a brain before 191 reads
  // without it (provenance null).
  async thoughtImpact(thought: string, opts: { fingerprint: string | null; maxDepth: number; workCap: number; after: string | null; limit: number }): Promise<ImpactRead> {
    let rows;
    let fellBack = false;
    try {
      rows = await this.sql`
        SELECT r, thought_provenance(ARRAY(
                 SELECT (e->>'id')::uuid FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'entries') = 'array' THEN r->'entries' ELSE '[]'::jsonb END) WITH ORDINALITY x(e, n)
                  WHERE e->>'class' = 'thought' AND e->>'id' ~* ${UUID_SHAPE_SQL} ORDER BY n)) AS p
          FROM thought_impact(${thought}::uuid, ${opts.fingerprint}::text, ${opts.maxDepth}::int, ${opts.workCap}::int, ${opts.after}::text, ${opts.limit}::int) r`;
    } catch (e) {
      if (!noThoughtProvenance(e)) throw e;
      fellBack = true;
      rows = await this.sql`
        SELECT thought_impact(${thought}::uuid, ${opts.fingerprint}::text, ${opts.maxDepth}::int, ${opts.workCap}::int, ${opts.after}::text, ${opts.limit}::int) AS r`;
    }
    const read = normaliseImpact(rows[0]?.r);
    return read.found ? { ...read, provenance: fellBack ? null : normaliseThoughtProvenance(rows[0]?.p, "thought_provenance") } : read;
  }

  async derivedFromOf(id: string): Promise<string[] | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await this.sql`SELECT derived_from FROM thoughts WHERE id = ${id}::uuid` as { derived_from: unknown }[];
    const d = rows[0]?.derived_from;
    return Array.isArray(d) ? d.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()) : null;
  }

  async reviewProposal(opts: { id: string; decision: "accept" | "reject"; note?: string; direction?: "newer" | "older"; force?: boolean; actor?: Actor }): Promise<ReviewResult> {
    // SMD-3338: one transaction, under 029's lock — the CLI's own decision
    // (proposal-review.ts). The audit rows name the actor as its envelope does.
    return reviewProposal(this.sql, { id: opts.id, decision: opts.decision, note: opts.note ?? null, direction: opts.direction ?? null, force: opts.force === true, actor: actorPayload(opts.actor), actorName: opts.actor?.name ?? "" });
  }

  async reviewSettledPart(opts: { id: string; decision: "accept" | "reject"; note?: string; force?: boolean; was: PartStatus; wasAt?: string; actor?: Actor }): Promise<PartReviewResult> {
    // SMD-4446 PR 3b-2: 171's decision and the reviewer it stamps, in one transaction (part-review.ts). The row names
    // the actor as its envelope does, and 171 refuses a decision whose envelope names nobody.
    return reviewPart(this.sql, { id: opts.id, decision: opts.decision, note: opts.note ?? null, force: opts.force === true, was: opts.was, wasAt: opts.wasAt ?? null, actor: actorPayload(opts.actor) });
  }

  async resolveAgent(opts: { keyHash: string; label: string; scope?: string }): Promise<AgentResolution> {
    // Each lock wait capped (RESOLVE_LOCK_TIMEOUT_MS), so a lookup of a locked
    // registry holds its connection for the cap, not for the lock; the timeout
    // raises 55P03 and agents.ts retries, then answers the key as busy. One
    // statement, no BEGIN, so a pooler in statement mode passes it (one that
    // carries Bun's prepared statements — PgBouncer 1.21+ with
    // max_prepared_statements set): the materialised CTE sets the ceiling (a
    // stricter setting kept) before resolve_agent — volatile, so evaluated per
    // row of it — plans its reads, and lock_timeout is read as each wait
    // begins. One row whatever pg_settings holds (the scalar subquery; NULL is
    // the cap), so resolve_agent always runs. set_config's `true` ends it with
    // the statement's implicit transaction; the pooled connection keeps its own.
    const rows = await this.sql`
      WITH cap AS MATERIALIZED (
        SELECT set_config('lock_timeout', (CASE WHEN s.lt IS NULL OR s.lt = 0 OR s.lt > ${RESOLVE_LOCK_TIMEOUT_MS}::int THEN ${RESOLVE_LOCK_TIMEOUT_MS}::int ELSE s.lt END)::text, true)
          FROM (SELECT (SELECT setting::int FROM pg_settings WHERE name = 'lock_timeout') AS lt) s)
      SELECT resolve_agent(${opts.keyHash}::text, ${opts.label}::text, ${opts.scope ?? null}::text) AS r FROM cap`;
    return normaliseAgentResolution(rows[0]?.r);
  }

  async revokedKeys(keyHashes: readonly string[]): Promise<string[]> {
    if (keyHashes.length === 0) return [];
    // A plain read of the table, which writes nothing (SMD-4493). Its one lock wait is the table's own, taken as the
    // statement is planned, before any of it runs: so the cap (RESOLVE_LOCK_TIMEOUT_MS, a stricter setting kept) is
    // set by a statement of its own, and the two share a transaction. A migration holding the table ends the read at
    // the cap with 55P03, and the read is no answer. A transaction, so not for a pooler in statement mode, which
    // resolveAgent's one statement passes: behind one this read never answers, and nothing is ended on its word.
    return await this.sql.begin(async (tx) => {
      await tx`SELECT set_config('lock_timeout', (CASE WHEN s.lt = 0 OR s.lt > ${RESOLVE_LOCK_TIMEOUT_MS}::int THEN ${RESOLVE_LOCK_TIMEOUT_MS}::int ELSE s.lt END)::text, true)
                 FROM (SELECT setting::int AS lt FROM pg_settings WHERE name = 'lock_timeout') s`;
      const rows = await tx`SELECT key_hash FROM ob1_agent_keys WHERE key_hash = ANY(${this.sql.array([...keyHashes], "TEXT")}::text[]) AND revoked_at IS NOT NULL`;
      return rows.map((r: Record<string, unknown>) => String(r.key_hash));
    }) as string[];
  }

  async latestListenOrders(names: readonly string[]): Promise<LatestListenOrder[]> {
    const distinct = [...new Set(names)];
    if (distinct.length === 0) return [];
    // A plain read of 160's table, by name exactly. It runs at every pass of every MCP server, in the answer that
    // carries the revocations, so it must not hold that answer: capListenOrdersRead caps its lock wait and its
    // statements, each ending the read with an error, which is no order. One probe of the index a name, for the
    // name's newest order by the database's clock, ties by id: every order is kept, and a read that visited all of a
    // name's would grow with its history (review pass 2: for 256 names of 100 orders it read 25,600 index entries on
    // PGlite; the suite's Postgres scans the table for it). Its age is by that clock too, as its row is read, and
    // never below nought.
    return await this.sql.begin(async (tx) => {
      await capListenOrdersRead(tx);
      const rows = await tx`SELECT n.name, o.id, o.ordered_at, GREATEST(0, extract(epoch FROM clock_timestamp() - o.ordered_at))::float8 AS age_seconds
                              FROM unnest(${this.sql.array(distinct, "TEXT")}::text[]) AS n(name)
                             CROSS JOIN LATERAL (SELECT l.id, l.ordered_at FROM listen_stream_orders l WHERE l.name = n.name ORDER BY l.ordered_at DESC, l.id LIMIT 1) o`;
      return rows.map((r: Record<string, unknown>) => ({ name: String(r.name), id: String(r.id), orderedAt: isoTimestamp(r.ordered_at), ageSeconds: Number(r.age_seconds) }));
    }) as LatestListenOrder[];
  }

  // Runs (SMD-5501; migration 180). An id and a handle arrive as 32 lower-case hex digits (core/runs.ts checks them)
  // and reach the tables through decode(…, 'hex'), a digest as sha256 of the bytes, as 180's CHECK reads it. Each
  // transaction is READ COMMITTED by name: 180's guards refuse an input's write and a close under a stricter one.

  async openRun(run: RunOpen): Promise<RunOpened> {
    // The run's row, then its input's, in one transaction: the input's guard needs the run open and inside its
    // deadline, and no run is ever open without its input.
    const deadline = await this.sql.begin("isolation level read committed", async (tx) => {
      const [r] = await tx`
        INSERT INTO coordinator_runs (id_sha256, caller_name, caller_scope, caller_key_sha256, caller_agent_id, caller_act_name, caller_act_agent_id,
                                      plugin, declaration_kind, declaration, bound, class, deadline)
        VALUES (sha256(decode(${run.runId}::text, 'hex')), ${run.caller.name}::text, ${run.caller.scope}::text, ${run.caller.keyHash}::text,
                ${run.caller.agentId}::uuid, ${run.caller.actName}::text, ${run.caller.actAgentId}::uuid,
                ${run.plugin}::text, ${run.declarationKind}::text, ${run.declaration}::text, ${run.bound}::text, ${run.class}::text,
                clock_timestamp() + make_interval(secs => ${run.deadlineSeconds}::float8))
        RETURNING deadline`;
      // The input kept as its JSON text, in a jsonb string, so any input a handler takes is kept whole (review pass 3):
      // jsonb refuses a NUL and a lone surrogate in a value (22P05), which the input's JSON text holds as plain-ASCII
      // escapes. Cast through text: a string bound straight to jsonb is sent as a JSON string of its own.
      await tx`
        INSERT INTO coordinator_run_inputs (run_sha256, run_id, input, handle_sha256)
        VALUES (sha256(decode(${run.runId}::text, 'hex')), decode(${run.runId}::text, 'hex'), ${JSON.stringify(JSON.stringify(run.input))}::text::jsonb, sha256(decode(${run.handle}::text, 'hex')))`;
      return r.deadline;
    });
    return { deadline: isoTimestamp(deadline) };
  }

  async fetchRunInput(handle: string, runKeyHash: string, callerStands: (caller: RunCaller) => boolean = () => true): Promise<RunFetch> {
    // The input's row first, FOR UPDATE, as a close takes it (180's lock order: the input's row, then the run's); its
    // guard takes the run's row FOR SHARE as the spend is written, and on a run's first spend 180's AFTER trigger
    // updates the run's row (fetched_at), which waits for any call held on it. Every refusal is decided before the
    // spend, so a refused fetch spends nothing: the key's plugin before anything else of the run.
    try {
      return await this.fetchRunInputOnce(handle, runKeyHash, callerStands);
    } catch (e) {
      // The deadline passed between the read below and the spend's guards (the input's, or the run's as the first
      // spend stamps it): refused as a moment later, the transaction rolled back and nothing spent (SMD-5501 PR 2's
      // review pass 1). The input's row is locked from the read on, so no close came between, and the run is open.
      if (pastDeadlineRefusal(e)) return { status: "past_deadline" };
      throw e;
    }
  }

  private async fetchRunInputOnce(handle: string, runKeyHash: string, callerStands: (caller: RunCaller) => boolean): Promise<RunFetch> {
    return await this.sql.begin("isolation level read committed", async (tx) => {
      const [r] = await tx`
        SELECT i.run_sha256, encode(i.run_id, 'hex') AS run_id, i.input::text AS input, i.handle_spent_at IS NOT NULL AS spent, i.handles_made,
               r.plugin, r.caller_name, r.caller_key_sha256, r.bound, r.deadline > clock_timestamp() AS within,
               (r.caller_key_sha256 IS NOT NULL AND EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.key_hash = r.caller_key_sha256 AND k.revoked_at IS NOT NULL)) AS caller_revoked,
               (SELECT a.metadata->>'plugin' FROM ob1_agent_keys k JOIN ob1_agents a ON a.canonical_agent_id = k.canonical_agent_id WHERE k.key_hash = ${runKeyHash}::text) AS key_plugin
          FROM coordinator_run_inputs i JOIN coordinator_runs r ON r.id_sha256 = i.run_sha256
         WHERE i.handle_sha256 = sha256(decode(${handle}::text, 'hex'))
           FOR UPDATE OF i`;
      if (!r) return { status: "no_handle" } as const;
      if (r.key_plugin == null) return { status: "key_no_plugin" } as const;
      if (r.key_plugin !== r.plugin) return { status: "wrong_plugin" } as const;
      if (r.spent === true) return { status: "spent" } as const;
      if (r.within !== true) return { status: "past_deadline" } as const;
      if (r.caller_revoked === true) return { status: "caller_revoked" } as const;
      if (!callerStands({ callerName: String(r.caller_name), callerKeyHash: r.caller_key_sha256 == null ? null : String(r.caller_key_sha256), bound: r.bound as RunScope })) return { status: "caller_revoked" } as const;
      await tx`UPDATE coordinator_run_inputs SET handle_spent_at = clock_timestamp() WHERE run_sha256 = ${r.run_sha256}`;
      // The jsonb string openRun wrote, then the input's JSON text it holds.
      return { status: "ok", runId: String(r.run_id), execution: Number(r.handles_made), input: JSON.parse(JSON.parse(String(r.input)) as string) } as const;
    }) as RunFetch;
  }

  async runStanding(runId: string, runKeyHash: string): Promise<RunStanding | null> {
    const rows = await this.sql.unsafe(RUN_STANDING_SQL, [runId, runKeyHash]);
    return rows[0] ? runStandingOf(rows[0]) : null;
  }

  async withRunHeld<T>(runId: string, runKeyHash: string, fn: (standing: RunStanding | null) => Promise<T>): Promise<T> {
    // A pool of its own, as large as the store's: a call held here makes its writes through the store's pool, so
    // were the hold one of its connections, a burst of held calls as large as the pool would wait for connections
    // they hold themselves, with nothing to end it. Past this pool's size a held call queues for a connection here.
    // The transaction sits idle while `fn` runs, so a role's idle_in_transaction_session_timeout is set off for it
    // alone. A hold whose session ends some other way (a dropped connection, a terminated backend) rejects here while
    // `fn` runs on: its writes go through the store's pool and may commit, after a close the hold no longer kept
    // waiting. The REST core answers such a call RUN_HOLD_LOST, no retry (review pass 1).
    this.runSql ??= new SQL({ url: this.url, max: this.poolMax });
    return await this.runSql.begin("isolation level read committed", async (tx) => {
      await tx`SET LOCAL idle_in_transaction_session_timeout = 0`;
      // The lock first, by a statement of its own, then the run read by another (review pass 3). Under READ COMMITTED
      // a statement that waited on a row's lock re-reads that row, but the other rows of its join come from the
      // snapshot it began with: one statement locking the run's row would read the input row's count of handles
      // stale, so an execution a newer handle ended, made while this call waited, would pass. A statement after the
      // lock takes a snapshot of its own, which sees every change committed before the lock was granted.
      const locked = await tx`SELECT 1 FROM coordinator_runs WHERE id_sha256 = sha256(decode(${runId}::text, 'hex')) FOR SHARE`;
      const rows = locked.length ? await tx.unsafe(RUN_STANDING_SQL, [runId, runKeyHash]) : [];
      return await fn(rows[0] ? runStandingOf(rows[0]) : null);
    }) as T;
  }

  /**
   * `fn` in a READ COMMITTED transaction with a run's rows locked as a close locks them: the input's row, then the
   * run's (180's lock order, which a fetch's spend keeps too, so the two never deadlock), each FOR UPDATE by a
   * statement of its own. The run's row FOR UPDATE waits for every call held on it (withRunHeld's FOR SHARE) and for
   * a fetch's first spend. The two locks together are given `waitMs` from this call's start, the time it queued for
   * one of `pool`'s connections included, by a statement timeout on each lock's statement: a lock timeout would bound
   * each lock's wait apart, and each holder of a shared row lock apart again. Past it the answer is `held`, nothing
   * changed; a call whose wait was spent in the queue still gets RUN_LOCK_FLOOR_MS a lock (or its whole wait, where
   * that is less), so one whose run nothing holds goes through. A role's own statement timeout or lock timeout, where
   * nearer, ends the wait the same way. `pool` is the run-end pool, or for the sweep's close the leader locks'
   * connection (sweepClient). With both rows locked the run is read by a third statement, whose snapshot holds
   * whatever committed before the locks were granted: one statement that locked and read would evaluate
   * `deadline > clock_timestamp()` and read the other table's row before its wait. `run` is null for a digest that
   * names no run. A share lock asked for after this one began to wait is granted at once, not queued behind it
   * (measured on PostgreSQL 16.15), so calls that keep arriving can keep a close waiting to its bound; a close asked
   * again finds them refused once the run is past its deadline or its execution superseded.
   */
  private async withRunLocked<T>(runDigest: string, waitMs: number, fn: (tx: RunTx, run: LockedRun | null) => Promise<T>, pool?: SQL): Promise<T | { status: "held" }> {
    if (!(Number.isInteger(waitMs) && waitMs >= 1)) throw new Error(`a run's rows are locked with a wait of at least 1 ms, a whole number, not ${waitMs}: 0 would wait without end`);
    const on = pool ?? (this.runEndSql ??= new SQL({ url: this.url, max: RUN_END_POOL_SIZE }));
    const began = performance.now();
    // Whether the transaction is still taking its locks, their timeouts' settings among its statements: a timeout
    // there is the wait's end, and one after it, the role's own cutting the write, a fault.
    let locking = false;
    try {
      return await on.begin("isolation level read committed", async (sqlTx) => {
        const tx = sqlTx as unknown as RunTx;
        // The role's own statement timeout, in milliseconds (0 for none): kept where it is nearer, and put back once the locks are held.
        const [own] = await tx`SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'`;
        const ownMs = Number(own.ms);
        const lock = async (take: () => Promise<unknown>) => {
          const left = Math.max(Math.min(RUN_LOCK_FLOOR_MS, waitMs), Math.ceil(waitMs - (performance.now() - began)));
          // For this transaction alone (the third argument): a session's setting would outlive the commit on a pooled connection.
          await tx`SELECT set_config('statement_timeout', ${String(ownMs > 0 ? Math.min(ownMs, left) : left)}::text, true)`;
          await take();
        };
        locking = true;
        await lock(() => tx`SELECT 1 FROM coordinator_run_inputs WHERE run_sha256 = decode(${runDigest}::text, 'hex') FOR UPDATE`);
        await lock(() => tx`SELECT 1 FROM coordinator_runs WHERE id_sha256 = decode(${runDigest}::text, 'hex') FOR UPDATE`);
        await tx`SELECT set_config('statement_timeout', ${String(ownMs)}::text, true)`;
        locking = false;
        const [r] = await tx`
          SELECT r.state, r.deadline > clock_timestamp() AS within, r.fetched_at IS NOT NULL AS fetched, r.failure_node,
                 i.run_sha256 IS NOT NULL AS has_input, i.handle_spent_at IS NOT NULL AS spent, i.handles_made
            FROM coordinator_runs r LEFT JOIN coordinator_run_inputs i ON i.run_sha256 = r.id_sha256
           WHERE r.id_sha256 = decode(${runDigest}::text, 'hex')`;
        return await fn(tx, r ? {
          state: r.state as LockedRun["state"], within: r.within === true, fetched: r.fetched === true, failureNode: r.failure_node == null ? null : String(r.failure_node),
          hasInput: r.has_input === true, spent: r.spent === true, handlesMade: r.handles_made == null ? null : Number(r.handles_made),
        } : null);
      }) as T;
    } catch (e) {
      // The wait for the run's rows passed its bound: a statement of the lock phase cancelled (query_canceled), or a
      // role's own lock timeout met first (lock_not_available). The transaction is rolled back, nothing written.
      if (locking && (sqlState(e) === "57014" || sqlState(e) === "55P03")) return { status: "held" };
      throw e;
    }
  }

  /**
   * The close itself, on rows withRunLocked holds: `closed_at` by the clock now, after the wait for those locks, so
   * no call accepted for the run committed later than it. `unavailable` says nothing ran, which a spent handle
   * denies (row 16's first invariant), so such a run closes `outcome_unknown`; the node's name is kept only by the
   * states 180's CHECK lets hold one.
   */
  private async closeLocked(tx: RunTx, runDigest: string, run: LockedRun, close: Omit<RunClose, "waitMs" | "pastDeadline">): Promise<{ state: RunEndState; closedAt: string }> {
    const state: RunEndState = close.state === "unavailable" && run.fetched ? "outcome_unknown" : close.state;
    const node = state === "failed" || state === "outcome_unknown" ? close.failureNode ?? null : null;
    const [r] = await tx`
      UPDATE coordinator_runs
         SET state = ${state}::text, closed_at = clock_timestamp(),
             ended_at = CASE WHEN ${close.ended === true}::boolean THEN clock_timestamp() ELSE ended_at END,
             failure_code = ${close.failureCode ?? null}::text, failure_node = ${node}::text
       WHERE id_sha256 = decode(${runDigest}::text, 'hex')
   RETURNING closed_at`;
    return { state, closedAt: isoTimestamp(r.closed_at) };
  }

  async closeRun(runDigest: string, close: RunClose): Promise<RunClosed> {
    return await this.withRunLocked<RunClosed>(runDigest, close.waitMs, async (tx, run) => {
      if (!run) return { status: "no_run" };
      if (run.state !== "open") return { status: "already", state: run.state };
      if (close.pastDeadline && run.within) return { status: "not_due" };
      return { status: "closed", ...(await this.closeLocked(tx, runDigest, run, close)), fetched: run.fetched };
    }, close.pastDeadline ? this.sweepClient() : undefined); // the sweep's close, on the leader locks' connection
  }

  async newRunHandle(runDigest: string, handle: string, opts: { whenSpent: "replace" | "refuse"; waitMs: number }): Promise<RunHandleMade> {
    try {
      return await this.newRunHandleLocked(runDigest, handle, opts);
    } catch (e) {
      // The deadline passed between this transaction's read of the run and the input's guard: no handle, as a moment later.
      if (pastDeadlineRefusal(e)) return { status: "past_deadline" };
      throw e;
    }
  }

  private async newRunHandleLocked(runDigest: string, handle: string, opts: { whenSpent: "replace" | "refuse"; waitMs: number }): Promise<RunHandleMade> {
    return await this.withRunLocked<RunHandleMade>(runDigest, opts.waitMs, async (tx, run) => {
      if (!run) return { status: "no_run" };
      if (run.state !== "open") return { status: "closed" };
      if (!run.hasInput) throw new Error("an open run holds no input row, which openRun writes with it: nothing to keep a handle in");
      if (!run.within) return { status: "past_deadline" };
      if (run.spent && opts.whenSpent === "refuse") return { status: "spent" };
      // 180's guard takes this as a replacement: a new digest, live, made now, the count one more. The run's row is
      // held FOR UPDATE above, so no call of the execution this ends is in flight as it commits.
      const [r] = await tx`
        UPDATE coordinator_run_inputs
           SET handle_sha256 = sha256(decode(${handle}::text, 'hex')), handle_made_at = clock_timestamp(), handle_spent_at = NULL, handles_made = handles_made + 1
         WHERE run_sha256 = decode(${runDigest}::text, 'hex')
     RETURNING handles_made`;
      return { status: "ok", execution: Number(r.handles_made), spentBefore: run.spent };
    });
  }

  async recordRunEnd(runDigest: string, opts: { node: string | null; pastDeadlineCode: string; waitMs: number }): Promise<RunEndRecorded> {
    const began = performance.now();
    try {
      return await this.recordRunEndLocked(runDigest, opts);
    } catch (e) {
      // The deadline passed between this transaction's read of the run, open inside it, and the run's guard. Asked
      // again the run is read past its deadline, and the end goes in its close; once, since a deadline passes once,
      // and with what is left of the wait, so the two together keep to it.
      if (!pastDeadlineRefusal(e)) throw e;
      return await this.recordRunEndLocked(runDigest, { ...opts, waitMs: Math.max(1, Math.ceil(opts.waitMs - (performance.now() - began))) });
    }
  }

  private async recordRunEndLocked(runDigest: string, opts: { node: string | null; pastDeadlineCode: string; waitMs: number }): Promise<RunEndRecorded> {
    return await this.withRunLocked<RunEndRecorded>(runDigest, opts.waitMs, async (tx, run) => {
      if (!run) return { status: "no_run" };
      if (run.state === "open" && !run.within) {
        // 180 lets an open run past its deadline only be closed, so the end goes in the close the sweep would make.
        const { state } = await this.closeLocked(tx, runDigest, run, { state: "unavailable", failureCode: opts.pastDeadlineCode, failureNode: opts.node, ended: true });
        return { status: "recorded", state, closed: true, nodeKept: opts.node !== null && state === "outcome_unknown" };
      }
      if (run.state === "open") {
        // An open run's row holds no node's name (180's CHECK): it goes with the close, or in a report after it.
        await tx`UPDATE coordinator_runs SET ended_at = clock_timestamp() WHERE id_sha256 = decode(${runDigest}::text, 'hex')`;
        return { status: "recorded", state: "open", closed: false, nodeKept: false };
      }
      // Closed: the end moves forward, and the node's name is set once, where the state takes one. Nothing else changes.
      const keep = opts.node !== null && run.failureNode === null && (run.state === "failed" || run.state === "outcome_unknown");
      await tx`UPDATE coordinator_runs SET ended_at = clock_timestamp(), failure_node = ${keep ? opts.node : run.failureNode}::text WHERE id_sha256 = decode(${runDigest}::text, 'hex')`;
      return { status: "recorded", state: run.state, closed: false, nodeKept: keep };
    });
  }

  async runsGrants(): Promise<{ absent: boolean; close: boolean; prune: boolean }> {
    // Each table by its oid, which is null where the table is not there: has_table_privilege answers null of a null
    // oid, where it raises for a name that names nothing, and a null is no privilege.
    const [r] = await this.sweepClient()`
      SELECT t.runs IS NULL OR t.inputs IS NULL AS absent,
             COALESCE(has_table_privilege(t.runs, 'SELECT') AND has_table_privilege(t.runs, 'UPDATE')
                      AND has_table_privilege(t.inputs, 'SELECT') AND has_table_privilege(t.inputs, 'UPDATE') AND has_table_privilege(t.inputs, 'DELETE'), false) AS can_close,
             COALESCE(has_table_privilege(t.runs, 'SELECT') AND has_table_privilege(t.runs, 'DELETE'), false) AS can_prune
        FROM (SELECT to_regclass('public.coordinator_runs') AS runs, to_regclass('public.coordinator_run_inputs') AS inputs) t`;
    return { absent: r.absent === true, close: r.can_close === true, prune: r.can_prune === true };
  }

  async runsPastDeadline(limit: number): Promise<string[]> {
    // 180's partial index on the open runs' deadlines. The clock's time, not the transaction's: 180 reads a deadline so.
    const rows = await this.sweepClient()`SELECT encode(id_sha256, 'hex') AS digest FROM coordinator_runs WHERE state = 'open' AND deadline < clock_timestamp() ORDER BY deadline LIMIT ${limit}::int`;
    return rows.map((r: Record<string, unknown>) => String(r.digest));
  }

  async pruneRuns(days: number): Promise<number> {
    const [r] = await this.sweepClient()`SELECT prune_coordinator_runs(${days}::int) AS n`;
    return Number(r.n);
  }

  async captureActorOf(id: string): Promise<{ actorName: string | null; agentId: string | null } | null> {
    if (!UUID_RE.test(id)) return null;
    // The FIRST capture row: a re-capture of the same text by another key
    // writes no new row (035), and an update is not a capture.
    const rows = await this.sql`
      SELECT actor_name, canonical_agent_id::text AS agent_id FROM thought_audit
      WHERE thought_id = ${id}::uuid AND action = 'capture' ORDER BY created_at ASC, id ASC LIMIT 1`; // id is a uuid (008): the tiebreak is stable, not chronological — a thought has one capture row by construction (035), so the tie is theory
    const r = rows[0] as { actor_name?: string | null; agent_id?: string | null } | undefined;
    return r ? { actorName: r.actor_name ?? null, agentId: r.agent_id ?? null } : null;
  }

  async takenFromCapturer(id: string): Promise<boolean> {
    if (!UUID_RE.test(id)) return true;
    const rows = await this.sql`SELECT ob1_thought_taken(${id}::uuid) AS taken`;
    return (rows[0] as { taken?: boolean } | undefined)?.taken !== false;
  }

  async trustCeiling(agentId: string | null, name: string, declared: string | null): Promise<string | null> {
    const [r] = await this.sql`SELECT ob1_trust_ceiling(ob1_registry_kind(${agentId}::uuid, ${name}::text), ${declared}::text) AS t` as { t: unknown }[];
    return typeof r?.t === "string" ? r.t : null;
  }

  async registryKind(agentId: string): Promise<string | null> {
    if (!UUID_RE.test(agentId)) return null;
    const [r] = await this.sql`SELECT ob1_registry_kind(${agentId}::uuid, NULL) AS k` as { k: unknown }[];
    return typeof r?.k === "string" ? r.k : null;
  }

  async existingIds(ids: string[]): Promise<Set<string>> {
    const valid = idList(ids);
    if (valid.length === 0) return new Set();
    const rows = await this.sql`SELECT id::text AS id FROM thoughts WHERE id = ANY(${this.sql.array(valid, "TEXT")}::uuid[])`;
    return new Set((rows as { id: string }[]).map((r) => String(r.id).toLowerCase()));
  }

  async thoughtsNamed(names: string[]): Promise<Map<string, string>> {
    const valid = idList(names);
    if (valid.length === 0) return new Map();
    // The id first: a thought a refresh copied has its source's id, and a key
    // equal to it names that thought. The key's arm reads 112's partial
    // unique index (an equality implies its IS NOT NULL predicate).
    const rows = await this.sql`
      SELECT n.name, COALESCE(
        (SELECT t.id::text FROM thoughts t WHERE t.id = n.name::uuid),
        (SELECT t.id::text FROM thoughts t WHERE t.metadata->>'client_key' = n.name)) AS id
      FROM unnest(${this.sql.array(valid, "TEXT")}::text[]) AS n(name)`;
    const named = new Map<string, string>();
    for (const r of rows as { name: string; id: string | null }[]) if (r.id) named.set(r.name, String(r.id).toLowerCase());
    return named;
  }

  async keyAtText(content: string): Promise<{ id: string; clientKey: string | null } | null> {
    const rows = await this.sql`
      SELECT id::text AS id, metadata->>'client_key' AS client_key FROM thoughts
      WHERE content_fingerprint = content_fingerprint_of(${content}::text) LIMIT 1`;
    const r = rows[0] as { id: string; client_key: string | null } | undefined;
    return r ? { id: String(r.id).toLowerCase(), clientKey: r.client_key ?? null } : null;
  }

  async traceProvenance(opts: { id: string; maxDepth?: number; nodeCap?: number }): Promise<ProvenanceNode[]> {
    if (!UUID_RE.test(opts.id)) return [];
    // Migration 025. NULLs pass the function's own defaults (and its clamps).
    const rows = await this.sql`
      SELECT thought_id, depth, parent_id, content, type, source_type, derivation_method, created_at, cycle
      FROM trace_provenance(${opts.id}::uuid, ${opts.maxDepth ?? null}::int, ${opts.nodeCap ?? null}::int)`;
    return rows.map(normaliseProvenanceNode);
  }

  async findDerivatives(opts: { id: string; limit?: number }): Promise<Derivative[]> {
    if (!UUID_RE.test(opts.id)) return [];
    const rows = await this.sql`
      SELECT id, content, type, source_type, derivation_method, created_at
      FROM find_derivatives(${opts.id}::uuid, ${opts.limit ?? null}::int)`;
    return rows.map(normaliseDerivative);
  }

  async listSupersessionProposals(opts: { status?: SupersessionProposal["status"] | null; limit?: number; lineage?: boolean; judgeKey?: string; after?: ProposalPosition }): Promise<ProposalPage> {
    // Migration 029, under 110's seven-argument form. NULL status lists every
    // state, NULL lineage every pair, NULL judge key every pass, a NULL cursor
    // from the top; the function caps the limit after the selection. Seven
    // arguments, always: 029, 070 or 109 re-applied by hand lands its form
    // beside 110's, and a call both forms take (under three arguments beside
    // 029's, four beside 070's, five beside 109's) is then ambiguous (not
    // unique) and fails; seven resolve (preflight's lineage check names the
    // leftover). Its columns by name, never `*`: a migration that adds one to
    // the function leaves this statement's result type as it was, so the
    // connection's prepared plan is re-planned rather than failing 0A000
    // ("cached plan must not change result type") until the server restarts
    // (SMD-3302). The writers' read and thought_changes' name theirs too.
    const a = opts.after;
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        SELECT id, status, verdict, confidence, reason, similarity, judge_key, judged_at, reviewed_at, review_note, superseding_id,
               older_id, older_content, older_created_at, newer_id, newer_content, newer_created_at, older_edited, newer_edited,
               lineage, page_key, remaining
          FROM list_supersession_proposals(${opts.status === undefined ? "pending" : opts.status}::text, ${opts.limit ?? null}::int, ${opts.lineage ?? null}::boolean, ${opts.judgeKey ?? null}::text,
                                           ${a?.confidence ?? null}::numeric, ${a?.judgedAt ?? null}::timestamptz, ${a?.id ?? null}::uuid)`;
    } catch (e) {
      // list_thoughts' rule (SMD-2995): a time cast that failed is read alone, and only a cursor time Postgres cannot
      // read is the caller's, refused; anything else is the store's fault.
      if (!a || !timeCastFailed(e)) throw e;
      const unread = await this.sql`SELECT ${a.judgedAt}::timestamptz`.then(() => false, (p: unknown) => (timeCastFailed(p) ? true : Promise.reject(p)));
      if (unread) throw new ListCursorRefused();
      throw e;
    }
    // 110: each row's page_key is its place for the next call; remaining counts the selection from this page's first
    // on, so what follows the page is that less the rows listed. Read off the listing as it came back, before a row
    // the writers' read drops (a proposal gone in between): the cursor and the count are the listing's.
    const remaining = rows.length ? Math.max(0, Number(rows[0].remaining) - rows.length) : 0;
    const lastKey = remaining > 0 ? JSON.parse(String(rows[rows.length - 1].page_key)) as string[] : null;
    const next: ProposalPosition | null = lastKey ? { confidence: lastKey[0], judgedAt: lastKey[1], id: lastKey[2] } : null;
    // 094 (SMD-2707): each side's writer, by the page's ids. A brain short of
    // 094 has no such function: the page goes out without writers, and the
    // reply says so.
    let writers: Record<string, unknown>[] = [];
    let read = false;
    if (rows.length) {
      try {
        writers = await this.sql`
          SELECT id, older_actor_name, older_actor_kind, older_trust, older_capture_only, older_superseded_by, older_lapses, older_takes,
                 newer_actor_name, newer_actor_kind, newer_trust, newer_capture_only, newer_superseded_by, newer_lapses, newer_takes,
                 same_capturer
            FROM list_proposal_writers(${this.sql.array(rows.map((r: Record<string, unknown>) => String(r.id)), "UUID")}::uuid[])`;
        read = true;
      } catch (e) {
        if (!WRITERS_MISSING.test((e as Error).message)) throw e;
      }
    }
    // SMD-3338: who decided each accepted or rejected row (114's columns, SMD-2608), by the page's ids as the writers
    // are — the listing (110) is not widened, since 110 re-applied after a wider form fails. Probed, not caught: a
    // brain short of 114 lists its rows as before, the page saying it read none.
    const proposals = withWriters(rows, writers, read).map(normaliseProposal);
    const decided = proposals.filter((p) => p.status === "accepted" || p.status === "rejected").map((p) => p.id);
    const reviewers = await reviewersOf(this.sql, decided);
    // A decided row that records none (a raw call, or a decision before 114 that wrote no pointer) reads null, as an
    // undecided one does: `reviewer` null is "none recorded" to a client (review pass 1 of PR 2).
    if (reviewers !== "no-114") {
      for (const p of proposals) {
        const r = reviewers.get(p.id);
        // A name that shows nothing is none, as the reply reads it (pass 2: an empty one; SMD-4446 PR 3a-1's review
        // pass 6: any that shows nothing, by the question the reply's nameShown asks, one-line.ts's, so the value
        // names nobody exactly where the text does, and gives no name where the text prints none, as the settled
        // parts' row does). The agent's id stays out (pass 3, ListedReviewer).
        const name = r && r.name !== null && visibleIn(r.name) ? r.name : null;
        p.reviewer = r && (name !== null || r.agentId) ? { name, agentRecorded: r.agentId !== null, kind: r.kind, kindNow: r.kindNow } : null;
      }
    }
    return { proposals, next, remaining, reviewersRead: reviewers !== "no-114" };
  }

  async listSettledParts(opts: PartsQuery): Promise<PartPage> {
    // Migration 163, through the one read the CLI's --parts makes (part-listing.ts): its six arguments and its
    // columns by name, and a cursor whose time Postgres cannot read refused as the caller's.
    return listParts(this.sql, opts);
  }

  /**
   * Null when migration 164's read of a thought's parts can be made, else why not (parts-on.ts's partsUnreadNow).
   * Remembered as waitingUnreadNow remembers: nothing more while "readable" is remembered; where the catalog rules
   * the read out, one small catalog read at each label and no statement sent to fail, with its ERROR line in the
   * Postgres log (PR 3c-1's review pass 4: fetch sent one at every call, on a brain before 164 and for a role
   * without the table; with this cut every page read would have).
   *
   * PR 3c-1's review pass 7: this read "where the read cannot be made … never a statement sent to fail", which is
   * wider than the memory. While "readable" is remembered the catalog is not asked and the statement goes out, and
   * it can fail as a function not there or a privilege refused: once for a failure new to the store, which then
   * asks again, and at each read until the remembered minute ends for the failure it last asked about
   * (settledPartsAmong; PR 3c-1's review pass 6). Where the catalog cannot name the cause, that is every read while
   * the state lasts, with one question a minute. Where it could name the cause by now, it is the rest of that
   * minute: the cause changed under the same failure (a namesake of other arguments dropped after the function, the
   * table's grant taken after EXECUTE), or an answer of "readable" reached the store after another read's refusal.
   * The reader gets `settled: null` either way. test-store-sql [10c] holds the minute.
   */
  private async settledUnreadNow(): Promise<PartsUnread | null> {
    if (Date.now() - this.settledReadableAt < WAITING_READABLE_MS) return null;
    const unread = await partsUnreadNow(this.sql);
    if (unread === null) this.settledReadableAt = Date.now();
    // The catalog names the cause now: a failure after this is another one, and asks again.
    else this.settledFailedAs = null;
    return unread;
  }

  async settledPartsAmong(ids: string[], per: number, words: boolean): Promise<PartsRead> {
    // Migration 164, through the one read of a thought's standing parts (parts-on.ts). Not best-effort here, as
    // supersededAmong is: the label's reader (core/settled.ts) says a failed read as not read, and logs why.
    // The catalog is asked first (settledUnreadNow), and a read it rules out is answered `unread`, with no statement
    // sent (PR 3c-1's review pass 5: a value; it was an error thrown through the traced store). A statement that fails all the
    // same is thrown. Where its failure may say the catalog's answer has changed, "readable" remembered from before a
    // migration was undone or a grant revoked, the memory is dropped and the next read asks again; any other fault,
    // a lock's 55P03 among them, leaves it (PR 3c-1's review pass 5: every failure dropped it). And the same failure drops it
    // once: where the catalog, asked again, still answers "readable", it does not name that failure, and asking at
    // every read bought the question and the failing statement each time (PR 3c-1's review pass 6: EXECUTE revoked on the
    // function or a helper, a helper gone, a namesake of other arguments).
    const asked = idList(ids);
    if (asked.length === 0) return { unread: null, parts: {} };
    const unread = await this.settledUnreadNow();
    if (unread !== null) return { unread, parts: null };
    try {
      const parts = await partsOn(this.sql, asked, per, words);
      this.settledFailedAs = null;
      return { unread: null, parts };
    } catch (e) {
      if (partsAnswerChanged(e)) {
        const failed = partsFailure(e);
        if (failed !== this.settledFailedAs) { this.settledFailedAs = failed; this.settledReadableAt = 0; }
      }
      throw e;
    }
  }

  async listChanges(f: ChangeFilters): Promise<AuditChange[]> {
    // Migration 052. NULL for an absent bound or filter — the function reads
    // NULL as "no bound" and refuses a time beside a cursor itself. The actions
    // bind through sql.array (the driver has no array-literal form of its own,
    // as supersededAmong says); a null element is refused by the function.
    const rows = await this.sql`
      SELECT id, created_at, action, thought_id, actor_name, actor_kind, origin, source, present, head, changed, metadata_keys,
             supersedes_before, supersedes_after, derivation
        FROM thought_changes(
          ${f.since ?? null}::timestamptz, ${f.after ?? null}::uuid,
          ${f.agent ?? null}::text, ${f.notAgent ?? null}::text,
          ${f.actions ? this.sql.array(f.actions, "TEXT") : null}::text[], ${f.limit}::int)`;
    return rows.map((r: Record<string, unknown>) => normaliseChange(r));
  }

  async supersededAmong(ids: string[]): Promise<Record<string, string>> {
    const valid = idList(ids);
    if (valid.length === 0) return {};
    // For each hit that a newer thought supersedes, the newest such thought.
    // Best-effort: a database without migration 025 has no `supersedes` column,
    // so a failure here must not break the search that called it — the label is
    // an enhancement, and preflight's `provenance` check names the missing 025.
    try {
      const rows = await this.sql`
        SELECT DISTINCT ON (supersedes) supersedes AS old_id, id AS new_id
        FROM thoughts
        WHERE supersedes = ANY(${this.sql.array(valid, "TEXT")}::uuid[])
        ORDER BY supersedes, created_at DESC, id DESC`;
      const out: Record<string, string> = {};
      for (const r of rows) out[String((r as Record<string, unknown>).old_id)] = String((r as Record<string, unknown>).new_id);
      return out;
    } catch {
      return {};
    }
  }

  async windowsAmong(ids: string[]): Promise<Record<string, ThoughtWindow>> {
    const valid = idList(ids);
    if (valid.length === 0) return {};
    // SMD-2011 PR 2a: 183's rule, which thought_validity writes out too (test-schema [166] holds the two to one
    // answer), so a label and the validity read agree. It throws on a brain before 183: core/windows.ts says so once
    // and labels every row not read.
    // Each bound is read rounded up to the next whole millisecond (SMD-2011 PR 2b review pass 3): a Date keeps
    // milliseconds alone, and a capture's now() carries microseconds, so a bound cut down would hold a thought begun
    // at …30.023391 at …30.023, where the row says it had not begun. Rounded up, the bound is the first millisecond
    // at which the window holds (from) or no longer holds (until), so every valid_at, a whole millisecond, is judged
    // as the stored row would judge it, and the label says the same. ±infinity and NULL pass through.
    // Since 187 (SMD-2011 PR 3) each end says whether a writer stated it, off the row beside the rule's read; the
    // stated end is what closed the window where it is the end and no thought is named. A brain before 187 has no
    // stated_until and gives neither: the read is made again without them, so its labels stand.
    const read = (stated: boolean) => this.sql`
      SELECT w.thought_id::text AS id,
             ${stated ? this.sql`t.valid_from IS NOT NULL AS from_stated,
             (t.stated_until IS NOT NULL AND w.closed_by IS NULL AND COALESCE(w.valid_until = GREATEST(t.stated_until, t.valid_from), false)) AS until_stated,` : this.sql``}
             date_trunc('milliseconds', w.valid_from)
               + CASE WHEN w.valid_from > date_trunc('milliseconds', w.valid_from) THEN interval '1 millisecond' ELSE interval '0' END AS valid_from,
             date_trunc('milliseconds', w.valid_until)
               + CASE WHEN w.valid_until > date_trunc('milliseconds', w.valid_until) THEN interval '1 millisecond' ELSE interval '0' END AS valid_until,
             w.closed_by::text AS closed_by
        FROM ob1_windows_of(${this.sql.array(valid, "TEXT")}::uuid[]) w${stated ? this.sql` JOIN thoughts t ON t.id = w.thought_id` : this.sql``}`;
    let rows: unknown;
    try {
      rows = await read(true);
    } catch (e) {
      if (sqlState(e) !== "42703") throw e;
      rows = await read(false);
    }
    const out: Record<string, ThoughtWindow> = {};
    for (const r of rows as Record<string, unknown>[]) {
      out[String(r.id).toLowerCase()] = { from: isoTimestampOrNull(r.valid_from), until: isoTimestampOrNull(r.valid_until), closedBy: r.closed_by === null ? null : String(r.closed_by),
        ...(typeof r.from_stated === "boolean" ? { fromStated: r.from_stated } : {}), ...(typeof r.until_stated === "boolean" ? { untilStated: r.until_stated } : {}) };
    }
    return out;
  }

  async ticketStatusInputs(ids: string[], tickets: string[]): Promise<TicketStatusInputs | null> {
    const valid = idList(ids), keys = ticketList(tickets);
    if (keys.length === 0) return normaliseTicketStatusInputs([]);
    // Best-effort, as supersededAmong: before 095, or without the order's
    // ob1_config grant, the label is left off and the search goes on. A row
    // 095 does not return is skipped by the normaliser, which never throws.
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        SELECT kind, thought_id::text AS thought_id, issue, status, status_type, history
          FROM ticket_status_inputs(${this.sql.array(valid, "TEXT")}::uuid[], ${this.sql.array(keys, "TEXT")}::text[])`;
    } catch (e) {
      // Said once (labelReadFailed): a lock 098 gave up on, a grant, a timeout — not a brain before 095.
      // errno is the SQLSTATE; a client-side failure (refused, closed) carries Bun's code instead, as db/ reads it.
      labelReadFailed(faultCode(e), (e as Error)?.message ?? String(e));
      return null;
    }
    labelReadOk();
    return normaliseTicketStatusInputs(rows);
  }

  async threadPage(key: string, w: ThreadWindow): Promise<ThreadPage> {
    // SMD-3306 PR 7a-2a: the thread from its standing subjects (111's key index), numbered in 120's order — created_at,
    // ties by id, an undated thought last — then the page cut from it. A thread is read whole to number it, which a
    // subject's size allows: stable's largest held 47 thoughts on 11-06.
    const after = w.after ?? null;
    const cut = w.around !== undefined
      ? this.sql`place >= (SELECT place FROM thread WHERE id = ${w.around}::uuid) - ${w.before}::int`
      : after === null ? this.sql`TRUE`
        : after.at === null ? this.sql`created_at IS NULL AND id > ${after.id}::uuid`
          : this.sql`(created_at > ${after.at}::timestamptz OR (created_at = ${after.at}::timestamptz AND id > ${after.id}::uuid) OR created_at IS NULL)`;
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        WITH thread AS (
          SELECT t.id, t.created_at, t.created_at::text AS at, left(t.content, ${THREAD_HEAD_CHARS}::int) AS content,
                 t.metadata->>'source' AS source, h.head_id IS NOT NULL AS head, t.metadata->>'issue' AS issue, t.metadata->>'status' AS status, t.metadata->>'status_type' AS status_type,
                 row_number() OVER (ORDER BY t.created_at, t.id) AS place
            FROM thought_facets f JOIN thoughts t ON t.id = f.thought_id
            -- The ticket's head row (068's projection): a ticket's own row is its head alone (review pass 3).
            LEFT JOIN ob1_ticket_head h ON t.metadata ? 'issue' AND h.issue_key = md5(t.metadata->>'issue')::uuid AND h.head_id = t.id
           WHERE f.kind = 'subject' AND f.valid_until IS NULL AND f.payload->>'key' = ${key}::text),
        page AS (SELECT * FROM thread WHERE ${cut} ORDER BY place LIMIT ${w.limit}::int)
        SELECT (SELECT count(*) FROM thread)::int AS total,
               COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'place', place, 'at', at, 'created_at', created_at, 'content', content,
                                                             'source', source, 'head', head, 'issue', issue, 'status', status, 'status_type', status_type) ORDER BY place)
                           FROM page), '[]'::jsonb) AS members`;
    } catch (e) {
      // A cursor's time Postgres cannot read is the caller's, as list_thoughts' is.
      if (!after?.at || !timeCastFailed(e)) throw e;
      const unread = await this.sql`SELECT ${after.at}::timestamptz`.then(() => false, (p: unknown) => (timeCastFailed(p) ? true : Promise.reject(p)));
      if (unread) throw new ListCursorRefused();
      throw e;
    }
    const head = rows[0] ?? {}, total = Number(head.total ?? 0);
    const raw = typeof head.members === "string" ? JSON.parse(head.members) : head.members;
    const members = (Array.isArray(raw) ? raw : []).map((m: Record<string, unknown>) => normaliseThreadMember(m));
    const ticket = /^ticket:([A-Z][A-Z0-9]*-[0-9]+)$/.exec(key)?.[1] ?? null;
    if (ticket === null) return { key, total, members, links: [], linksMore: false };
    // A ticket's linked threads (the maintainer's linked threads, 11-05): the linear links 053 keeps on the ticket's
    // own rows (thoughts_issue_key_idx), and those other tickets' rows hold naming it (thought_facets_link_target_idx),
    // each turned to how the other ticket stands to this one. This ticket's row saying `X child_of Y` makes Y its
    // parent, `X parent_of Y` its child (169, SMD-5218), `X blocks Y` makes Y blocked by it, `X blocked_by Y` makes Y
    // block it; another's row saying `Y <relation> X` is Y's relation as it stands, child_of a child, parent_of a
    // parent. A pair both rows hold reads as one link (the UNION). A text reference and duplicate_of join no
    // thread. One row past the shown says more follow.
    const links = await this.sql`
      WITH own AS (
        SELECT id FROM thoughts WHERE metadata ? 'issue' AND md5(metadata->>'issue')::uuid = md5(${ticket}::text)::uuid AND metadata->>'issue' = ${ticket}::text),
      l AS (
        SELECT CASE f.payload->>'relation' WHEN 'child_of' THEN 'parent' WHEN 'parent_of' THEN 'child' WHEN 'blocks' THEN 'blocked_by' WHEN 'blocked_by' THEN 'blocks' ELSE 'relates_to' END AS relation,
               f.payload->>'target' AS other
          FROM thought_facets f JOIN own ON own.id = f.thought_id
         WHERE f.kind = 'link' AND f.valid_until IS NULL AND f.payload->>'system' = 'linear'
           AND f.payload->>'relation' IN ('child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to')
        UNION
        SELECT CASE f.payload->>'relation' WHEN 'child_of' THEN 'child' WHEN 'parent_of' THEN 'parent' ELSE f.payload->>'relation' END,
               t.metadata->>'issue'
          FROM thought_facets f JOIN thoughts t ON t.id = f.thought_id
         WHERE f.kind = 'link' AND f.valid_until IS NULL AND f.payload->>'system' = 'linear' AND f.payload->>'target' = ${ticket}::text
           AND f.payload->>'relation' IN ('child_of', 'parent_of', 'blocks', 'blocked_by', 'relates_to') AND t.metadata ? 'issue')
      SELECT relation, other,
             (SELECT count(*) FROM thought_facets s WHERE s.kind = 'subject' AND s.valid_until IS NULL AND s.payload->>'key' = 'ticket:' || l.other)::int AS total
        FROM l
       WHERE other ~ '^[A-Z][A-Z0-9]*-[0-9]+$' AND other <> ${ticket}::text
       ORDER BY array_position(ARRAY['parent', 'child', 'blocks', 'blocked_by', 'relates_to'], relation), other
       LIMIT ${THREAD_LINKS_SHOWN + 1}::int`;
    const read = links.map((r: Record<string, unknown>) => normaliseThreadLink(r)).filter((l: ThreadLink | null): l is ThreadLink => l !== null);
    return { key, total, members, links: read.slice(0, THREAD_LINKS_SHOWN), linksMore: read.length > THREAD_LINKS_SHOWN };
  }

  async subjectRepo(): Promise<string | null> {
    let r: Record<string, unknown> | undefined;
    try {
      [r] = await this.sql`SELECT subject_repo_setting() AS s`;
    } catch (e) {
      // A brain before 153 has no setting; any other failure, the role's grant included, is a fault. The function gone
      // beside its table (a partial re-apply) is one too, not a brain before 153 (review pass 5).
      if (missingFunction(e, "subject_repo_setting")) {
        const [t] = await this.sql`SELECT to_regclass('subject_repo_settings') IS NULL AS absent`;
        if (t?.absent === true) return null;
      }
      throw e;
    }
    const s = r?.s as { repo?: unknown; refused?: unknown } | null | undefined;
    // A stored value the refusal names is no repository, but its keys may stand mapped: a fault the thread read says,
    // not "none set" (review pass 6).
    if (typeof s?.refused === "string") throw new Error(`the stored subject repository is refused: ${s.refused.slice(0, 200)}`);
    return typeof s?.repo === "string" && s.repo !== "" ? s.repo : null;
  }

  async threadPlaces(id: string): Promise<ThreadPlace[]> {
    if (!UUID_RE.test(id)) return [];
    // Each standing subject's thread, numbered as threadPage numbers it, and the thought's neighbours there.
    const rows = await this.sql`
      WITH k AS (
        SELECT DISTINCT payload->>'key' AS key FROM thought_facets WHERE thought_id = ${id}::uuid AND kind = 'subject' AND valid_until IS NULL),
      thread AS (
        SELECT k.key, t.id, t.created_at, left(t.content, ${THREAD_HEAD_CHARS}::int) AS content,
               row_number() OVER (PARTITION BY k.key ORDER BY t.created_at, t.id) AS place, count(*) OVER (PARTITION BY k.key) AS total
          FROM k JOIN thought_facets f ON f.kind = 'subject' AND f.valid_until IS NULL AND f.payload->>'key' = k.key
          JOIN thoughts t ON t.id = f.thought_id)
      SELECT me.key, me.place, me.total,
             p.id::text AS prev_id, p.created_at AS prev_created_at, p.content AS prev_content,
             n.id::text AS next_id, n.created_at AS next_created_at, n.content AS next_content
        FROM thread me
        LEFT JOIN thread p ON p.key = me.key AND p.place = me.place - 1
        LEFT JOIN thread n ON n.key = me.key AND n.place = me.place + 1
       WHERE me.id = ${id}::uuid
       ORDER BY me.key`;
    return rows.map((r: Record<string, unknown>) => normaliseThreadPlace(r));
  }

  async relationsAmong(ids: string[], shown: number, heads = true): Promise<Record<string, RelationsOf>> {
    return this.relationRows(idList(ids), { limit: shown, heads });
  }

  async relationsPage(id: string, w: RelationsWindow): Promise<RelationsOf> {
    const valid = idList([id]);
    return (await this.relationRows(valid, w))[valid[0] ?? ""] ?? { total: 0, edges: [] };
  }

  async thoughtEntities(id: string, w: { limit: number; after?: ThoughtEntityPosition }): Promise<ThoughtEntitiesPage> {
    const [thought] = idList([id]);
    if (thought === undefined) return { exists: false, trust: null, total: 0, rows: [] };
    const after = w.after ?? null;
    // The thought's mentions by 016's primary key (thought_id, entity_id): a thought of 700 (stable's largest, 12-13)
    // is read whole and sorted, and the count is the same rows'.
    const cut = after === null ? this.sql`TRUE`
      : this.sql`(m.confidence < ${after.confidence}::numeric OR (m.confidence = ${after.confidence}::numeric AND m.entity_id > ${after.id}::uuid))`;
    const [head] = await this.sql`
      SELECT EXISTS (SELECT 1 FROM thoughts WHERE id = ${thought}::uuid) AS exists,
             (SELECT metadata->>'trust' FROM thoughts WHERE id = ${thought}::uuid) AS trust,
             (SELECT count(*)::int FROM thought_entities WHERE thought_id = ${thought}::uuid) AS total`;
    if (head?.exists !== true) return { exists: false, trust: null, total: 0, rows: [] };
    const rows = await this.sql`
      SELECT e.id, e.entity_type, e.name, m.mention_role, m.confidence, m.confidence::text AS rank, m.extraction_key, m.extracted_at
        FROM thought_entities m JOIN ob1_entities e ON e.id = m.entity_id
       WHERE m.thought_id = ${thought}::uuid AND ${cut}
       ORDER BY m.confidence DESC, m.entity_id ASC
       LIMIT ${w.limit}::int`;
    return { exists: true, trust: typeof head.trust === "string" ? head.trust : null, total: Number(head.total ?? 0), rows: rows.map(normaliseThoughtEntity) };
  }

  async findEntities(by: { id: string } | { name: string; type?: string }): Promise<EntityRecord[]> {
    const pick = this.sql`SELECT id, entity_type, name, first_seen_at, last_seen_at FROM ob1_entities`;
    if ("id" in by) {
      const [id] = idList([by.id]);
      if (id === undefined) return [];
      return (await this.sql`${pick} WHERE id = ${id}::uuid`).map(normaliseEntityRecord);
    }
    // By name: 016's (entity_type, normalized_name) key read once per type, so its unique index answers each probe
    // (no type leads the index otherwise), and merged_from by its GIN index (@>, which a GIN answers and `= ANY` is
    // not). Per type, as the writer resolves a name (record_thought_entities, 053 to 162): the entity a human merged
    // the name into before one whose own name it is, so a lookup finds the entity a mention of the name is written to.
    // The listing looks a name up (PR 2, list_entities' `name`); the entity read asks by id alone since PR 1b.
    const types = by.type === undefined ? [...MENTION_TYPES] : [by.type];
    const rows = await this.sql`
      WITH n AS (SELECT normalize_entity_name(${by.name}::text) AS n),
      hit AS (
        SELECT e.id, 1 AS rank FROM ob1_entities e, n
         WHERE n.n IS NOT NULL AND e.entity_type = ANY(${this.sql.array(types, "TEXT")}::text[]) AND e.normalized_name = n.n
        UNION ALL
        SELECT e.id, 0 FROM ob1_entities e, n
         WHERE n.n IS NOT NULL AND e.merged_from @> ARRAY[n.n] AND e.entity_type = ANY(${this.sql.array(types, "TEXT")}::text[]))
      SELECT DISTINCT ON (e.entity_type) e.id, e.entity_type, e.name, e.first_seen_at, e.last_seen_at
        FROM hit JOIN ob1_entities e ON e.id = hit.id
       ORDER BY e.entity_type, hit.rank, e.id`;
    if (rows.length === 0) return [];
    // By name, a bare entity is none the name stands for (review pass 3), checked over the few found in a statement of
    // their own: joined into the lookup, its estimate passed JIT's thresholds, 107 ms a lookup at a million thoughts
    // for the first five runs of a connection, 8 without (review pass 4, run).
    const found = rows.map((r: Record<string, unknown>) => String(r.id));
    const keep = new Set((await this.sql`SELECT e.id::text AS id FROM ob1_entities e WHERE e.id = ANY(${this.sql.array(found, "TEXT")}::uuid[]) AND ${this.held("e.id", await this.canReadPriorities())}`)
      .map((r: Record<string, unknown>) => String(r.id)));
    return rows.filter((r: Record<string, unknown>) => keep.has(String(r.id))).map(normaliseEntityRecord);
  }

  async entityPage(id: string, w: EntityWindow): Promise<EntityPage> {
    const [entity] = idList([id]);
    if (entity === undefined) return { total: 0, thoughts: [], neighboursTotal: w.neighbours > 0 ? 0 : null, neighbours: [] };
    const role = w.role ?? null, key = w.extractionKey ?? null, after = w.after ?? null;
    // Each filter only where it is given: a clause naming a column the entity index lacks, even one a null parameter
    // makes true, kept the count off an index-only scan, reading every mention's row (280 ms where the index answers
    // in 15, for an entity on 414,390 of a million thoughts, 12-13).
    const filters = this.sql`m.entity_id = ${entity}::uuid${role === null ? this.sql`` : this.sql` AND m.mention_role = ${role}::text`}${key === null ? this.sql`` : this.sql` AND m.extraction_key = ${key}::text`}`;
    // Newest first, the undated first: 001's thoughts index order, `created_at DESC` (nulls first), ties by id, as
    // list_thoughts' newest. A cursor's `at` is created_at's text, null for an undated thought.
    const [counted] = await this.sql`SELECT count(*)::int AS total FROM thought_entities m WHERE ${filters}`;
    const total = Number(counted?.total ?? 0);
    const pick = this.sql`t.id, t.created_at, t.created_at::text AS at, left(t.content, ${THREAD_HEAD_CHARS}::int) AS content,
               t.metadata->>'trust' AS trust, m.mention_role, m.confidence, m.extraction_key`;
    // The sort: the entity's mentions by 016's thought_entities_entity_idx, joined to their thoughts and sorted. Every
    // mention past the cursor is read, since thought_entities holds no time: an entity on 415,046 of a million
    // thoughts took 2.2 s a page (12-13).
    const sorted = async (): Promise<Record<string, unknown>[]> => {
      const cut = after === null ? this.sql`TRUE`
        : after.at === null ? this.sql`((t.created_at IS NULL AND t.id < ${after.id}::uuid) OR t.created_at IS NOT NULL)`
          : this.sql`(t.created_at IS NOT NULL AND (t.created_at, t.id) < (${after.at}::timestamptz, ${after.id}::uuid))`;
      // The entity's mentions read first, by its index, then their thoughts: as one join, the custom plan a prepared
      // statement takes for its first five runs walked 001's created_at index over every thought and probed each, 0.5
      // s for an entity on 4,000 old thoughts of a million where the sort is milliseconds (review pass 2, run).
      return await this.sql`
        WITH m AS MATERIALIZED (SELECT m.thought_id, m.mention_role, m.confidence, m.extraction_key FROM thought_entities m WHERE ${filters})
        SELECT ${pick}
          FROM m JOIN thoughts t ON t.id = m.thought_id
         WHERE ${cut}
         ORDER BY t.created_at DESC NULLS FIRST, t.id DESC
         LIMIT ${w.limit}::int`;
    };
    // The walk, for an entity on many thoughts: the thoughts themselves newest first by 001's created_at index, a
    // window of them at a time, each probed on 016's primary key (thought_id, entity_id) for a mention under the
    // filters. Its cost is the thoughts walked past, about the page over the entity's share of the brain, where the
    // sort's is every mention. Two runs, the undated and then the dated, each read by a plain index condition, as
    // list_thoughts reads them. A window that reads fewer thoughts than it holds has reached the run's end. A page
    // still short after ENTITY_WALK.windows full windows of a run — the entity's mentions sparse there, an older run
    // of them — goes to the sort, so the answer is the sort's either way.
    const walked = async (brain: number): Promise<Record<string, unknown>[] | null> => {
      // A page's walk spends at most a budget of probes, a fifth of a probe a mention, and then hands the page to the
      // sort: an entity whose mentions sit among old thoughts walked four empty windows before sorting anyway, 1.8 s a
      // page at a million thoughts against the sort's 0.4 (review pass 2, run). A probe costs about what a sorted
      // mention does — 1 to 4 µs against 2 to 6 at a million (review pass 3's logs) — so a walk past its budget costs
      // the sort and about a fifth more. A window is sized to fill the page at the entity's share of the brain, and
      // never past the budget.
      const budget = budgetOf;
      const cap = Math.min(ENTITY_WALK.maxWindow, budget, Math.max(ENTITY_WALK.minWindow, Math.ceil(8 * w.limit * Math.max(brain, 1) / Math.max(total, 1))));
      const allowed = Math.min(ENTITY_WALK.windows, Math.max(1, Math.floor(budget / cap)));
      let shortWindows = 0;
      const window = async (undated: boolean, from: { at: string | null; id: string } | null, limit: number) => {
        const bound = undated
          ? this.sql`t0.created_at IS NULL AND (${from?.id ?? null}::uuid IS NULL OR t0.id < ${from?.id ?? null}::uuid)`
          : from === null || from.at === null ? this.sql`t0.created_at IS NOT NULL`
            : this.sql`t0.created_at <= ${from.at}::timestamptz AND (t0.created_at < ${from.at}::timestamptz OR t0.id < ${from.id}::uuid)`;
        const order = undated ? this.sql`t0.id DESC` : this.sql`t0.created_at DESC, t0.id DESC`;
        // The window's last thought, where the next starts, is read in the window's own statement: read by a second
        // one, a thought written or deleted in the window between the two moved it by one, and a page read a thought
        // twice or skipped one (review pass 1, run).
        const got = await this.sql`
          WITH win AS MATERIALIZED (SELECT t0.id, t0.created_at FROM thoughts t0 WHERE ${bound} ORDER BY ${order} LIMIT ${cap}::int)
          SELECT s.scanned, s.last_id, s.last_at, h.* FROM (
            SELECT (SELECT count(*)::int FROM win) AS scanned,
                   (SELECT w.id::text FROM win w ORDER BY w.created_at ASC NULLS LAST, w.id ASC LIMIT 1) AS last_id,
                   (SELECT w.created_at::text FROM win w ORDER BY w.created_at ASC NULLS LAST, w.id ASC LIMIT 1) AS last_at) s
          LEFT JOIN LATERAL (
            SELECT ${pick}
              FROM (
                -- Probed per thought, a correlated subquery Postgres cannot hash: as a join, the generic plan a prepared
                -- statement takes after five runs hashed every mention of the entity (362 ms where the probe is 10,
                -- 12-13). Ordered and cut on the window's own columns, so only the page's thoughts are read: joined
                -- before the cut, every match's text was read, and a large window's custom plan hashed every thought
                -- (958 ms for a window of 50,000 at a million, review pass 3).
                SELECT win.id AS wid, p.mention_role, p.confidence, p.extraction_key
                  FROM win CROSS JOIN LATERAL (SELECT m.mention_role, m.confidence, m.extraction_key FROM thought_entities m WHERE m.thought_id = win.id AND ${filters} LIMIT 1) p
                 ORDER BY win.created_at DESC NULLS FIRST, win.id DESC
                 LIMIT ${limit}::int) m
              JOIN thoughts t ON t.id = m.wid
             ORDER BY t.created_at DESC NULLS FIRST, t.id DESC) h ON true`;
        const scanned = Number(got[0]?.scanned ?? 0);
        const last = got[0]?.last_id == null ? null : { at: got[0].last_at == null ? null : String(got[0].last_at), id: String(got[0].last_id) };
        return { rows: got.filter((r: Record<string, unknown>) => r.id != null), whole: scanned < cap, last };
      };
      const out: Record<string, unknown>[] = [];
      // The runs left from the cursor: the undated first (from its id), then the dated (from its time).
      const runs: { undated: boolean; from: { at: string | null; id: string } | null }[] =
        after === null ? [{ undated: true, from: null }, { undated: false, from: null }]
          : after.at === null ? [{ undated: true, from: after }, { undated: false, from: null }] : [{ undated: false, from: after }];
      for (const run of runs) {
        // A run walked by windows, each from the last thought the one before read, until the page is full or the run ends.
        let from = run.from;
        while (out.length < w.limit) {
          const got = await window(run.undated, from, w.limit - out.length);
          out.push(...got.rows);
          if (got.whole) break;
          if (out.length >= w.limit) break;
          // Full windows that left the page short, across both runs: past the budget's the mentions are sparse here,
          // and the sort answers.
          if (++shortWindows >= allowed) return null;
          // A full window always has a last thought; none would be a window read empty, the run's end.
          if (got.last === null) break;
          from = got.last;
        }
        if (out.length >= w.limit) break;
      }
      return out.slice(0, w.limit);
    };
    // The walk where it reads far fewer rows than the sort would: an entity on ENTITY_WALK.minMentions thoughts or
    // more (under the filters) and on ENTITY_WALK.minShare of the brain (the planner's estimate of its thoughts), so a
    // page's walk is short beside its mentions.
    // The brain's size as the planner estimates it — reltuples scaled to the table's pages now — and, where the table
    // holds no estimate (a freshly migrated brain, reltuples and relpages 0, or a bulk load into one, until autovacuum's
    // first ANALYZE, about a minute; a restore's index builds set them), counted: read as none, it sent every entity,
    // the busiest too, to the sort (review passes 3 and 4).
    let brain = 0;
    if (ENTITY_WALK.force === null && total >= ENTITY_WALK.minMentions) {
      const [est] = await this.sql`
        SELECT CASE WHEN c.reltuples > 0 AND c.relpages > 0
                    THEN c.reltuples / c.relpages * (pg_relation_size(c.oid) / current_setting('block_size')::float8)
                    ELSE (SELECT count(*) FROM thoughts)::float8 END AS n
          FROM pg_class c WHERE c.oid = 'thoughts'::regclass`;
      brain = Number(est?.n ?? 0);
    }
    // The walk where its budget is expected to fill the page — at the entity's share of the brain, a budget's probes
    // meet budget × share mentions — and the sort elsewhere: chosen without the page's size, an entity on 10,000 to
    // 22,500 of a million thoughts took the walk for a page of 100 and always handed it to the sort (review pass 3).
    const budgetOf = Math.max(ENTITY_WALK.minWindow, Math.ceil(total * ENTITY_WALK.probesPerMention));
    const plan = ENTITY_WALK.force ?? (total >= ENTITY_WALK.minMentions && brain > 0 && total >= ENTITY_WALK.minShare * brain
      && budgetOf * total / brain >= w.limit ? "walk" : "sort");
    let rows: Record<string, unknown>[];
    try {
      const viaWalk = plan === "walk" ? await walked(Math.max(brain, total)) : null;
      ENTITY_WALK.lastPlan = viaWalk === null ? (plan === "walk" ? "walk then sort" : "sort") : "walk";
      rows = viaWalk ?? await sorted();
    } catch (e) {
      // A cursor's time Postgres cannot read is the caller's, as the relations read's is.
      if (!after?.at || !timeCastFailed(e)) throw e;
      const unread = await this.sql`SELECT ${after.at}::timestamptz`.then(() => false, (p: unknown) => (timeCastFailed(p) ? true : Promise.reject(p)));
      if (unread) throw new ListCursorRefused();
      throw e;
    }
    let neighbours: EntityNeighbour[] = [], neighboursTotal: number | null = null;
    if (w.neighbours > 0) {
      // Both sides of 016's edges, by its from and to indexes; a symmetric relation is stored once, the lower id
      // first, so it runs both ways from either. Support is the count of evidencing rows, one per thought (the
      // primary key holds the thought): every thought's, a superseded one's too — a read labels, never excludes.
      const sym = this.sql.array([...SYMMETRIC_ENTITY_RELATIONS], "TEXT");
      const near = await this.sql`
        WITH s AS (
          SELECT g.to_entity_id AS other, g.relation, CASE WHEN g.relation = ANY(${sym}::text[]) THEN 'both' ELSE 'out' END AS direction, g.confidence
            FROM ob1_entity_edges g WHERE g.from_entity_id = ${entity}::uuid
          UNION ALL
          SELECT g.from_entity_id, g.relation, CASE WHEN g.relation = ANY(${sym}::text[]) THEN 'both' ELSE 'in' END, g.confidence
            FROM ob1_entity_edges g WHERE g.to_entity_id = ${entity}::uuid),
        grouped AS (
          SELECT other, relation, direction, count(*)::int AS support, max(confidence) AS confidence FROM s GROUP BY other, relation, direction),
        -- The page first, then its names: joined before the limit, every group read its entity (465,000 for an entity
        -- on 829,000 edge rows of a million thoughts, 12-13).
        top AS (
          SELECT grouped.*, count(*) OVER ()::int AS total FROM grouped
           ORDER BY grouped.support DESC, grouped.other ASC, grouped.relation ASC, grouped.direction ASC
           LIMIT ${w.neighbours}::int)
        SELECT top.*, e.entity_type, e.name
          FROM top JOIN ob1_entities e ON e.id = top.other
         ORDER BY top.support DESC, top.other ASC, top.relation ASC, top.direction ASC`;
      neighbours = near.map(normaliseEntityNeighbour).filter((n: EntityNeighbour | null): n is EntityNeighbour => n !== null);
      neighboursTotal = near.length ? Number(near[0].total ?? 0) : 0;
    }
    return { total, thoughts: rows.map(normaliseEntityThought), neighboursTotal, neighbours };
  }

  /**
   * The mentions a listing or a count reads, as a fragment that follows a condition: each filter only where it is given
   * (an index-only count otherwise, PR 1's rule), and a source's key with migration 170's partial predicate stated
   * beside it — the plan a prepared statement keeps for any key proves the partial index from the text, never from the
   * parameter's value.
   */
  private mentionFilters(role: string | null, key: string | null) {
    const source = key !== null && key.startsWith("source:");
    return this.sql`${role === null ? this.sql`` : this.sql` AND m.mention_role = ${role}::text`}${key === null ? this.sql`` : this.sql` AND m.extraction_key = ${key}::text`}${source ? this.sql` AND m.extraction_key LIKE 'source:%'` : this.sql``}`;
  }

  /**
   * Whether something holds an entity (SMD-2993 PR 2 review pass 3): a mention, an edge from or to it, a merge record,
   * or a priority statement on it or taking its due time from it, open or closed — forget_thought's rule for a bare
   * entity (139), which keeps every other. A bare one is a deleted thought's residue (016: a delete prunes nothing),
   * its name no thought's any longer: the listing leaves it out, where before it no read reached it. The statements
   * are read only where the role may (`priority`, one check a call: canReadPriorities), inline and not through 141's
   * plpgsql test, which a walk called once an entity, 0.4 to 1.4 s a window of bare entities (review pass 4, run); the
   * due references as one hashed set, which no index of any status answers.
   */
  private held(id: "win.id" | "e.id", priority: boolean) {
    // Written out per column: the column is SQL text, never a parameter.
    return id === "win.id"
      ? this.sql`(EXISTS (SELECT 1 FROM thought_entities h WHERE h.entity_id = win.id)
      OR EXISTS (SELECT 1 FROM ob1_entity_edges h WHERE h.from_entity_id = win.id)
      OR EXISTS (SELECT 1 FROM ob1_entity_edges h WHERE h.to_entity_id = win.id)
      OR EXISTS (SELECT 1 FROM ob1_entities h WHERE h.id = win.id AND cardinality(h.merged_from) > 0)${priority ? this.sql`
      OR EXISTS (SELECT 1 FROM priority_assertions pa WHERE pa.item_kind = 'entity' AND pa.item_key = win.id::text)
      OR win.id::text IN (SELECT pa.due_ref_key FROM priority_assertions pa WHERE pa.due_ref_kind = 'entity')` : this.sql``})`
      : this.sql`(EXISTS (SELECT 1 FROM thought_entities h WHERE h.entity_id = e.id)
      OR EXISTS (SELECT 1 FROM ob1_entity_edges h WHERE h.from_entity_id = e.id)
      OR EXISTS (SELECT 1 FROM ob1_entity_edges h WHERE h.to_entity_id = e.id)
      OR cardinality(e.merged_from) > 0${priority ? this.sql`
      OR EXISTS (SELECT 1 FROM priority_assertions pa WHERE pa.item_kind = 'entity' AND pa.item_key = e.id::text)
      OR e.id::text IN (SELECT pa.due_ref_key FROM priority_assertions pa WHERE pa.due_ref_kind = 'entity')` : this.sql``})`;
  }

  /** Whether this role may read priority_assertions (116), which held() reads where it may: false on a brain without the table. */
  private async canReadPriorities(): Promise<boolean> {
    const [r] = await this.sql`SELECT COALESCE(has_table_privilege(to_regclass('priority_assertions'), 'SELECT'), false) AS ok`;
    return r?.ok === true;
  }

  async listEntities(w: EntityListWindow): Promise<EntityListPage> {
    const role = w.role ?? null, key = w.extractionKey ?? null, after = w.after ?? null;
    const f = this.mentionFilters(role, key);
    const types = this.sql.array([...(w.types ?? MENTION_TYPES)], "TEXT");
    const pick = this.sql`e.id, e.entity_type, e.name, e.first_seen_at, e.last_seen_at, e.last_seen_at::text AS at`;
    const page = (rows: Record<string, unknown>[], next: EntityListPosition | null = null): EntityListPage => ({ rows: rows.map((r) => normaliseEntityListRow(r, w.order)), next });
    try {
      // The entities a name stands for (at most one a type, resolved under the type asked): each counted, kept at the
      // minimum, in type order.
      if (w.ids !== undefined) {
        const ids = idList([...w.ids]);
        if (ids.length === 0) return page([]);
        ENTITY_LIST.lastPlan = "ids";
        return page(await this.sql`
          SELECT ${pick}, c.n
            FROM ob1_entities e CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM thought_entities m WHERE m.entity_id = e.id${f}) c
           WHERE e.id = ANY(${this.sql.array(ids, "TEXT")}::uuid[]) AND c.n >= ${w.minMentions}::int
           ORDER BY array_position(${types}::text[], e.entity_type)
           LIMIT ${w.limit}::int`);
      }
      // Counted first, then the page: the most mentioned (the brain's mentions under the filters, or a source key's by
      // migration 170's partial index), or the most recently seen of those a source's key names at least once. A count
      // reads every mention under its filters, so these hold only the entities with one: the most mentioned order
      // takes a minimum of 0 as 1.
      const min = Math.max(1, w.minMentions);
      if (w.order === "mentions") {
        // The page of counts first, then its entities: joined before the page, every entity counted read its row (6.3 s
        // at a million thoughts, 1.1 to 1.4 s counted first). A type is joined while counting, so only its mentions are
        // grouped; without one, no entity is read but the page's.
        ENTITY_LIST.lastPlan = "counted, most mentioned";
        const typed = w.types === null ? this.sql`` : this.sql` JOIN ob1_entities x ON x.id = m.entity_id AND x.entity_type = ANY(${types}::text[])`;
        const cut = after === null ? this.sql`TRUE` : this.sql`(c.n < ${after.n ?? 0}::int OR (c.n = ${after.n ?? 0}::int AND c.entity_id > ${after.id}::uuid))`;
        return page(await this.sql`
          WITH c AS (SELECT m.entity_id, count(*)::int AS n FROM thought_entities m${typed} WHERE TRUE${f} GROUP BY m.entity_id HAVING count(*) >= ${min}::int),
          p AS (SELECT c.entity_id, c.n FROM c WHERE ${cut} ORDER BY c.n DESC, c.entity_id ASC LIMIT ${w.limit}::int)
          SELECT ${pick}, p.n FROM p JOIN ob1_entities e ON e.id = p.entity_id ORDER BY p.n DESC, e.id ASC`);
      }
      if (key !== null && key.startsWith("source:") && w.minMentions >= 1) {
        ENTITY_LIST.lastPlan = "counted, a source's key";
        const cut = after === null ? this.sql`TRUE`
          : this.sql`(e.last_seen_at < ${after.at}::timestamptz OR (e.last_seen_at = ${after.at}::timestamptz AND e.id < ${after.id}::uuid))`;
        return page(await this.sql`
          WITH c AS (SELECT m.entity_id, count(*)::int AS n FROM thought_entities m WHERE TRUE${f} GROUP BY m.entity_id HAVING count(*) >= ${min}::int)
          SELECT ${pick}, c.n
            FROM c JOIN ob1_entities e ON e.id = c.entity_id
           WHERE e.entity_type = ANY(${types}::text[]) AND ${cut}
           ORDER BY e.last_seen_at DESC, e.id DESC
           LIMIT ${w.limit}::int`);
      }
      // The walk: the entities newest last_seen_at first by migration 170's (entity_type, last_seen_at DESC, id DESC)
      // index, each type's read from its place and the types merged, a window at a time, sized and bounded a call by
      // ENTITY_LIST, so no call reads every entity. An entity is kept when its mentions under the filters reach the
      // minimum, counted no further than the minimum; the page's own are then counted whole.
      ENTITY_LIST.lastPlan = "walk";
      // A minimum of 0 asks held(), whose statements are read only where the role may: one check for the call.
      const priority = w.minMentions === 0 ? await this.canReadPriorities() : false;
      const window = async (from: EntityListPosition | null, size: number, need: number) => {
        // The place as one row comparison, which the index (both its columns descending) reads as its condition: an OR
        // on the id was filtered row by row, so a cursor deep in a group of entities sharing one sighting (a writer
        // stamps all its entities with one time) read the group up to it (review pass 1, run: 22 ms a page 240,000
        // deep, 0.1 ms).
        const cut = from === null ? this.sql`TRUE` : this.sql`(x.last_seen_at, x.id) < (${from.at}::timestamptz, ${from.id}::uuid)`;
        // Each type read from its own run of the index, then merged: the index leads with the type, so a read of
        // several types by `= ANY` would sort every entity of them.
        const branches = [...(w.types ?? MENTION_TYPES)].map((t) => this.sql`(SELECT x.id, x.last_seen_at FROM ob1_entities x WHERE x.entity_type = ${t}::text AND ${cut} ORDER BY x.last_seen_at DESC, x.id DESC LIMIT ${size}::int)`)
          .reduce((a, b) => this.sql`${a} UNION ALL ${b}`);
        // The window's last entity, where the next starts, read in the window's own statement (PR 1's rule: read by a
        // second one, an entity seen again between the two moved it, and a page skipped one).
        const got = await this.sql`
          WITH win AS MATERIALIZED (SELECT u.id, u.last_seen_at FROM (${branches}) u ORDER BY u.last_seen_at DESC, u.id DESC LIMIT ${size}::int),
          hit AS (
            SELECT win.id, win.last_seen_at FROM win
             WHERE (SELECT count(*) FROM (SELECT 1 FROM thought_entities m WHERE m.entity_id = win.id${f} LIMIT ${w.minMentions}::int) k) >= ${w.minMentions}::int${w.minMentions === 0 ? this.sql` AND ${this.held("win.id", priority)}` : this.sql``}
             ORDER BY win.last_seen_at DESC, win.id DESC LIMIT ${need}::int)
          SELECT s.scanned, s.last_id, s.last_at, h.* FROM (
            SELECT (SELECT count(*)::int FROM win) AS scanned,
                   (SELECT v.id::text FROM win v ORDER BY v.last_seen_at ASC, v.id ASC LIMIT 1) AS last_id,
                   (SELECT v.last_seen_at::text FROM win v ORDER BY v.last_seen_at ASC, v.id ASC LIMIT 1) AS last_at) s
          LEFT JOIN LATERAL (
            SELECT ${pick}, (SELECT count(*)::int FROM thought_entities m WHERE m.entity_id = hit.id${f}) AS n
              FROM hit JOIN ob1_entities e ON e.id = hit.id
             ORDER BY hit.last_seen_at DESC, hit.id DESC) h ON true`;
        const scanned = Number(got[0]?.scanned ?? 0);
        const last: EntityListPosition | null = got[0]?.last_id == null ? null : { at: String(got[0].last_at), n: null, id: String(got[0].last_id) };
        return { rows: got.filter((r: Record<string, unknown>) => r.id != null), whole: scanned < size, last };
      };
      const out: Record<string, unknown>[] = [];
      let from = after, size = Math.min(ENTITY_LIST.maxWindow, Math.max(ENTITY_LIST.firstWindow, 4 * w.limit));
      for (let i = 0; i < ENTITY_LIST.windows; i++) {
        const got = await window(from, size, w.limit - out.length);
        out.push(...got.rows);
        // A full page, or the last entity read: nothing to say about where the walk stopped.
        if (out.length >= w.limit || got.whole || got.last === null) return page(out);
        from = got.last;
        size = Math.min(ENTITY_LIST.maxWindow, size * 4);
      }
      return page(out, from);
    } catch (e) {
      // A cursor's time Postgres cannot read is the caller's, as the entity read's is.
      if (!after?.at || !timeCastFailed(e)) throw e;
      const unread = await this.sql`SELECT ${after.at}::timestamptz`.then(() => false, (p: unknown) => (timeCastFailed(p) ? true : Promise.reject(p)));
      if (unread) throw new ListCursorRefused();
      throw e;
    }
  }

  async entityCounts(c: { types: readonly string[] | null; role?: string; extractionKey?: string }): Promise<EntityCounts> {
    const asked = [...(c.types ?? MENTION_TYPES)];
    const types = this.sql.array(asked, "TEXT");
    const f = this.mentionFilters(c.role ?? null, c.extractionKey ?? null);
    const typed = c.types === null ? this.sql`` : this.sql` JOIN ob1_entities e ON e.id = m.entity_id AND e.entity_type = ANY(${types}::text[])`;
    // The three counts as one statement, so one snapshot: read as three, an entity and its mention landing between them
    // counted it mentioned and not among the entities (review pass 1); read in a REPEATABLE READ transaction, a
    // connection lost mid-count left the transaction's promises rejected with no one to catch them (review pass 2, run).
    // - `e`: every entity of each type, mentioned or not (migration 170's index leads with the type).
    // - `t`: by type, each entity's mentions under the filters counted first (a source's key by migration 170's partial
    //   index, any other by 016's entity index), then joined to its type; an entity has one type, so the lines add up
    //   to the whole, the types asked read from them. One pass grouping by entity, role and type with distinct counts
    //   took 15 s at a million thoughts.
    // - `r`: by role, the mentions alone where every type is asked (no entity read), joined to the type where one is;
    //   no count of the entities in each role, which sorted every mention (8.5 s of 13.8 at a million thoughts).
    const rows = await this.sql`
      SELECT 'e' AS k, entity_type AS type, NULL::text AS role, count(*)::bigint AS n, NULL::bigint AS mentions
        FROM ob1_entities WHERE entity_type = ANY(${types}::text[]) GROUP BY entity_type
      UNION ALL
      SELECT 't', e.entity_type, NULL, count(*)::bigint, sum(c.n)::bigint
        FROM (SELECT m.entity_id, count(*)::bigint AS n FROM thought_entities m WHERE TRUE${f} GROUP BY m.entity_id) c
        JOIN ob1_entities e ON e.id = c.entity_id
       GROUP BY e.entity_type
      UNION ALL
      SELECT 'r', NULL, m.mention_role, count(*)::bigint, NULL
        FROM thought_entities m${typed} WHERE TRUE${f} GROUP BY m.mention_role`;
    const num = (v: unknown) => Number(v ?? 0);
    const of = (k: string) => rows.filter((r: Record<string, unknown>) => r.k === k);
    const entities = new Map<string, number>(of("e").map((r: Record<string, unknown>) => [String(r.type), num(r.n)] as const));
    const byType = new Map<string, Record<string, unknown>>(of("t").map((r: Record<string, unknown>) => [String(r.type), r] as const));
    const lines = asked.map((type) => ({ type, entities: entities.get(type) ?? 0, mentioned: num(byType.get(type)?.n), mentions: num(byType.get(type)?.mentions) }));
    const roleOrder = (r: string | null) => (r === null ? MENTION_ROLES.length : MENTION_ROLES.indexOf(r as (typeof MENTION_ROLES)[number]));
    return {
      types: lines,
      roles: of("r").map((r: Record<string, unknown>) => ({ role: textOrNull(r.role), mentions: num(r.n) }))
        .sort((a: { role: string | null }, b: { role: string | null }) => roleOrder(a.role) - roleOrder(b.role)),
      total: lines.reduce((t, l) => ({ entities: t.entities + l.entities, mentioned: t.mentioned + l.mentioned, mentions: t.mentions + l.mentions }), { entities: 0, mentioned: 0, mentions: 0 }),
    };
  }

  async entityPath(from: string, to: string, maxHops: number): Promise<EntityPath> {
    const [a] = idList([from]), [b] = idList([to]);
    const ends = idList([a ?? "", b ?? ""]);
    // One snapshot for the whole read, the ends, each step's count and neighbours and the path's names (review pass 5,
    // the maintainer's choice from a reader's prototype): a write while it runs is not seen, so each count is the rows its
    // side's read returns, the budget holds without a limit on the read, and the entities of a path found are there when
    // their names are read — no retry, no outcome for a graph that moved. A lost connection rejects the call alone.
    return await this.sql.begin("isolation level repeatable read read only", async (tx) => {
      const q = tx as unknown as typeof this.sql;
      const records = async (ids: string[]) => new Map<string, EntityRecord>((await q`SELECT id, entity_type, name, first_seen_at, last_seen_at FROM ob1_entities WHERE id = ANY(${this.sql.array(ids, "TEXT")}::uuid[])`)
        .map((r: Record<string, unknown>) => [String(r.id), normaliseEntityRecord(r)] as const));
      const known = await records(ends);
      const missing = [from, to].filter((x, i) => { const id = [a, b][i]; return id === undefined || !known.has(id); });
      if (missing.length || a === undefined || b === undefined) return { outcome: "none", entities: [], links: [], read: 0, missing, capReached: null };
      if (a === b) return { outcome: "found", entities: [known.get(a)!], links: [], read: 0, missing: [], capReached: null };
      const found = await this.pathSearch(q, a, b, maxHops);
      if (found.nodes === null) return { outcome: found.outcome, entities: [], links: [], read: found.read, missing: [], capReached: found.capReached };
      const names = await records(found.nodes);
      return { outcome: "found", entities: found.nodes.map((n) => names.get(n)!), links: found.links, read: found.read, missing: [], capReached: null };
    }) as EntityPath;
  }

  /**
   * The bounded path's search: breadth-first from both ends over 016's edges, either way round. Each step expands the
   * side whose frontier has fewer edge rows, each side counted from the from- and to-indexes no further than the rows
   * left — a hub is one entity and hundreds of thousands of rows, so the frontier's size alone expanded the hub first and
   * spent the budget there (measured) — and stops as the two meet, at `maxHops` (`capReached`), as a side has no entity
   * left to expand (no path at any length), or as its next step would read past the budget. `read` counts the rows of
   * the frontiers it expanded. Each hop's link is made from the rows its expanded end's step read (review pass 5: a
   * statement after the search read them again).
   */
  private async pathSearch(q: typeof this.sql, a: string, b: string, maxHops: number): Promise<{ nodes: string[] | null; links: EntityPathLink[]; outcome: "none" | "bound"; read: number; capReached: boolean | null }> {
    type Row = { via: string; other: string; relation: string; dir: "out" | "in"; confidence: string };
    const parents = [new Map<string, string | null>([[a, null]]), new Map<string, string | null>([[b, null]])];
    // Each entity a side reached, the rows between it and its parent, either way round: read when its parent expanded,
    // whose every row the search read, so a hop's link is read from them.
    const hopRows = [new Map<string, Row[]>(), new Map<string, Row[]>()];
    const sym = new Set<string>(SYMMETRIC_ENTITY_RELATIONS);
    // A hop's link, from its first entity's side: `turned` when that entity is the rows' `other` end (a hop on the `to`
    // side).
    const linkOf = (rows: Row[], turned: boolean): EntityPathLink => {
      const by = new Map<string, EntityPathLink>();
      for (const r of rows) {
        const direction = sym.has(r.relation) ? "both" : (r.dir === "out") !== turned ? "out" : "in";
        const k = `${r.relation} ${direction}`, l = by.get(k), c = Number(r.confidence);
        by.set(k, l ? { ...l, support: l.support + 1, confidence: Math.max(l.confidence, c) } : { relation: r.relation, direction, support: 1, confidence: c });
      }
      return [...by.values()].sort((x, y) => y.support - x.support || (x.relation < y.relation ? -1 : x.relation > y.relation ? 1 : 0) || (x.direction < y.direction ? -1 : x.direction > y.direction ? 1 : 0))[0];
    };
    const fronts = [[a], [b]], depth = [0, 0];
    let read = 0;
    const rows = async (front: string[], limit: number) => Number((await q`
      SELECT (SELECT count(*) FROM (SELECT 1 FROM ob1_entity_edges g WHERE g.from_entity_id = ANY(${this.sql.array(front, "TEXT")}::uuid[]) LIMIT ${limit + 1}::int) x)
           + (SELECT count(*) FROM (SELECT 1 FROM ob1_entity_edges g WHERE g.to_entity_id = ANY(${this.sql.array(front, "TEXT")}::uuid[]) LIMIT ${limit + 1}::int) y) AS n`)[0]?.n ?? 0);
    const walk = (side: number, from: string) => {
      const out: string[] = [];
      for (let at: string | null = from; at !== null; at = parents[side].get(at) ?? null) out.push(at);
      return out;
    };
    // Each side's count is kept until that side expands: the other's frontier is the same, and a count already past
    // the rows left is past them still (review pass 1: both were counted every step).
    const costs: (number | null)[] = [null, null];
    while (depth[0] + depth[1] < maxHops && fronts[0].length && fronts[1].length) {
      const left = ENTITY_PATH.budget - read;
      for (const k of [0, 1]) if (costs[k] === null) costs[k] = await rows(fronts[k], left);
      if (Math.min(costs[0]!, costs[1]!) > left) return { nodes: null, links: [], outcome: "bound", read, capReached: null };
      const side = costs[0]! <= costs[1]! ? 0 : 1;
      if (ENTITY_PATH.beforeExpand) await ENTITY_PATH.beforeExpand(fronts[side]);
      // Its neighbours either way round, a row an edge: in the snapshot, the rows its count saw, within the rows left. The
      // order sets each neighbour's parent, the first entity by id that reaches it; a repeat is passed over below.
      const next = await q`
        SELECT x.via, x.other, x.relation, x.dir, x.confidence::text AS confidence FROM (
          SELECT g.from_entity_id::text AS via, g.to_entity_id::text AS other, g.relation, 'out' AS dir, g.confidence FROM ob1_entity_edges g WHERE g.from_entity_id = ANY(${this.sql.array(fronts[side], "TEXT")}::uuid[])
          UNION ALL
          SELECT g.to_entity_id::text, g.from_entity_id::text, g.relation, 'in', g.confidence FROM ob1_entity_edges g WHERE g.to_entity_id = ANY(${this.sql.array(fronts[side], "TEXT")}::uuid[])) x
         ORDER BY x.other, x.via`;
      read += next.length;
      costs[side] = null;
      depth[side]++;
      const frontier: string[] = [];
      for (const r of next as Row[]) {
        if (!parents[side].has(r.other)) {
          parents[side].set(r.other, r.via);
          frontier.push(r.other);
        }
        if (parents[side].get(r.other) === r.via) hopRows[side].set(r.other, [...(hopRows[side].get(r.other) ?? []), r]);
      }
      // Met: the first entity reached, in the read's order, that the other side holds. The path runs from a through it
      // to b; each hop's rows were read when the end nearer its own side's root expanded.
      const met = frontier.find((n) => parents[1 - side].has(n));
      if (met !== undefined) {
        const towardA = walk(0, met).reverse(), towardB = walk(1, met);
        const nodes = [...towardA, ...towardB.slice(1)], meet = towardA.length - 1;
        const links = nodes.slice(0, -1).map((n, i) => (i < meet ? linkOf(hopRows[0].get(nodes[i + 1])!, false) : linkOf(hopRows[1].get(n)!, true)));
        return { nodes, links, outcome: "none", read, capReached: null };
      }
      fronts[side] = frontier;
    }
    // Both sides with entities still to expand: the hop cap ended it. A side with none: every entity its end reaches
    // was searched, so no path stands at any length (review pass 2: a nudge to a larger cap followed either).
    return { nodes: null, links: [], outcome: "none", read, capReached: fronts[0].length > 0 && fronts[1].length > 0 };
  }

  /**
   * SMD-2726 (SMD-3306 PR 7a-2b): each thought's standing judged relations, from both sides — the facets on it
   * (thought_facets' thought_id index; it the newer) and those naming it (084's target index; it the older) — under
   * the window's word, strongest first, the first `limit` after its position, and how many stand under the word. The
   * naming side is held to the ids as text too: joined on the expression alone, the planner misread its rows and
   * scanned every facet from a page of ten (review pass 1: 100 ms at 400k relations, 3 ms bounded).
   * `stale` reads the relation's lineage row (084: written with it, under its judge key) against the two texts now —
   * the answer consolidate.ts --list relations gives, read from a text's stored fingerprint where that is the one
   * judged. A thought with none is absent.
   */
  private async relationRows(ids: string[], w: RelationsWindow): Promise<Record<string, RelationsOf>> {
    if (ids.length === 0) return {};
    const after = w.after ?? null;
    const cut = after === null ? this.sql`TRUE`
      : this.sql`(rank, created_at, id) < (${after.rank}::numeric, ${after.at}::timestamptz, ${after.id}::uuid)`;
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql`
        WITH ids AS (SELECT DISTINCT unnest(${this.sql.array(ids, "TEXT")}::uuid[]) AS of),
        e AS (
          SELECT ids.of, f.id, f.payload->>'relation' AS relation, 'older' AS other_is, (f.payload->>'target')::uuid AS other,
                 f.thought_id AS newer, (f.payload->>'target')::uuid AS older, f.payload->>'judge_key' AS judge_key,
                 f.payload->>'confidence' AS confidence, f.created_at
            FROM ids JOIN thought_facets f ON f.thought_id = ids.of
           WHERE f.kind = 'relation' AND f.valid_until IS NULL AND f.payload->>'origin' = 'judged'
          UNION ALL
          SELECT ids.of, f.id, f.payload->>'relation', 'newer', f.thought_id,
                 f.thought_id, ids.of, f.payload->>'judge_key',
                 f.payload->>'confidence', f.created_at
            FROM ids JOIN thought_facets f ON f.payload->>'target' = ids.of::text
           WHERE f.kind = 'relation' AND f.payload->>'target' = ANY(${this.sql.array(ids, "TEXT")}::text[])
             AND f.valid_until IS NULL AND f.payload->>'origin' = 'judged'),
        w AS (
          SELECT e.*, COALESCE(round(e.confidence::numeric, 6), -1) AS rank FROM e
           WHERE ${w.relation ?? null}::text IS NULL OR e.relation = ${w.relation ?? null}::text),
        counted AS (SELECT of, count(*)::int AS total FROM w GROUP BY of),
        -- Ties go by when the relation was first recorded (the facet's created_at), which nothing moves: ordered by
        -- when it was last judged (pass 2), a kept re-judge between two pages moved a relation to before the cursor,
        -- never read (review pass 3: 16 in 75 walks), and every relation of a thought joined its lineage row (a hub of
        -- 50,000's fetch tripled). judgedAt is shown, from the lineage row, for the page alone.
        page AS (
          SELECT * FROM (
            SELECT w.*, row_number() OVER (PARTITION BY w.of ORDER BY rank DESC, created_at DESC, id DESC) AS n
              FROM w WHERE ${cut}) c
           WHERE n <= ${w.limit}::int),
        -- The page's relations with their lineage rows (084: written with each, under its judge key; unique per
        -- artifact).
        lined AS (
          SELECT page.*, d.id AS lineage, d.produced_at, d.input_fingerprints AS judged
            FROM page LEFT JOIN derivations d ON d.artifact_kind = 'relation' AND d.artifact_id = page.id AND d.produced_by = page.judge_key),
        -- A side is stale when its text's fingerprint is not the one judged. The stored fingerprint, where it is the
        -- one judged, settles it without hashing the text (review pass 2: 158 ms for ten 115 KB texts); where it is
        -- not, or is NULL, the text's hash decides, as the judge recorded it (review pass 3: a stored key out of step
        -- with its text read stale for good). Each thought needing its hash is hashed once a statement, however many
        -- relations on the page it stands in (review pass 4: an edited 200 KB hub's page of 101 hashed it 101 times,
        -- 2.9 ms each). A raw UPDATE of content that leaves the column at the judged key is the residue, as it is for
        -- 120's re-link.
        hashing AS (
          SELECT l.older AS id FROM lined l JOIN thoughts t ON t.id = l.older WHERE l.lineage IS NOT NULL AND t.content_fingerprint IS DISTINCT FROM l.judged[1]
          UNION
          SELECT l.newer FROM lined l JOIN thoughts t ON t.id = l.newer WHERE l.lineage IS NOT NULL AND t.content_fingerprint IS DISTINCT FROM l.judged[2]),
        hashed AS MATERIALIZED (SELECT t.id, content_fingerprint_of(t.content) AS fingerprint FROM hashing JOIN thoughts t ON t.id = hashing.id),
        -- Each thought's page aggregated once, and its count once, joined to the ids (review pass 2: a correlated read
        -- per id scanned the whole set for each, 1.8 s for a list page of 1,000). The other thought's head is sent only
        -- to a read that shows its title (review pass 4: a list page's would be thousands of heads dropped). The other
        -- thought is the older or the newer of the pair, as other_is says, so it is read from their joins.
        shown AS (
          SELECT lined.of, jsonb_agg(jsonb_build_object(
                   'id', lined.id::text, 'relation', lined.relation, 'other_is', lined.other_is,
                   'other_id', lined.other::text,
                   'other_created_at', CASE lined.other_is WHEN 'older' THEN tol.created_at ELSE tn.created_at END,
                   'other_content', CASE WHEN ${w.heads ?? true}::boolean THEN left(CASE lined.other_is WHEN 'older' THEN tol.content ELSE tn.content END, ${THREAD_HEAD_CHARS}::int) ELSE '' END,
                   'other_trust', CASE lined.other_is WHEN 'older' THEN tol.metadata ELSE tn.metadata END->>'trust',
                   'confidence', lined.confidence, 'judged_at', COALESCE(lined.produced_at, lined.created_at), 'rank', lined.rank::text, 'at', lined.created_at::text,
                   'stale', lined.lineage IS NOT NULL AND (
                     (tol.content_fingerprint IS DISTINCT FROM lined.judged[1] AND ho.fingerprint IS DISTINCT FROM lined.judged[1])
                     OR (tn.content_fingerprint IS DISTINCT FROM lined.judged[2] AND hn.fingerprint IS DISTINCT FROM lined.judged[2])))
                   ORDER BY lined.n) AS edges
            FROM lined
            JOIN thoughts tn ON tn.id = lined.newer
            JOIN thoughts tol ON tol.id = lined.older
            LEFT JOIN hashed ho ON ho.id = lined.older
            LEFT JOIN hashed hn ON hn.id = lined.newer
           GROUP BY lined.of)
        SELECT ids.of::text AS of, COALESCE(counted.total, 0) AS total, COALESCE(shown.edges, '[]'::jsonb) AS edges
          FROM ids LEFT JOIN counted ON counted.of = ids.of LEFT JOIN shown ON shown.of = ids.of`;
    } catch (e) {
      // A cursor's time Postgres cannot read is the caller's, as the thread read's is.
      if (!after || !timeCastFailed(e)) throw e;
      const unread = await this.sql`SELECT ${after.at}::timestamptz`.then(() => false, (p: unknown) => (timeCastFailed(p) ? true : Promise.reject(p)));
      if (unread) throw new ListCursorRefused();
      throw e;
    }
    const out: Record<string, RelationsOf> = {};
    for (const r of rows) {
      const total = Number(r.total ?? 0);
      if (total === 0) continue;
      const raw = typeof r.edges === "string" ? JSON.parse(r.edges) : r.edges;
      const edges = (Array.isArray(raw) ? raw : []).map((x: Record<string, unknown>) => normaliseRelationEdge(x)).filter((x: RelationEdge | null): x is RelationEdge => x !== null);
      out[String(r.of)] = { total, edges };
    }
    return out;
  }

  async logSearch(row: QuerySearchLog): Promise<void> {
    // Migration 034. Arrays bind as Postgres arrays and cast to their element
    // type; result_scores may carry nulls, which bind cleanly. filter is an
    // object, never a string (the jsonb rule at the top of this file).
    await this.sql`
      INSERT INTO query_log
        (kind, tool, agent_id, query, match_count, threshold, recency_weight, filter, result_ids, result_scores, arm, tier)
      VALUES
        ('search', ${row.tool}::text, ${row.agentId ?? null}::uuid, ${row.query}::text,
         ${row.matchCount}::int, ${row.threshold}::real, ${row.recencyWeight}::real,
         ${row.filter}::jsonb, ${toUuidArray(row.resultIds)}::uuid[], ${toRealArray(row.resultScores)}::real[],
         ${row.arm ?? null}::text, ${row.tier ?? null}::text)`;
  }

  async logActions(rows: QueryActionLog[]): Promise<void> {
    if (rows.length === 0) return;
    // The batch's contract — absent agent → NULL, every id a uuid, refused by
    // column before the statement — is normaliseActionRows (store.ts). One statement for one row or
    // forty: the tools, agents and targets as aligned arrays, unnested side by
    // side. The tool column binds through the driver's own sql.array (a quote,
    // a backslash, a comma and a brace carried intact — probed); the uuid
    // columns as by-hand literals, because sql.array renders a null element as
    // the text `null` and the agent column is nullable. The one writer of
    // action rows — a single-row VALUES twin was removed so there is one
    // INSERT shape to keep right (SMD-1719, fourth pass).
    const clean = normaliseActionRows(rows);
    // tier is the writing server's OB1_TIER — one server per batch, so it is a
    // scalar across the rows, not a per-row column (SMD-1806).
    const tier = rows[0]?.tier ?? null;
    await this.sql`
      INSERT INTO query_log (kind, tool, agent_id, target_id, tier)
      SELECT 'action', t.tool, t.agent_id, t.target_id, ${tier}::text
        FROM unnest(${this.sql.array(clean.map((r) => r.tool), "TEXT")}::text[],
                    ${toUuidArray(clean.map((r) => r.agentId))}::uuid[],
                    ${toUuidArray(clean.map((r) => r.targetId))}::uuid[]) AS t(tool, agent_id, target_id)`;
  }

  /**
   * The durable backing store for the async job registry (SMD-2318, migration
   * 069's `jobs` table). Timestamps cross as epoch ms (the public shape), so the
   * writes convert to timestamptz with to_timestamp and the read back with
   * extract(epoch …). The upsert freezes a terminal row: `WHERE jobs.ended_at IS
   * NULL` on the conflict path means a late write after the startup reconcile (or
   * any out-of-order arrival the per-record chain did not already serialize)
   * cannot move a finished job back to a live state.
   */
  jobSink(door: string): JobSink {
    const sql = this.sql;
    return {
      async write(row: JobRow): Promise<void> {
        await sql`
          INSERT INTO jobs (id, kind, owner_key_hash, actor, status, progress, result, error, created_at, started_at, ended_at, updated_at, door)
          VALUES (
            ${row.id}::uuid, ${row.kind}, ${row.ownerKeyHash}, ${row.actor}, ${row.status},
            ${row.progress ?? null}::jsonb,
            ${row.result ?? null}::jsonb,
            ${row.error ?? null}::jsonb,
            to_timestamp(${row.createdAt}::double precision / 1000.0),
            to_timestamp(${row.startedAt ?? null}::double precision / 1000.0),
            to_timestamp(${row.endedAt ?? null}::double precision / 1000.0),
            now(),
            ${door}
          )
          ON CONFLICT (id) DO UPDATE SET
            status     = EXCLUDED.status,
            progress   = EXCLUDED.progress,
            result     = EXCLUDED.result,
            error      = EXCLUDED.error,
            started_at = EXCLUDED.started_at,
            ended_at   = EXCLUDED.ended_at,
            updated_at = now()
          WHERE jobs.ended_at IS NULL`;
      },
      async read(ownerKeyHash: string, id: string): Promise<PublicJob | null> {
        // A non-uuid id would throw on the ::uuid cast; the poll answers it as an
        // unknown id (null → the route's 404), not a 500.
        if (!UUID_RE.test(id)) return null;
        const rows = await sql`
          SELECT id, kind, status, actor, progress, result, error,
                 (extract(epoch FROM created_at) * 1000)::bigint AS created_ms,
                 (extract(epoch FROM started_at) * 1000)::bigint AS started_ms,
                 (extract(epoch FROM ended_at)   * 1000)::bigint AS ended_ms
            FROM jobs
           WHERE id = ${id}::uuid AND owner_key_hash = ${ownerKeyHash}`;
        const r = rows[0];
        if (!r) return null;
        return {
          jobId: String(r.id),
          kind: String(r.kind),
          status: String(r.status) as JobStatus,
          actor: String(r.actor),
          createdAt: Number(r.created_ms),
          ...(r.started_ms != null ? { startedAt: Number(r.started_ms) } : {}),
          ...(r.ended_ms != null ? { endedAt: Number(r.ended_ms) } : {}),
          ...(r.progress != null ? { progress: r.progress as JobProgress } : {}),
          ...(r.result != null ? { result: r.result } : {}),
          ...(r.error != null ? { error: r.error as { message: string; code?: string } } : {}),
        };
      },
      async reconcileRunningLost(): Promise<number> {
        const rows = await sql`
          UPDATE jobs
             SET status     = 'lost',
                 ended_at   = now(),
                 updated_at = now(),
                 error      = ${{ message: "the server restarted before the job finished; re-run it (a detached run does not survive a restart)", code: "SERVER_RESTARTED" }}::jsonb
           WHERE status IN ('pending', 'running')
             AND door = ${door}
          RETURNING id`;
        return rows.length;
      },
    };
  }

  /**
   * A plugin's transaction (SMD-2310), on a connection logged in as the
   * plugin's own login role (db/plugin-logins.mjs's pluginIdents, SMD-2756),
   * then SET LOCAL ROLE to the plugin's role with its schema first on the path,
   * as the migrator made them: its tables are named bare, and the core's are
   * Postgres's to refuse. SQL that undoes the role lands on the login role,
   * which holds nothing on the core either, and may SET ROLE to its own
   * plugin's role alone, so no other plugin's tables — the boundary is
   * Postgres's, not the code's good behaviour (review pass 1 of PR 3). The
   * plugin is handed a tagged template alone: no unsafe(), no second
   * transaction.
   */
  pluginTx<T>(plugin: string, fn: (sql: PluginSql) => Promise<T>): Promise<T> {
    if (!PLUGIN_NAME_RE.test(plugin) || plugin.length > 32) return Promise.reject(new Error(`${JSON.stringify(plugin)} is not a plugin name`));
    const { schema, role, login } = pluginIdents(plugin);
    if (!this.pluginPassword) return Promise.reject(new Error(`a plugin's tables need OB1_PLUGIN_DB_PASSWORD, the secret the password of ${login}, the login role the migrator made, is derived from`));
    let pool = this.pluginPools.get(plugin);
    if (!pool) {
      let loginUrl: string;
      try {
        loginUrl = pluginLoginUrl(this.url, plugin, this.pluginPassword);
      } catch (e) {
        return Promise.reject(e);
      }
      pool = new SQL({ url: loginUrl, max: PLUGIN_POOL_SIZE });
      this.pluginPools.set(plugin, pool);
    }
    return pool.begin(async (tx: SQL) => {
      // The pool's own login, once: plugin SQL never runs on the server's role (PR 3 review pass 2).
      if (!this.pluginLogins.has(plugin)) {
        const [{ who }] = (await tx`SELECT session_user AS who`) as { who: string }[];
        if (who !== login) throw new Error(`plugin ${plugin}'s pool logged in as ${who}, not ${login}`);
        this.pluginLogins.add(plugin);
      }
      // No role: a plugin with no migrations, or one the migrator has not run
      // for — said as that, not as Postgres's bare "does not exist".
      await tx.unsafe(`SET LOCAL ROLE ${quoteIdent(role)}`).catch((e: Error) => {
        throw /does not exist/.test(e.message)
          ? new Error(`plugin ${plugin} has no role ${role}: ctx.db reaches the tables its migrations make (plugins/${plugin}/migrations/), and the migrator makes the role when it applies them`)
          : e;
      });
      await tx.unsafe(`SET LOCAL search_path TO ${quoteIdent(schema)}, public`);
      // A template's own strings array alone: frozen, with its frozen raw
      // twin — an array built at run time is text, not a template.
      const query: PluginSql = (strings, ...values) => {
        if (!Object.isFrozen(strings) || !Array.isArray(strings.raw) || !Object.isFrozen(strings.raw)) throw new Error("ctx.db's sql is a tagged template: sql`…`");
        return tx(strings, ...values) as never;
      };
      return fn(query);
    }).catch((e: Error) => {
      // A pool that never logged in, refused its login: a plugin with no
      // migrations, or one the migrator has not run for, has no login role
      // (SMD-2756) — said as that, not as Postgres's bare refusal, which says
      // the same for a role made under another secret.
      throw !this.pluginLogins.has(plugin) && /password authentication failed|role ".*" does not exist/.test(e.message)
        ? new Error(`plugin ${plugin} cannot log in as ${login}: ctx.db reaches the tables its migrations make (plugins/${plugin}/migrations/), and the migrator makes the role, its password derived from OB1_PLUGIN_DB_PASSWORD, when it applies them — or the role was made under another secret (${e.message})`)
        : e;
    }) as Promise<T>;
  }

  async close(): Promise<void> {
    await Promise.all([this.sql.close(), ...(this.lockSql ? [this.lockSql.close()] : []), ...(this.runSql ? [this.runSql.close()] : []), ...(this.runEndSql ? [this.runEndSql.close()] : []), ...[...this.pluginPools.values()].map((pool) => pool.close())]);
  }
}
