// The MCP layer's words (SMD-2283): each tool's reply rendered from the typed
// answer core/ returns — the same text the tools have always said, with the
// answer beside it as `structuredContent`. Nothing here reads the store, calls a
// model or decides a rule; a sentence that needs a fact gets it from the value
// or the refusal it is handed.
//
// Claude Code, VS Code and Codex hand the model `structuredContent` alone when a
// result carries it (claude-code issue 55677, vscode issue 290063, codex issue
// 10334). So a tool whose text is prose answers `{ ...fields, text }`: its text,
// which every word a thought, a key or a judge wrote reaches the model through,
// cleaned and bounded by the renderer as it always was; and beside it only
// fields that cannot carry such words — ids, timestamps, counts, scores,
// booleans, enum codes (review pass 5: passes 2–5 each found another field the
// value showed more of, or less cleanly, than the text). A refusal or a fault
// answers the same way. A tool whose text is its value's JSON (the ChatGPT
// shapes, the pages, the job records, the worker actions) answers the value
// itself, which says exactly what its text does. The core's values keep
// everything, for the REST core (SMD-2284).

import { displayDate } from "./thoughts.ts";
import { movedWords, typesOf, type Moved } from "./stated-status.ts";
import { PASS_SETTLED_PREFIX, REASON_MAX, snipText } from "./consolidate.ts";
import { cutByCodePoint, LINE_BREAK, oneLine, UNSHOWN, visibleIn } from "./one-line.ts";
import { PART_WORDS, PARTS_LISTING_HINT } from "./consolidate-decide.ts";
import type { ActorStamp, AgendaBlockedAbove, AgendaItem, AuditChange, ClosedTicket, DryRunClaimResult, ListedReviewer, LoggedSearchPage, OverrideFinding, OverrideMark, PriorityAssertion, PriorityItem, PriorityTerm, ProposalSide, ProposalWriter, RelationWord, ReleaseLeasesResult, RetryFailedResult, SupersessionProposal, ThoughtHybridMatch, ThoughtIdPage, ThoughtStats, UnreviewedMark, WorkClaim } from "./store.ts";
import { TEXT_PAGE } from "./store.ts";
import type { ClaimBehind, ClaimStamp, ClaimWaiting, ReviewItem } from "./store.ts";
import type { AgendaNeighbour, NeighbourClaim, NeighbourRelation, WaitingUnread } from "./store.ts";
// A type alone: a value from core/neighbours.ts would bring reads.ts, and through it zod, into the import graph of
// every db/ and evals/ file that imports this one (the boyscout's first try; test-server's dependency row).
import type { ClaimedNeighboursCode, ClaimedNeighboursResult, NeighboursUnread } from "./core/neighbours.ts";
import type { JobHandle, PublicJob } from "./jobs.ts";
import { deniedObject, renderBrainInfo, type BrainRecord, type TaskStatusResult } from "./brain-info.ts";
import { INGESTED_NOTICE, ingestedNotice, SAID_BY, TRUST } from "./core/filter.ts";
import { parseEntitiesCursor, parseEntityCursor, parseListCursor, parsePartsCursor, parseProposalCursor, parseRelationsCursor, parseThoughtEntitiesCursor, parseThreadCursor } from "./core/list-cursor.ts";
import type { EntityCountsResult, EntityListResult, EntityPathResult, EntityResult, ThoughtEntitiesResult } from "./core/graph.ts";
import type { EntityNeighbour, EntityPathLink } from "./store.ts";
import type { ThoughtWindow } from "./store.ts";
import { startsLater, windowEnded, windowMark } from "./window-words.ts";
import type { ValidAtRead } from "./core/windows.ts";
import { judgeKeyText, PASS_KEY_CHARS } from "./pass-key.ts";
import { adviceFor, type EmbeddingProviderError } from "./core/provider-refusal.ts";
import { EVIDENCE_LIMITS, failure, META_BYTES_MAX, META_DEPTH_MAX, META_KEYS_MAX, META_SCALAR_KEYS, META_VALUE_MAX, TICKET_META_KEYS_TEXT, ok, refusalValue, type HeldClaim, type Outcome, type Refusal, type RefusalCode } from "./core/refusal.ts";
import type { ClearPriorityCode, ClearPriorityResult, PriorityHistoryCode, PriorityHistoryResult, SetPriorityCode, SetPriorityResult } from "./core/priority.ts";
import type { AgendaAnswer, AgendaCode } from "./core/agenda.ts";
import type { ReviewListAnswer, ReviewListCode } from "./core/review.ts";
import type { WeightsSet, WeightsSetCode } from "./core/weights.ts";
import type { FindingReviewCode, FindingReviewed, FindingsListed } from "./core/findings.ts";
import type { FindingItem, FindingStatement, PriorityFinding } from "./store.ts";
import type { DecideItemCloseCode, DecideItemCloseResult, ItemHistoryCode, ItemHistoryResult, ListItemsCode, ListItemsResult, OpenItemCode, OpenItemResult, ProposeItemCloseCode, ProposeItemCloseResult, SetItemStatusCode, SetItemStatusResult, UpdateItemCode, UpdateItemResult } from "./core/items.ts";
import type { ItemProposal, OpenItem, OpenItemEvent } from "./open-items.ts";
import type { CaptureDeliverableCode, CaptureDeliverableResult, CaptureSummary, DeliverableHistoryCode, DeliverableHistoryResult, VerifyDeliverableCode, VerifyDeliverableResult } from "./core/deliverables.ts";
import type { Deliverable, DeliverableEvent, DeliverableVerification } from "./deliverables.ts";
import type { ApproveTicketCode, ApproveTicketResult, TicketApprovalsCode, TicketApprovalsResult, WithdrawTicketApprovalCode, WithdrawTicketApprovalResult } from "./core/approvals.ts";
import type { Approval, TextClass, TextSource } from "./approvals.ts";
import type { ProvenanceRecord, ProvenanceWriter } from "./text-provenance.ts";
import type { RecordTicketTextCode, RecordTicketTextResult, TicketTextProvenanceCode, TicketTextProvenanceResult, WithdrawTicketTextCode, WithdrawTicketTextResult } from "./core/text-provenance.ts";
import type { ValidityCode, ValidityResult } from "./core/validity.ts";
import type { HitVersion } from "./core/versions.ts";
import type { LeftOut, ReasonCount } from "./core/eligible-read.ts";
import type { IneligibleReason } from "./core/eligible.ts";
import type { RevalidateCode, RevalidateResult, RevalidatedThought } from "./core/revalidate.ts";
import { reasonWords } from "./core/eligible.ts";
import type { ThoughtDependentsCode, ThoughtDependentsResult, ThoughtSupportCode, ThoughtSupportResult } from "./core/support.ts";
import { DEPENDENTS_MAX, type SupportFault, type SupportWrite } from "./support.ts";
import type { ThoughtProvenanceRead } from "./thought-provenance.ts";
import type { UpstreamEntry, UpstreamsFault, UpstreamsWrite } from "./upstreams.ts";
import type { ThoughtUpstreamsCode, ThoughtUpstreamsResult, WithdrawUpstreamCode, WithdrawUpstreamResult } from "./core/upstreams.ts";
import type { ThoughtImpactCode, ThoughtImpactResult } from "./core/impact.ts";
import { IMPACT_DEPTH_MAX, IMPACT_WORK_MAX, type ImpactEntry } from "./impact.ts";
import { MARK_READ_FAILED, type MarkUnread, type ValidityFound, type ValidityPart, type ValidityRecord, type ValidityThought } from "./validity.ts";
import { closedBySync, TAKEN_OVER, type ClaimLapse, type ClaimWorkCode, type ClaimWorkResult, type SetClaimWaitingCode, type SetClaimWaitingResult, type CapSet, type CapSetCode, type HolderRelease, type HolderReleaseCode, type ListClaimsResult, type ReleaseClaimCode, type ReleaseClaimResult, type RenewClaimCode, type RenewClaimResult } from "./core/claims.ts";
import type { ListenEndCode, ListenEndOrdered } from "./core/listen.ts";
import type { ReleaseLeasesCode, RetryFailedCode, RunWorkerCode } from "./core/workers.ts";
import type { SubjectRepoSet, SubjectRepoSetCode, ThreadResult, ThreadShown } from "./core/threads.ts";
import type { MentionsCode, MentionsRecorded } from "./core/mentions.ts";
import { MENTION_SOURCE_RE } from "./mentions.ts";
import { subjectKeyValid } from "./subject.ts";
import { subjectRepoValid } from "./subject-repo.ts";
import type { RelationShown, RelationsResult } from "./core/relations.ts";
import type { SettledMark, SettledShown } from "./core/settled.ts";
import { PARTS_ON_FETCH } from "./parts-on.ts";
import type { ChangesResult, ClaimedOn, FetchedThought, PriorityOn, KeywordResult, ListThoughtsResult, PartsResult, PriorityRanking, ProposalsResult, QueryVectorFailed, SearchHit, SearchResult, SearchThoughtsResult, WorkerStatusResult } from "./core/reads.ts";
import type { PlanContextResult, PlanGap } from "./core/plan.ts";
import { marksOn, showsFailure, type Markable, type MarkItem, type Marks } from "./core/marks.ts";
import type { Captured, Deleted, EvidenceAppended, EvidenceCode, ForgetCode, Forgotten, GroundingReport, HeadWindow, KeptKey, PartReview, PartReviewCode, ProposalReview, ProposalReviewCode, StampReset, StampResetCode, Updated } from "./core/writes.ts";
import type { CapturedWindow, EditedWindow } from "./core/windows.ts";
import type { Reviewer } from "./proposal-review.ts";
import { holderOf, PART_GROUP_WORDS, PART_STATUSES, PARTS_LISTING_MISSING, partGroupOf, sideQuote, type PartGroup, type PartQuote, type PartSide, type PartStatus, type SettledPart } from "./part-listing.ts";
import { PART_REVIEW_MISSING } from "./part-review.ts";
import { PROPOSAL_STATUS_WORDS } from "./store.ts";
import { PROPOSAL_VERDICT_SAID, proposalVerdictOf, proposalVerdictSaid, proposalVerdictWords, VERDICT_UNKNOWN_WORDS } from "./proposal-verdict.ts";
import type { PluginOutcome } from "./plugin-sdk.ts";

/** A tool's reply: the text a model reads and the typed answer a program reads (SMD-1978's `structuredContent`, now every tool's). */
export type Reply = { content: { type: "text"; text: string }[]; isError?: true; structuredContent: Record<string, unknown> };

/** A prose tool's safe fields, picked from its value — ids, timestamps, numbers, booleans, enum codes; `guard` holds every string to that. */
type Safe<T> = (v: T) => object;
/** A tool whose text is its value's JSON: the value itself (the spec's structured-plus-serialized shape). */
const AS_JSON = Symbol("the value is the text's JSON");
/** brain_info: its whole record beside the table — the server's and the database's own facts, versions included, so not held to tokens. Its one value from thoughts' metadata, the board-sync watermark, is held to a UTC instant by its read (brain-info.ts's BOARD_SYNC_SQL and boardSyncValue), and the workers' heartbeats, from ob1_config rows a worker role writes, to counts, enums, bounded tokens and the sleep scheduler's held thought ids, each held to a uuid (parseHeartbeats, parseHeld). task_status's states are built from those same rows and the coordinator's, read as strictly (parseCoordinator). */
const AS_RECORD = Symbol("the value is the server's own record");

/** An outcome in the tool's words — its value's text, or its refusal's — with the text inside the value, last, so no field can stand in for it. */
function render<T extends object>(o: Outcome<T>, value: (v: T) => string, refusal: (r: Refusal) => string, safe: Safe<T> | typeof AS_JSON | typeof AS_RECORD): Reply {
  if (!o.ok) {
    const text = refusal(o.refusal);
    return { content: [{ type: "text", text }], isError: true, structuredContent: { ...(guard(refusalValue(o.refusal)) as object), text } };
  }
  const text = value(o.value);
  const v = o.value as Record<string, unknown>;
  return { content: [{ type: "text", text }], structuredContent: safe === AS_JSON ? { ...v } : safe === AS_RECORD ? { ...v, text } : { ...(guard(safe(o.value)) as object), text } };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An id as a core writes one, Postgres's text of a uuid: lower case alone. A reader that looks an id up as written asks this. */
const UUID_AS_SENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** store.ts's isoTimestamp forms: toISOString (an extended year included) and Postgres's infinities. */
const TIME = /^(?:[+-]?\d{4,6}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?|-?infinity)$/;
/** An enum word or code: one token, no space, no punctuation a sentence needs. */
const TOKEN = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
/** An embedding as `<model>@<dim>` (qwen3-embedding:4b@1024, an OpenAI or Ollama name, Cloudflare's leading @): no space, so no sentence. */
const EMBEDDING_ID = /^[@A-Za-z0-9][A-Za-z0-9._:\/@+-]{0,119}@[0-9]{1,6}$/;
/** A key's name, as a claim's holder: printable, no space, bounded. */
const HOLDER = /^[!-~]{1,200}$/;
/** A provenance source's ref in a shape 176 checks: a sha, a pull request (`12`, `owner/repo#12`, owner and repo within GitHub's 39 and 100 characters), a uuid, a ticket key (review pass 3). */
const SOURCE_REF = /^(?:[0-9a-f]{7,40}|(?:[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}#)?[1-9][0-9]{0,9}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9})$/;
/**
 * A field named for a time holds a time; one named for a thought or a row holds a uuid; any other string an enum token.
 * The open items' refusals name their thought, item and proposal by its uuid alone (SMD-3785: held to a token, which
 * needs a leading letter, a digit-led uuid was nulled); ITEM_NOT_FOUND's and ITEM_NOT_YOURS's `item` is an object,
 * whose `key` its own rule holds.
 */
const TIME_KEY = /(?:At|_at)$|^(?:since|oldest|newest|notBefore)$/;
const ID_KEY = /^(?:id|after|cursor|supersedes|supersededBy|supersedesBefore|supersedesAfter|duplicateOf|fingerprintHeldBy|onto|heldKey|byClientKey|clientKey|thought|item|proposal)$|Ids?$/;
/** A stated window's time where only the database reads it (SMD-2011 PR 3): a local clock and its region, which carries no sentence. */
const REGION_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?\s{1,3}[A-Za-z0-9_+-]{1,40}(?:\/[A-Za-z0-9_+-]{1,40}){1,3}$/;
/** A sha256 in hex, as forget_thought's evidence names the record a thought was ingested as (139): no sentence fits. */
const SHA256 = /^[0-9a-f]{64}$/;
/** A thought's content fingerprint as a version carries it (SMD-3900 PR 2): the stored key, which a write outside the brain's functions may leave in capitals. */
const FINGERPRINT = /^[0-9a-f]{64}$/i;

/**
 * A listing's cursor as the listing's own picker vouches for it (SMD-4829), where its value is picked: the string the
 * core made, whole (one with white space around it is none: SMD-2995's review pass 2), which the listing's own parser
 * reads, so it holds tokens, a pass key, a timestamp's text, numbers and uuids, and no sentence. The guard passes it as
 * the string it is. The guard knew a cursor by a chain of every listing's parser, kept by hand beside them, and nulled
 * one none of them read: `cursor: null` is the value's own word for "no page follows", so a listing whose parser nobody
 * added there would have answered it while its text printed the cursor, and a program paging by the value stopped after
 * one page with no error (the sixth review of OB1 PR 896, its run with the settled parts' parser taken out). A cursor
 * a picker hands over unvouched is held as any id is, to a uuid (thought_changes' is one), and test-server's row over
 * every tool that takes an `after` fails a listing whose cursor does not reach its value.
 */
class VouchedCursor {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
const vouchedCursor = (cursor: string | null, parse: (raw: string) => unknown): VouchedCursor | null =>
  typeof cursor === "string" && cursor === cursor.trim() && parse(cursor) !== null ? new VouchedCursor(cursor) : null;

/**
 * The rule at the chokepoint (review pass 6): every string a picker hands over
 * is held to the shape its field's name promises — a time, a uuid, or one enum
 * token — and any other string becomes null. A picker that lists a field whose
 * type says timestamp but whose source is a thought's metadata (prefer_current's
 * `window.syncedAt`, `max(metadata->>'linear_updated_at')` over the corpus)
 * cannot carry a sentence through: the guard reads the value, not the type.
 */
function guard(v: unknown, key = ""): unknown {
  // A listing's cursor (SMD-2995, SMD-3249): not a uuid, but held to its own listing's shape, which carries no
  // sentence, by the picker that vouched for it (vouchedCursor, SMD-4829).
  if (v instanceof VouchedCursor) return v.text;
  // A proposal's pass (SMD-3248): held to pass-key.ts's one rule — one token, no space, so no sentence — the rule the
  // input took it by (review pass 4: a full-shape guard nulled keys the input admitted).
  if (typeof v === "string" && key === "judgeKey") return PASS_KEY_CHARS.test(v) ? v : null;
  // A claim's holder (SMD-3598): a key's name — an OAuth principal's `oauth:<sub>+<client>` too — held to no space, so no sentence.
  if (typeof v === "string" && key === "holder") return HOLDER.test(v) ? v : null;
  // A setting's setter (set_priority_weights, set_work_claim_cap, set_subject_repo): a key's name too (review pass 1 of
  // SMD-3887 PR 3b-2: the token rule nulled `claude-code@laptop` and an OAuth principal).
  if (typeof v === "string" && key === "setBy") return HOLDER.test(v) ? v : null;
  // An order's maker and the caller it names (end_listen_streams, SMD-4493 PR 3a): each a key's name, held as a claim's
  // holder is, to printable ASCII with no space, 200 characters at most. An order takes its caller's name as given, so
  // any other name is nulled here; the text has it whole, in quotes.
  if (typeof v === "string" && (key === "orderedBy" || key === "caller")) return HOLDER.test(v) ? v : null;
  // A provenance source's ref (176, SMD-5001): kept in the shapes 176 itself checks (a commit's sha, a pull request,
  // a thought's uuid, a ticket key), which carry no sentence; any other ref (a URL, a comment) is nulled, the text
  // quoting it. A record's writer is a key's name, held as a claim's holder is (review pass 2).
  if (typeof v === "string" && key === "ref") return SOURCE_REF.test(v) ? v : null;
  if (typeof v === "string" && key === "writer") return HOLDER.test(v) ? v : null;
  // The record a source was found outside in: its uuid, which withdraw_ticket_text takes.
  if (typeof v === "string" && key === "record") return UUID.test(v) ? v : null;
  // REFUSED_WINDOW_ORDER's two times (SMD-2011 PR 3): each a time, or a region's clock as it was sent.
  if (typeof v === "string" && (key === "validFrom" || key === "validUntil")) return TIME.test(v) || REGION_TIME.test(v) ? v : null;
  // A priority item's key (SMD-3664): a uuid, which carries no sentence; a ticket's key is a token already.
  if (typeof v === "string" && key === "key" && UUID.test(v)) return v;
  // A work thread's key (SMD-3306 PR 7a-2a): a ticket's, a pull request's or a version's shape; a phrase's is nulled.
  if (typeof v === "string" && key === "key" && shapedKey(v)) return v;
  // set_subject_repo's repository, now and before (SMD-3887 PR 3b-2): 153's `<owner>/<repo>`, which carries no sentence,
  // beside the token any field takes, so another tool's `previous` keeps its word (review pass 1).
  if (typeof v === "string" && (key === "repo" || key === "previous") && subjectRepoValid(v)) return v;
  // record_thought_mentions' source (SMD-3339 PR 2): 162's one lower-case word, which carries no sentence, up to 63
  // characters where a token holds 40; beside the token any field takes, so another tool's `source` keeps its word.
  if (typeof v === "string" && key === "source" && MENTION_SOURCE_RE.test(v)) return v;
  // A mention's recording pass (SMD-2993 PR 1): an extraction key, held to pass-key.ts's rule — one token, no space,
  // so no sentence — as the entity read's input took it.
  if (typeof v === "string" && key === "extractionKey") return PASS_KEY_CHARS.test(v) ? v : null;
  // entity_path's two ends (SMD-2993 PR 3): entity ids, held as uuids (review pass 1: the token rule, which needs a
  // leading letter, nulled the 10 ids in 16 that start with a digit); beside the token any field takes, so another
  // tool's `from` and `to` keep their word — ILLEGAL_TRANSITION's statuses (review pass 2).
  if (typeof v === "string" && (key === "from" || key === "to")) return UUID.test(v) || TOKEN.test(v) ? v : null;
  // An embedding's id (SMD-4212's little gap): the server's own setting, `<model>@<dim>`, held to no space, so no sentence.
  if (typeof v === "string" && (key === "embeddingId" || key === "measuredOn")) return EMBEDDING_ID.test(v) ? v : null;
  if (typeof v === "string" && key === "identitySha256") return SHA256.test(v) ? v : null;
  // A result's version (SMD-3900 PR 2): its fingerprint, 64 hex digits in either case, as revalidate takes one.
  if (typeof v === "string" && key === "fingerprint") return FINGERPRINT.test(v) ? v : null;
  // Who decided a settled part, in list_settled_parts' value (SMD-4446 PR 3b-2, the maintainer's word of 2026-12-15:
  // the value gave the time of a part's decision, which a later decision passes back, without who made it or with
  // what note, both of which were in the text alone). The reviewer's `name` is a key's name, held as a claim's holder
  // is, to printable ASCII with no space: any other is nulled, and the text has it whole. Only under `reviewer`:
  // another field named `name` keeps the token's rule.
  if (key === "reviewer" && v !== null && typeof v === "object" && !Array.isArray(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "name" && typeof x === "string" ? (HOLDER.test(x) ? x : null) : guard(x, k)]));
  }
  // …and the note: a reviewer's words, the one sentence a prose tool's value carries beside the reply's own text.
  // Held here, whatever a picker hands over, to what the text's `note:` line prints: one line, no control character,
  // cut at the listing's bound (snipText).
  if (typeof v === "string" && key === "reviewNote") return snipText(v, PROPOSAL_TEXT_MAX);
  // A read's valid instant (SMD-2011 PR 2b): `validAt.at` a time; its counts are numbers, which pass as they are.
  if (key === "validAt" && v !== null && typeof v === "object" && !Array.isArray(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" && k === "at" ? (TIME.test(x) ? x : null) : guard(x, k)]));
  }
  // A result's valid window (SMD-2011 PR 2a): `from` and `until` times, `closedBy` a thought's uuid. Only under
  // `window`, and only those three: entity_path's `from` keeps its own rule, and search_thoughts' own `window`
  // (prefer_current's, 059) its keys' rules.
  if (key === "window" && v !== null && typeof v === "object" && !Array.isArray(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" && (k === "from" || k === "until" || k === "statedUntil" || k === "endDropped") ? (TIME.test(x) ? x : null)
      : typeof x === "string" && k === "closedBy" ? (UUID.test(x) ? x : null) : guard(x, k)]));
  }
  if (typeof v === "string") return (TIME_KEY.test(key) ? TIME : ID_KEY.test(key) ? UUID : TOKEN).test(v) ? v : null;
  if (Array.isArray(v)) return v.map((x) => guard(x, key));
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, guard(x, k)]));
  return v;
}

/** A refusal a tool's renderer has no sentence for — a code it does not return. Not reached; said rather than thrown. */
const unknownRefusal = (r: Refusal) => `Refused: ${r.code}`;

/**
 * An embedding call that failed where nothing could be done without it (SMD-2892): the provider, the setting to
 * check, and — to a key that can read — where it is and its own words. `Error:` while it is away (the same call lands
 * once it answers), `Refused:` on its other answers (an operator's to mend), as the session hook's prose rule reads them.
 */
function providerErrorText(r: EmbeddingProviderError, what: string): string {
  const at = r.base ? `the embedding provider at ${r.base}` : "the brain's embedding provider";
  if (r.retryable) return `Error: ${what} was not done — ${at} is unavailable: ${r.detail}. The same call can land once it answers.`;
  const said = r.provider ? ` It said: ${JSON.stringify(oneLine(snipText(r.provider, 200)))}` : "";
  return `Refused: ${what} was not done — ${at} ${r.detail.replace(/^it /, "")}. ${adviceFor(r)}${said}`;
}

/**
 * A fault an operation threw — the store down, a missing migration — said as
 * the tool has always said it: `lead` (`Error: `, or update/delete's
 * `<tool> failed: `), the message, and the tool's hint for it when it has one.
 * Beside it the verdict: the fault's own (`failure()`: FAILED, unclassified,
 * no `retryable` until SMD-2461), or one a tool states for itself — capture's
 * STORE_UNAVAILABLE, retryable (SMD-1978). The message and hint ride the text
 * alone. A thrown non-Error (a string, undefined, an object that cannot be
 * printed) is said as itself where it can be, and never throws here.
 */
export function failed(err: unknown, { hint, lead = "Error: ", verdict }: { hint?: (msg: string) => string; lead?: string; verdict?: { code: "STORE_UNAVAILABLE"; retryable: true } } = {}): Reply {
  const { message, ...own } = failure(err);
  const text = `${lead}${message}${hint ? hint(message) : ""}`;
  return { content: [{ type: "text", text }], isError: true, structuredContent: { ...(verdict ?? own), text } };
}

/**
 * A plugin operation's reply (SMD-2310): a tool whose text is its value's JSON,
 * the value itself beside it — the structured content its output schema
 * describes, which the SDK holds it to. A refusal is its code and facts, as
 * the REST core answers them, with its message in the text.
 */
export function renderPlugin(o: PluginOutcome<Record<string, unknown>>): Reply {
  if (!o.ok) {
    const { status: _status, ...facts } = o.refusal;
    const text = `Refused: ${o.refusal.code}${o.refusal.message ? ` — ${o.refusal.message}` : ""}`;
    return { content: [{ type: "text", text }], isError: true, structuredContent: { ...facts, text } };
  }
  return { content: [{ type: "text", text: JSON.stringify(o.value) }], structuredContent: { ...o.value } };
}

/** An input's issues as the REST core and the REST client name them: the argument's path, and why. */
type InputIssue = { path: string; message: string };
/** An input the REST client refused before it sent anything, in words: each issue's argument and why, and that nothing was sent. */
const unsentText = (issues: readonly InputIssue[]) => `Refused: ${issues.map((i) => `${i.path || "input"}: ${i.message}`).join("; ")}. Nothing was sent to the brain.`;

/**
 * An input the REST client refused before it sent anything (SMD-5316) — a value no URL carries: `.`, `..` or an
 * empty id in a route's path — as a core tool's reply: an input refusal, REFUSED_INPUT, not a fault. Its value is
 * the refusal's, held by guard as every core tool's refusal is, so it is shaped as the REST core's own REFUSED_INPUT
 * is when a tool says it (captureRefusal's): each issue's argument kept, its sentence nulled, the text saying both.
 */
export function renderUnsentInput(issues: readonly InputIssue[]): Reply {
  const refusal = { code: "REFUSED_INPUT", retryable: false, issues: [...issues] } as const;
  return render<object>({ ok: false, refusal } as Outcome<object>, () => "", () => unsentText(issues), AS_JSON);
}

/**
 * The same refusal as a plugin tool's reply (SMD-5316): the refusal's facts whole beside its text, as renderPlugin
 * carries a plugin operation's refusal — the REST core's REFUSED_INPUT of a plugin's input among them, issues whole.
 */
export function renderPluginUnsentInput(issues: readonly InputIssue[]): Reply {
  const text = unsentText(issues);
  return { content: [{ type: "text", text }], isError: true, structuredContent: { code: "REFUSED_INPUT", retryable: false, issues: [...issues], text } };
}

/**
 * capture_thought's fault: the store did not answer as itself — down, a
 * missing function, a front returning 401 — a transient the caller keeps and
 * retries (SMD-1978). The session hook keys on this code; it stays retryable
 * until SMD-2461's one classifier reads every fault. The words are failed()'s.
 */
export const storeUnavailable = (err: unknown): Reply => failed(err, { verdict: { code: "STORE_UNAVAILABLE", retryable: true } });

/** An enum the store reads from a constrained column, kept only when it is one of the words it may be. */
const oneOf = <W extends string>(words: readonly W[], v: unknown): W | null => (words as readonly unknown[]).includes(v) ? v as W : null;
/**
 * The reasons prefer_current demotes a row (059): the function's own words,
 * one token each as guard() holds a structured string. 077's reason carries
 * the deciding keys, `references settled work (SMD-1, SMD-2)`; the structured
 * field says `references_settled` and leaves the words and keys to the text.
 */
const DEMOTIONS = ["completed", "canceled", "duplicate", "superseded", "expired", "not_started", "references_settled"] as const;
/** 189's `not started yet` is words in the text and a token in the value, as 077's reason is (SMD-5728 PR 2). */
const demotionOf = (d: unknown) => oneOf(DEMOTIONS, d === "not started yet" ? "not_started" : typeof d === "string" && /^references settled work \(/.test(d) ? "references_settled" : d);

/** A row's trust (073, SMD-1724): one of the ladder's words, else null — no trust recorded, or a word the stamp never writes. */
const trustOf = (m: Record<string, unknown> | null | undefined): (typeof TRUST)[number] | null => oneOf(TRUST, m?.trust);

/**
 * A hit's moved tickets as a typed field, and the words' input: the key and
 * the status type then and now — each one token (095 reads only known
 * lifecycle types); none when not checked, or from a REST core older than the
 * MCP server rendering its answer.
 */
const movedField = (moved: readonly Moved[] | null | undefined) => typesOf(moved ?? []);
/**
 * A result's claims as a typed field (SMD-3599): each claim's id, ticket, holder, whether the holder is the caller's
 * own key, and its times — the piece and label are the holder's words, which ride the text, as WORK_CLAIMED's value
 * keeps them out. Null when the claims were not read, and from a REST core older than this MCP server.
 */
const claimedField = (claimed: readonly ClaimedOn[] | null | undefined) =>
  Array.isArray(claimed) ? claimed.map((c) => ({ id: c.id, ticket: c.ticket, holder: c.holder, ownKey: c.ownKey, state: c.state, claimedAt: c.claimedAt, expiresAt: c.expiresAt, ...(c.waiting ? { waiting: { state: c.waiting.state, source: c.waiting.source } } : {}) })) : null;
const claimedFields = (h: { claimed?: readonly ClaimedOn[] | null; claimedMore?: number; claimedNotRead?: number }) =>
  ({ claimed: claimedField(h.claimed), claimedMore: h.claimedMore ?? 0, claimedNotRead: h.claimedNotRead ?? 0 });
/**
 * A result's priorities as a typed field (SMD-3668 PR 2): each item's kind, key, whether it is the result itself, its
 * effective priority, its stated level, the open item it read its level from or the item it inherits from, its due time and the urgency it adds, overdue,
 * unblocks, settled and waiting. The terms ride the text, as a term's maker is another key's name. Null when the
 * priorities were not read, and from a REST core older than this MCP server.
 *
 * Compact (review pass 4: a 100-row list's structured value grew from 35 KB to 103 KB, which Claude Code hands the
 * model beside the text): `kind` and `effective` always; `level` whenever stated, None's 0 included; every other field
 * only where it says something — no null, no false, no zero urgency or unblocks — and no `key` on a result's own
 * thought, which is the result's id. Over REST the core's value keeps every field. `unreviewed` (SMD-3671 PR 3) and
 * `override` (SMD-5390 PR 2), on an item or its level's source, only where one is marked (review pass 1: no null);
 * marks not read, one read for both, are said once, the value's top-level `unreviewedRead: false`, and the items past
 * the read's reach a result's `unreviewedUnchecked`.
 */
const priorityField = (priority: readonly PriorityOn[] | null | undefined) =>
  Array.isArray(priority) ? priority.map((p) => ({
    kind: p.kind, ...(p.self && p.kind === "thought" ? {} : { key: p.key }), ...(p.self ? { self: true } : {}), effective: p.effective,
    ...(p.level !== null ? { level: p.level } : {}),
    ...sourceFields(p, true),
    ...(p.dueAt !== null ? { dueAt: p.dueAt } : {}), ...(p.urgency !== 0 ? { urgency: p.urgency } : {}), ...(p.overdue ? { overdue: true } : {}),
    ...(p.unblocks !== 0 ? { unblocks: p.unblocks } : {}), ...(p.settled ? { settled: true } : {}),
    ...(p.waiting ? { waiting: true, ...(p.notBefore !== null ? { notBefore: p.notBefore } : {}) } : {}),
    ...markFields(p),
  })) : null;
/**
 * An unreviewed mark as a compact field (SMD-3671 PR 3): `{ unreviewed }` only for a mark present, `{}` for none, not
 * read, or from a REST core older than this server. It selects the finding's id, the statement's level, time and age,
 * and the window, and leaves the maker out: a key's name rides the text, as a term's maker does.
 */
const unreviewedField = (u: UnreviewedMark | undefined) =>
  u ? { unreviewed: { findingId: u.findingId, statedAt: u.statedAt, days: u.days, level: u.level, windowDays: u.windowDays } } : {};
/**
 * An override mark as a compact field (SMD-5390 PR 2), as unreviewedField: `{ override }` only for a mark present. It
 * selects the finding's id, each differing agent's level, the agents not read where any, the source's level and when
 * it was found, and leaves the makers out: a key's name rides the text.
 */
const overrideField = (o: OverrideMark | undefined) =>
  o ? { override: { findingId: o.findingId, agents: o.agents.map((a) => ({ level: a.level })), ...(o.agentsUnread ? { agentsUnread: o.agentsUnread } : {}),
                    source: o.source && { level: o.source.level }, foundAt: o.foundAt } } : {};
/** An item's two marks as compact fields, each only where present. */
const markFields = (m: Marks) => ({ ...unreviewedField(m.unreviewed), ...overrideField(m.override) });
/**
 * A level's sources in the compact value, each with its mark where present (review pass 5: one shape for a priority's
 * and a board ticket's). `all` keeps every source with its level (a priority's, which says where its level came from);
 * otherwise only a marked source, by its item alone (a board line's, whose level is in its terms).
 */
const sourceFields = (s: { inheritedFrom?: ({ kind: string; key: string; level: number; hops: number } & Marks) | null; fromItem?: ({ key: string; level: number } & Marks) | null }, all: boolean) => ({
  ...(s.inheritedFrom && (all || s.inheritedFrom.unreviewed || s.inheritedFrom.override)
    ? { inheritedFrom: { kind: s.inheritedFrom.kind, key: s.inheritedFrom.key, ...(all ? { level: s.inheritedFrom.level, hops: s.inheritedFrom.hops } : {}), ...markFields(s.inheritedFrom) } } : {}),
  ...(s.fromItem && (all || s.fromItem.unreviewed || s.fromItem.override) ? { fromItem: { key: s.fromItem.key, ...(all ? { level: s.fromItem.level } : {}), ...markFields(s.fromItem) } } : {}),
});
const priorityFields = (h: { priority?: readonly PriorityOn[] | null; priorityMore?: number; priorityNotRead?: number; unreviewedUnchecked?: readonly MarkItem[] }) =>
  ({ priority: priorityField(h.priority), priorityMore: h.priorityMore ?? 0, priorityNotRead: h.priorityNotRead ?? 0, ...uncheckedField(h.unreviewedUnchecked) });
/** The items past the unreviewed read's reach, `{kind, key}` each, only where any (SMD-3671 PR 3 review pass 3). */
const uncheckedField = (u: readonly MarkItem[] | undefined) => (u?.length ? { unreviewedUnchecked: u.map((i) => ({ kind: i.kind, key: i.key })) } : {});
/** The compat pair's priority fields (search, fetch): only where an item is prioritised, or a failed read's null; every other result keeps ChatGPT's shape. */
const priorityCompat = (priority: readonly PriorityOn[] | null | undefined, more: number | undefined, notRead: number | undefined, unchecked?: readonly MarkItem[]) =>
  priority === null ? { priority: null }
  : priority?.length ? { priority: priorityField(priority), ...(more ? { priorityMore: more } : {}), ...(notRead ? { priorityNotRead: notRead } : {}), ...uncheckedField(unchecked) }
  : {};
/** A page's marks not read once (SMD-3671 PR 3 review pass 1): the value's `unreviewedRead: false`, where a read failed, for both marks (SMD-5390 PR 2: one read). */
const unreviewedReadField = (f: MarkFacts) => (f.failed ? { unreviewedRead: false } : {});
/** A reply's marks' facts, worked out once and handed to its text and its value (review pass 5); none for a refusal. */
const factsOfReply = <T,>(o: Outcome<T>, hits: (v: T) => readonly MarkedResult[]): MarkFacts => (o.ok ? markFacts(hitGroups(hits(o.value))) : { marked: false, overridden: false, failed: false });
/**
 * A result's judged relations as a typed field (SMD-2726; SMD-3306 PR 7a-2b): each relation's id, word, side, the
 * judge's confidence, when it was last judged and whether it is stale, and the other thought's id, trust, time and
 * superseding thought — no title: a page's relations name none, and the relations read's title rides its text (fetch's
 * value is its text's JSON, titles and all). Null when they were not read, and from a REST core older than this MCP
 * server.
 */
const relationsField = (relations: readonly RelationShown[] | null | undefined) =>
  Array.isArray(relations) ? relations.map((r) => ({ id: r.id, relation: r.relation, otherIs: r.otherIs, other: { id: r.other.id, trust: r.other.trust, created_at: r.other.created_at, supersededBy: r.other.supersededBy }, confidence: r.confidence, judgedAt: r.judgedAt, stale: r.stale })) : null;
const relationsFields = (h: { relations?: readonly RelationShown[] | null; relationsMore?: number }) =>
  ({ relations: relationsField(h.relations), relationsMore: h.relationsMore ?? 0 });
/**
 * An id as a core writes one: a uuid, in lower case. PR 3c-2's review pass 5: each id of a part is asked to be an
 * id. A text was enough, and the line prints both as they come: an id of another core's shape that held a line
 * break began lines of its own in the reply, and an empty one printed "shown by ID " with no note, while the value's
 * guard gave null for the same field. Its pass 6: in lower case. The pattern took capitals, and the line looks an id
 * up as written, so a showing thought that is Result 2 was named by its id, and one this very result supersedes read
 * as superseded by an id.
 */
const partIdAsSent = (v: unknown): v is string => typeof v === "string" && UUID_AS_SENT.test(v);
/** A time or a trust as a part carries one: a text, or none. */
const partTextOrNone = (v: unknown): boolean => v == null || typeof v === "string";
/**
 * A part as a REST core sends one, clause by clause, each named by the field it asks: the one reading of a part off
 * the wire, from which both replies' guards are made (partGuard). SMD-4854: the pages' guard and the validity
 * reply's typed the same clauses twice, and three rules each reached the second copy a pass or two late (the time a
 * text or none, an id an id in lower case, and the list's rule below, partsRead). A clause here is asked by both
 * unless a guard names its field as one it leaves out.
 *
 * PR 3c-2's review pass 4: a part was taken on its statement and its `by` alone. The line read the flags by truth
 * and printed the ids as they came, so a part of another core's shape printed a mark it does not have ("its text no
 * longer holds the words", for a part with no such flag), "shown by ID undefined" with no note, or threw for the
 * whole page; the note and the value read the same flags by `=== true` and disagreed with the line. Its pass 6: and
 * the half the value gives without the line reading it, the part's own id, which of the pair the showing thought is,
 * and the two times and the trust as texts or none. They rode into the value as sent (a part's `id: 5`; `otherIs` of
 * a third word). The validity reply's PR 3c-3 asked the time first (its pass 4), and each id an id (its pass 6).
 *
 * Neither guard asks the group: each reply reads it through the list of groups (partGroupOf, settledSaid).
 */
const PART_CLAUSES = {
  id: partIdAsSent,
  word: (v: unknown) => typeof v === "string",
  statement: (v: unknown) => typeof v === "string",
  otherIs: (v: unknown) => v === "older" || v === "newer",
  acceptedAt: partTextOrNone,
  editedSince: (v: unknown) => typeof v === "boolean",
  shownByInText: (v: unknown) => typeof v === "boolean",
} satisfies { [F in keyof SettledMark]?: (v: unknown) => boolean };
/** The thought that shows a part, clause by clause as PART_CLAUSES: an object, with an id for its id. */
const PART_BY_CLAUSES = {
  id: partIdAsSent,
  supersededBy: (v: unknown) => v == null || partIdAsSent(v),
  trust: partTextOrNone,
  created_at: partTextOrNone,
} satisfies { [F in keyof SettledMark["by"]]?: (v: unknown) => boolean };
type PartField = keyof typeof PART_CLAUSES;
type PartByField = keyof typeof PART_BY_CLAUSES;
/**
 * A guard of a part made from the one list of clauses: every clause but the fields `leaves` names, of the part and
 * of the thought that shows it. A clause added to the list, or a rule added to one, reaches every guard from the one
 * edit; a guard that does not ask it says so here by name.
 */
const partGuard = <P,>(leaves: { part: readonly PartField[]; by: readonly PartByField[] }) => {
  const part = (Object.keys(PART_CLAUSES) as PartField[]).filter((f) => !leaves.part.includes(f));
  const by = (Object.keys(PART_BY_CLAUSES) as PartByField[]).filter((f) => !leaves.by.includes(f));
  return (p: unknown): p is P => {
    if (typeof p !== "object" || p === null) return false;
    const m = p as Record<string, unknown>, b = m.by as Record<string, unknown> | null | undefined;
    return typeof b === "object" && b !== null && part.every((f) => PART_CLAUSES[f](m[f])) && by.every((f) => PART_BY_CLAUSES[f](b[f]));
  };
};
/**
 * A part as a page reads one off the wire: everything its line, its marks and the notes read of it, and the half its
 * value gives as sent; fetch's guard asks this and the words of the thought that shows it (isSettledShown). Every
 * clause but the writer's word, which no page's line prints and a page's value reads through the list of words
 * (oneOf PART_WORDS): asking it would make a part not read on a page that reads it now.
 */
const isSettledMark = partGuard<SettledMark>({ part: ["word"], by: [] });
/**
 * A part of the validity read's mark as its line reads one (SMD-4446 PR 3c-3): a page's part less its statement,
 * with the id alone of the thought that shows it (validity.ts, ValidityPart), so every clause but those. Its line
 * prints the writer's word, so the word is asked. Such a part makes the mark a shape this server does not read, as
 * on a page.
 */
const isValidityPart = partGuard<ValidityPart>({ part: ["statement"], by: ["supersededBy", "trust", "created_at"] });
/**
 * How many more parts stand than a result shows, as the reply reads it: a whole number from none up, and none where
 * the core sent no count. Anything else is null, and the result's parts are then not read (review pass 4: the count
 * was printed as it came, and one that was no number threw or joined itself to the line as text).
 */
const settledMoreRead = (more: unknown): number | null => (more === undefined ? 0 : typeof more === "number" && Number.isSafeInteger(more) && more >= 0 ? more : null);
/** What settledRead gives where a result's parts are read: the parts, and the count of the rest. */
type SettledReading = { parts: readonly SettledMark[]; more: number };
/**
 * A list of parts with a count of the rest, as both replies read one: every element a part by the reply's guard,
 * the count a count (`more`, null where the reply read none), and no count of more beside no part. The parts and the
 * count, else null, not read. SMD-4854: the validity reply's reading typed these again, and the last rule reached it
 * a pass late (PR 3c-2's review pass 6, PR 3c-3's pass 7). What each reply reads beside it is its own: settledRead's
 * absent field and absent count, markRead's absent count and its causes of a mark not read.
 */
const partsRead = <P,>(settled: unknown, more: number | null, isPart: (p: unknown) => p is P): { parts: P[]; more: number } | null =>
  Array.isArray(settled) && settled.every(isPart) && more !== null && !(settled.length === 0 && more > 0) ? { parts: settled, more } : null;
/**
 * A result's `settled` as the reply reads it, for its line, its notes and its value alike: the parts, where every one
 * is a part (isSettledMark) and the count of the rest is a count; undefined where the core sent no field, an older
 * one; else null, not read. Review pass 2 took "an array or nothing", which an array holding anything else passed:
 * `[null]`, a part with no `by` or a statement that is no text threw in the line, in its marks and in the value, and
 * the whole page failed for every result on it. And a value that was neither array nor null printed no note while
 * the value said null (review pass 3; a core of this version sends none of these).
 *
 * Review pass 5: one reading, which each reader makes from the result by this function. The line, the notes and the
 * value were each given the two fields apart, and the line was given the count with a null already made 0: for a
 * count of null one reply printed the line, said the parts could not be read, and gave null in its value.
 * plan_context's value counted the field as it came and read neither: 1 of a list holding a null, 3.5 of a count
 * of 2.5, beside a text that said not read. The count of the rest rides the reading, so no reader takes it twice.
 *
 * Review pass 6: a count beside no part is not read. `settled: []` with `settledMore: 2` was read as no part and two
 * more: the line printed nothing and no note was said, while the value and plan_context's count said two. A core of
 * this build sends a count of the rest only beside the parts it shows. The rule binds plan_context's budget too,
 * which keeps one part a hit (core/plan.ts's HIT_LABELS.settled, which test-server [37] pins). A budget that kept
 * none would send `settled: []` beside the count of what it left out, from a core of this very build, and this rule
 * would answer it with the note for a core of another build: a change of that budget changes this rule with it.
 * The list's rules are partsRead's, which the validity reply reads by too (SMD-4854).
 */
const settledRead = (h: { settled?: unknown; settledMore?: unknown }): SettledReading | null | undefined =>
  h.settled === undefined ? undefined : partsRead(h.settled, settledMoreRead(h.settledMore), isSettledMark);
/**
 * A result's settled parts as a typed field (SMD-4446 PR 3c-2): each part's id, group and word, which of its pair the
 * thought that shows it is, that thought's id, trust, time and superseding thought, when the part was accepted and
 * its two flags. No statement and no word of either thought: the statement rides the reply's text. A group or a
 * word this server does not know is not given (partGroupOf, the one guard on a group). Null when the parts were not
 * read, and from a REST core older than this MCP server.
 */
const settledFields = (h: { settled?: unknown; settledMore?: unknown }) => {
  const read = settledRead(h);
  // The count of the rest is the reading's: none beside parts that were not read (review pass 5: it was read apart,
  // so a result whose parts were refused still carried the count the core sent).
  return {
    settled: read ? read.parts.map((p) => ({ id: p.id, group: partGroupOf(p.group), word: oneOf(PART_WORDS, p.word), otherIs: p.otherIs,
      by: { id: p.by.id, trust: oneOf(TRUST, p.by.trust), created_at: p.by.created_at, supersededBy: p.by.supersededBy }, acceptedAt: p.acceptedAt, editedSince: p.editedSince, shownByInText: p.shownByInText })) : null,
    settledMore: read ? read.more : 0,
  };
};
/**
 * How many accepted parts stand on a result, the ones shown and the rest, by the same reading: null where they were
 * not read, and from a core that sends none. plan_context's lean value says this (PR 3c-2's review pass 5).
 */
const settledCount = (h: { settled?: unknown; settledMore?: unknown }): number | null => {
  const read = settledRead(h);
  return read ? read.parts.length + read.more : null;
};
/**
 * fetch's `settled` as the reply reads it: the pages' reading (settledRead), its parts whole, each with the words
 * that show it and the title of the thought that holds them. SMD-4446 PR 3c-3, review pass 5: fetch read the count
 * as the pages do (its review pass 4) and the parts by their type alone. Parts that came with a count that was no
 * count were said not read in the title and the note, while the same reply carried them whole with the count as it
 * came; and a list holding a null, or a part with no `by`, threw for the whole reply, where a page, the validity
 * reply and plan_context's count each say not read. The title, the note and the value are from this one reading.
 * (Review pass 1 gave fetch's title and plan_context's value one count; plan_context's is settledCount's since PR
 * 3c-2's review pass 5, and the validity mark's count is its own reading's, markRead.)
 */
const isSettledShown = (p: unknown): p is SettledShown =>
  isSettledMark(p) && typeof (p as { shownBy?: unknown }).shownBy === "string" && typeof (p as { by: { title?: unknown } }).by.title === "string";
const settledShownRead = (v: { settled?: unknown; settledMore?: unknown }): { parts: readonly SettledShown[]; more: number } | null | undefined => {
  const read = settledRead(v);
  if (!read) return read;
  const parts: readonly unknown[] = read.parts;
  return parts.every(isSettledShown) ? { parts, more: read.more } : null;
};

/**
 * A result's version as the reply reads it (SMD-3900 PR 2): undefined where the value carries none (plan_context's
 * hits, a REST core older than this MCP server), null where it was not read or is of no version's shape: a
 * fingerprint of 64 hex digits, a seq that is a whole number from 0 or null, `auditUnread` a boolean, and no seq
 * beside an unread log. One reading for the line and the field.
 */
function versionRead(h: { version?: unknown }): HitVersion | null | undefined {
  if (h.version === undefined) return undefined;
  const v = h.version as { fingerprint?: unknown; seq?: unknown; auditUnread?: unknown } | null;
  if (v === null || typeof v !== "object" || typeof v.fingerprint !== "string" || !FINGERPRINT.test(v.fingerprint) || typeof v.auditUnread !== "boolean") return null;
  if (v.seq !== null && !(typeof v.seq === "number" && Number.isSafeInteger(v.seq) && v.seq >= 0)) return null;
  if (v.auditUnread && v.seq !== null) return null;
  return { fingerprint: v.fingerprint, seq: v.seq, auditUnread: v.auditUnread };
}
/** A result's `version` field: only where the value carries one, so plan_context's hits stay as they are. */
const versionField = (h: { version?: unknown }): { version?: HitVersion | null } => {
  const r = versionRead(h);
  return r === undefined ? {} : { version: r };
};
/**
 * A result's `Version:` line: what revalidate takes, the fingerprint whole and the seq; none where the value carries
 * no version. A seq null is a log with no event, which revalidate compares as held; under an unread log there is no
 * seq to give.
 */
export function versionLine(h: { version?: unknown }): string | null {
  const r = versionRead(h);
  if (r === undefined) return null;
  if (r === null) return "Version: none given (it moved as the page read it, or its version could not be read): revalidate checks it by id alone";
  if (r.auditUnread) return `Version: fingerprint ${r.fingerprint}, no seq (the audit log could not be read)`;
  return `Version: fingerprint ${r.fingerprint}, seq ${r.seq === null ? "null (no event in its log)" : r.seq}`;
}

/**
 * A result's valid window as the reply reads it (SMD-2011 PR 2a): undefined where the value carries none (a search
 * result with nothing to say, a REST core older than this MCP server), null where it was not read or is of no window's shape: `from` and
 * `until` each a time or null, `closedBy` a uuid or null, and no `closedBy` beside an open window. One reading for the
 * line and the field.
 */
function windowRead(h: { window?: unknown }): ThoughtWindow | null | undefined {
  if (h.window === undefined) return undefined;
  const w = h.window as { from?: unknown; until?: unknown; closedBy?: unknown } | null;
  if (w === null || typeof w !== "object") return null;
  const time = (x: unknown) => x === null || (typeof x === "string" && TIME.test(x));
  if (!time(w.from) || !time(w.until) || !(w.closedBy === null || (typeof w.closedBy === "string" && UUID.test(w.closedBy)))) return null;
  if (w.until === null && w.closedBy !== null) return null;
  const said = w as { fromStated?: unknown; untilStated?: unknown };
  return { from: w.from as string | null, until: w.until as string | null, closedBy: w.closedBy as string | null,
    ...(typeof said.fromStated === "boolean" ? { fromStated: said.fromStated } : {}), ...(typeof said.untilStated === "boolean" ? { untilStated: said.untilStated } : {}) };
}
/** A result's `window` field: only where the value carries one, so a value without one stays as it is. */
const windowField = (h: { window?: unknown }): { window?: ThoughtWindow | null } => {
  const r = windowRead(h);
  return r === undefined ? {} : { window: r };
};
/**
 * A result's `⚠ Expired` line, beside the Superseded line (SMD-2011, decided 2026-12-22): when its valid window closed
 * and the thought that closed it, the earliest-starting thought naming it, where `Superseded by` names the newest. None
 * for an open window, or where the value carries none or it was not read (the reply's note says so once).
 * Review pass 1: an end still ahead of the clock (a superseder whose stated start is to come) is `⚠ Valid until`, not
 * expired; and a closed window no thought names any more says so without promising a reopening, which comes at the
 * next window pass only where a pointer was cleared (an end written by hand is never queued).
 */
export function expiredLine(h: { window?: unknown }, now: number = Date.now()): string | null {
  const r = windowRead(h);
  if (!r) return null;
  const by = closerWords(r);
  // SMD-2011 PR 3, review pass 2: a stated start still to come, which nothing said while the page read as current.
  if (startsLater(r, now)) return `⚠ Valid from ${r.from}, a start its writer stated, still to come${r.until === null ? "" : `, until ${r.until} — ${by}`}`;
  if (r.until === null) return null;
  return `${windowEnded(r.until, now) ? "⚠ Expired" : "⚠ Valid until"} ${r.until} — ${by}`;
}
/**
 * A start the brain cannot give (SMD-2011 PR 3): an undated thought's, or one whose end is before its capture; the window
 * does not tell the two apart where there is an end (review passes 2 and 3). */
const unknownStart = (w: ThoughtWindow): string => (w.until === null ? "an unknown time (undated)" : "an unknown time (it ended before it was captured, or is undated)");
/** A stated end in words (SMD-2011 PR 3): where the start stands at it, the end stated was no later than the start, which moved it. */
const statedEnd = (w: ThoughtWindow): string => (w.from !== null && w.from === w.until ? "its start: the end its writer stated is not after it" : "the end its writer stated");
/** What closed a window, in words, as the pages' label and the validity read say it: a thought, the end stated, or neither. */
const closerWords = (w: ThoughtWindow): string => (w.closedBy ? `closed by ${w.closedBy}` : w.untilStated ? statedEnd(w) : "no thought names it now (where its pointer was cleared, sleep's next window pass reopens it)");
/** The reply's note where a result's window was not read: its closed window, if any, is not labelled. */
const WINDOWS_UNREAD = "⚠ Valid windows not read for some results: a thought whose window closed carries no `⚠ Expired` line there.";
const WINDOWS_UNREAD_TITLE = "[window not read] ";
/** What a compat result's window says in its title (fetch's, and search's since SMD-5728), or that it was not read; nothing for an open one, or where the value carries none. */
const windowInTitle = (v: { window?: unknown }): string => {
  const r = windowRead(v);
  if (r === null) return WINDOWS_UNREAD_TITLE;
  const m = r && windowMark(r);
  return m ? `[${m.word} ${m.at}${m.until ? `, until ${m.until}` : ""}] ` : "";
};
/** A superseded thought's title mark, fetch's (SMD-5664) and search's (SMD-5728): the newest thought that supersedes it. */
const supersededInTitle = (v: { supersededBy?: string }): string => (v.supersededBy ? `[superseded by ${v.supersededBy}] ` : "");
/** A plan_context hit's `window` in the compact value (SMD-5728): only where it says something, and null where it was not read. */
const saidWindowField = (h: { window?: unknown }): { window?: ThoughtWindow | null } => {
  const r = windowRead(h);
  return r === null ? { window: null } : r && windowMark(r) ? { window: r } : {};
};
const windowsUnreadNote = (rows: readonly { window?: unknown }[]): string => (rows.some((t) => windowRead(t) === null) ? `\n${WINDOWS_UNREAD}` : "");

const REASON_AXES = new Set(["thought", "validity", "review", "freshness"]);
/**
 * A reason of the rule's as a reply reads it (eligible.ts's IneligibleReason): an axis it knows, and a state that is a
 * word of at most 20 lower-case letters or underscores.
 */
const isReason = (r: unknown): r is IneligibleReason =>
  r !== null && typeof r === "object" && REASON_AXES.has(String((r as { axis?: unknown }).axis)) && typeof (r as { state?: unknown }).state === "string" && /^[a-z_]{1,20}$/.test((r as { state: string }).state);
const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
/**
 * A page's `leftOut` as the reply reads it (SMD-3900 PR 3): undefined where the value carries none (the mode off, or a
 * REST core before it), null where it is of no such shape. One reading for the mode's line, the priority note's word,
 * the field and an empty list page's reply.
 */
function leftOutRead(v: { leftOut?: unknown }): LeftOut | null | undefined {
  if (v.leftOut === undefined) return undefined;
  const l = v.leftOut as { read?: unknown; kept?: unknown; total?: unknown; reasons?: unknown } | null;
  if (l === null || typeof l !== "object" || !isCount(l.read) || !isCount(l.kept) || !isCount(l.total) || !Array.isArray(l.reasons)) return null;
  if (!l.reasons.every((r) => isReason(r) && isCount((r as { count?: unknown }).count))) return null;
  return { read: l.read, kept: l.kept, total: l.total, reasons: (l.reasons as ReasonCount[]).map((r) => ({ axis: r.axis, state: r.state, count: r.count }) as ReasonCount) };
}
/**
 * The priority note's word on the modes (review pass 3; SMD-2011 PR 2b): the ranking read the whole window's
 * priorities, and valid_now left what did not hold, and the eligible mode the unfit, out of its order or its floor.
 * Nothing for a mode that is off, whose value is of no shape, or that left none out.
 */
const modeBeforeRanking = (v: { leftOut?: unknown; validAt?: unknown }): string => {
  const r = leftOutRead(v), w = validAtRead(v);
  // Review pass 1: valid_now leaves out of the order what did not hold, before the eligible rule.
  const valid = w && (w.hidden ?? 0) > 0 ? ` valid_now left the ${w.hidden} that did not hold at ${w.at} out of its order.` : "";
  return `${valid}${r && r.total > 0 ? ` The eligible mode left the ${r.total} not fit to act on out of its order.` : ""}`;
};
/** A page's `leftOut` field: only under the mode, so a default read's value is as it was. */
const leftOutField = (v: { leftOut?: unknown }): { leftOut?: LeftOut | null } => {
  const r = leftOutRead(v);
  return r === undefined ? {} : { leftOut: r };
};
/**
 * The eligible mode's line: what it left out of what it read, by reason (a thought with two reasons counted under
 * each), and that a higher limit does not bring those back; a read of nothing said so, and a value of no shape said
 * as not read; none where the mode is off.
 */
export function leftOutNote(v: { leftOut?: unknown }): string | null {
  const r = leftOutRead(v);
  if (r === undefined) return null;
  if (r === null) return "Eligible mode: only thoughts fit to act on; what it left out could not be read.";
  if (r.read === 0) return "Eligible mode: only thoughts fit to act on; nothing was read.";
  if (r.total === 0) return `Eligible mode: only thoughts fit to act on; none of the ${r.read} read was left out.`;
  const counted = r.reasons.reduce((n, x) => n + x.count, 0);
  // Review pass 3: that a higher limit does not bring those back is said here, once, for every note that advises
  // raising limit (passes 1 and 2 put a qualifier in two of those notes).
  return `Eligible mode: only thoughts fit to act on; ${r.total} of the ${r.read} read left out (${r.reasons.map((x) => `${reasonWords(x)} ${x.count}`).join(", ")}${counted > r.total ? "; a thought with two reasons counted under each" : ""}); a higher limit does not bring those back.`;
}

/**
 * A page's `validAt` as the reply reads it (SMD-2011 PR 2b): undefined with neither valid_now nor valid_at (or from a
 * REST core before them), null where it is of no such shape: a time, a count read, exactly one of `hidden` (under
 * valid_now) and `notValidAt` (valid_at alone), neither above `read`, and any `window` a count not below it. One
 * reading for the note, the field and an empty page's reply.
 */
function validAtRead(v: { validAt?: unknown }): ValidAtRead | null | undefined {
  if (v.validAt === undefined) return undefined;
  const a = v.validAt as { at?: unknown; read?: unknown; hidden?: unknown; notValidAt?: unknown; window?: unknown } | null;
  if (a === null || typeof a !== "object" || typeof a.at !== "string" || !TIME.test(a.at) || !isCount(a.read)) return null;
  const hidden = a.hidden, marked = a.notValidAt;
  if ((hidden === undefined) === (marked === undefined)) return null;
  const n = hidden ?? marked;
  if (!isCount(n) || n > a.read) return null;
  if (a.window !== undefined && (!isCount(a.window) || a.window < a.read)) return null;
  return { at: a.at, read: a.read, ...(hidden !== undefined ? { hidden: n } : { notValidAt: n }), ...(a.window !== undefined ? { window: a.window } : {}) };
}
/** A page's `validAt` field: only under valid_now or valid_at, so a default read's value is as it was. */
const validAtField = (v: { validAt?: unknown }): { validAt?: ValidAtRead | null } => {
  const r = validAtRead(v);
  return r === undefined ? {} : { validAt: r };
};
/**
 * The valid instant's line (SMD-2011 PR 2b): under valid_now what it left out of what it read; valid_at alone how many
 * of those shown it marked; a read of nothing said so, and a value of no shape said as not read; none with neither.
 */
export function validAtNote(v: { validAt?: unknown; leftOut?: unknown }, search = false, shown: number | null = null): string | null {
  const r = validAtRead(v);
  if (r === undefined) return null;
  if (r === null) return "Valid time: what it judged could not be read.";
  // Review pass 1: valid_at alone marks the page returned, which another filter (eligible) may have emptied: "nothing
  // was read" then stood beside that filter's count of what it read.
  if (r.read === 0) return r.hidden !== undefined ? `Valid at ${r.at}: nothing was read.` : `Valid at ${r.at}: no result to mark.`;
  if (r.hidden === undefined) return r.notValidAt === 0 ? `Valid at ${r.at}: by their valid windows, every one of the ${r.read} shown held then.` : `Valid at ${r.at}: by their valid windows, ${r.notValidAt} of the ${r.read} shown did not hold then, each marked \`⚠ Not valid at\`.`;
  // Review pass 1: by the window, not "held" as a fact (the window lags its pointer until sleep's pass); and a search
  // says the window it read, so a page valid_now thinned or emptied is not taken for all there is. Review pass 2: only
  // where the window filled (read its size, under 100): where the matches ran out first, no limit reads more.
  const wider = search && r.window !== undefined && r.read >= r.window && r.window < 100 ? ` The search read its top ${r.read} matches, the window for this limit; a higher limit reads more, up to 100.` : "";
  // Review pass 2: what held beyond the page the limit cut is said, so a short page is not taken for all that held.
  const held = r.read - r.hidden;
  const cut = search && shown !== null && v.leftOut === undefined && shown < held ? ` ${held} held; the first ${shown} are shown (limit).` : "";
  return r.hidden === 0 ? `Valid at ${r.at}: by their valid windows, every one of the ${r.read} read held then.${cut}` : `Valid at ${r.at}: by their valid windows, ${r.hidden} of the ${r.read} read did not hold then (not begun, or ended) and ${r.hidden === 1 ? "is" : "are"} left out.${cut}${wider}`;
}
/**
 * A result's lines under valid_now or valid_at (SMD-2011 PR 2b). valid_at alone: a result that did not hold is marked,
 * saying which side of its window the instant fell on (review pass 2: an agent had to work it out from the value),
 * and one that held says so, since its `⚠ Superseded` and `⚠ Expired` lines say what holds now (review pass 2: an agent
 * that read the ⚠ lines dropped the right answer). Either flag: a result whose pointer says superseded while its window
 * is still open is the lag, said (review pass 2: valid_now kept the old fact beside the new one with no word of why).
 */
export function validLines(t: { notValidAt?: unknown; supersededBy?: unknown; window?: unknown }, r: ValidAtRead | null | undefined): string[] {
  if (!r) return [];
  const out: string[] = [];
  const w = windowRead(t);
  if (t.notValidAt === true) {
    const at = Date.parse(r.at);
    const side = w && w.from !== null && Date.parse(w.from) > at ? `its valid window had not begun (it holds from ${w.from})` : w && w.until !== null ? `its valid window had ended (at ${w.until})` : "its valid window had not begun or had ended then";
    out.push(`⚠ Not valid at ${r.at}: ${side}`);
  } else if (t.notValidAt === false) out.push(`✓ Held at ${r.at} by its valid window (the ⚠ lines say what holds now)`);
  if (typeof t.supersededBy === "string" && w && w.until === null) out.push("⚠ Its pointer says superseded, but its valid window is not closed yet: sleep's window pass has not run since, so it counts as holding");
  // SMD-2011 PR 3: beside a stated end still to come the lag cannot be told from a superseder that starts after it.
  else if (typeof t.supersededBy === "string" && w && w.until !== null && w.closedBy === null && w.untilStated && !windowEnded(w.until, Date.now())) out.push("⚠ Its pointer says superseded, and its valid window runs to the end its writer stated: where the newer thought began before that end, sleep's next window pass closes it there, and until then it counts as holding");
  return out;
}
/** A result's `notValidAt` field: only where the value carries a boolean one. */
const notValidField = (t: { notValidAt?: unknown }): { notValidAt?: boolean } => (typeof t.notValidAt === "boolean" ? { notValidAt: t.notValidAt } : {});

/** search_thoughts: per hit its id, date, scores, the newer thought that supersedes it, why it was demoted, its trust, its moved tickets, its claims and its version; the window prefer_current read. */
const safeSearch = (f: MarkFacts): Safe<SearchThoughtsResult> => (v) => ({
  preferCurrent: v.preferCurrent,
  // The marker word alone, as a capture's (SMD-2891): the words are in the text.
  ...(v.vectorFailed ? { vectorFailed: v.vectorFailed.reason } : {}),
  // Unknown, not false, when the brain had no row to report the query's facts on (review pass 6).
  literalOnly: v.facts?.literalOnly ?? null,
  window: v.window,
  // SMD-3668: the priority ranking's weight, floor and window; null with neither set. (A REST core older than this server
  // refuses the inputs this one always sends, as it does prefer_current's, so it never answers without the field.)
  priority: v.priority ?? null,
  // SMD-3900 PR 2: each hit's version, which plan_context's hits (safeHit's other reader) do not carry.
  // SMD-2011 PR 2a: and its valid window, which plan_context's compact value gives only where it says something.
  hits: v.hits.map((h) => ({ ...safeHit(h), ...versionField(h), ...windowField(h), ...notValidField(h) })),
  // SMD-2011 PR 2b: the valid instant, under valid_now or valid_at.
  ...validAtField(v),
  ...unreviewedReadField(f),
  // SMD-3900 PR 3: what the eligible mode left out, only under the mode.
  ...leftOutField(v),
});
/** A search_thoughts hit's safe fields (and a plan_context knowledge hit's, SMD-2684): ids, times, scores, trust and its labels. */
function safeHit(h: SearchHit) {
  return {
    id: h.id, created_at: h.created_at, similarity: h.similarity, score: h.score, fused: h.fused,
    supersededBy: h.supersededBy, demoted: h.demoted.map(demotionOf).filter((d) => d !== null),
    // null when the hit's tickets were not checked — and from a REST core older than this MCP server.
    trust: trustOf(h.metadata), moved: Array.isArray(h.moved) ? movedField(h.moved) : null, movedNotRead: h.movedNotRead ?? 0,
    ...claimedFields(h), ...relationsFields(h),
    ...priorityFields(h), ...settledFields(h),
  };
}
/** search_thoughts_keyword: the page's place in the whole match set, and per hit its id, date, occurrence count, the newer thought that supersedes it, its trust and claims. */
const safeKeyword = (f: MarkFacts): Safe<KeywordResult> => (v) => ({
  offset: v.offset, total: v.total,
  hits: v.hits.map((h) => ({ id: h.id, created_at: h.created_at, occurrences: h.occurrences, supersededBy: h.supersededBy, trust: trustOf(h.metadata), ...windowField(h), ...claimedFields(h), ...relationsFields(h), ...priorityFields(h), ...settledFields(h) })),
  ...unreviewedReadField(f),
});
/** list_thoughts: per thought its id, date, the newer thought that supersedes it, its trust, its claims and its version; the page's sort and the next page's cursor (SMD-2995). */
const safeList = (f: MarkFacts): Safe<ListThoughtsResult> => (v) => ({
  thoughts: v.thoughts.map((t) => ({ id: t.id, created_at: t.created_at, supersededBy: t.supersededBy, trust: trustOf(t.metadata), ...versionField(t), ...windowField(t), ...notValidField(t), ...claimedFields(t), ...relationsFields(t), ...priorityFields(t), ...settledFields(t) })),
  sort: v.sort,
  cursor: vouchedCursor(v.cursor, parseListCursor),
  ...unreviewedReadField(f),
  ...leftOutField(v),
  ...validAtField(v),
});
/**
 * list_supersession_proposals: per proposal its ids, verdict, numbers, dates and the pass that judged it — the sides and the
 * reason are in the text. The top-level `judgeKey` is the selection: absent when every pass was listed, the key when one
 * was — always one the guard keeps, since the input took it by the same rule (pass-key.ts's PASS_KEY_CHARS).
 */
const safeProposals: Safe<ProposalsResult> = (v) => ({
  status: v.status, ...(v.lineage === undefined ? {} : { lineage: v.lineage }), ...(v.judgeKey === undefined ? {} : { judgeKey: v.judgeKey }),
  // SMD-3249: the next page's `after` (null once no more follow), how many follow this page, and whether it followed a cursor.
  cursor: vouchedCursor(v.cursor, parseProposalCursor), remaining: v.remaining, pastCursor: v.pastCursor,
  proposals: v.proposals.map((p) => ({
    id: p.id, status: p.status, verdict: p.verdict, confidence: p.confidence, similarity: p.similarity,
    // SMD-3248: the judge key names a pass and its models — no writer, so SMD-2707's rule (writers' names in the text) does not hold it back.
    judgeKey: p.judgeKey,
    judgedAt: p.judgedAt, reviewedAt: p.reviewedAt, supersedingId: p.supersedingId, lineage: p.lineage,
    older: safeSide(p.older), newer: safeSide(p.newer),
    // SMD-2707: the flags are words and booleans; the writers' names are in the text.
    sameCapturer: p.sameCapturer, writerFlags: standingFlags(p),
    // SMD-3338: who decided — whether an agent was recorded, and the kinds; the key's name is in the text.
    reviewer: reviewerField(p.reviewer),
  })),
  reviewersRead: v.reviewersRead,
});
/** One side of a proposal in the value: its id, date and edit, and (094) its trust, whose text it is and what supersedes it. */
const safeSide = (s: ProposalSide) => ({
  id: s.id, created_at: s.created_at, edited: s.edited,
  ...(s.writer ? { trust: oneOf(TRUST, s.writer.trust), captureOnly: s.writer.captureOnly } : {}),
  supersededBy: s.supersededBy ?? null, lapses: s.lapses ?? [],
  ...(s.walkCapped ? { walkCapped: true } : {}),
});
/** thought_stats: the totals and the date range — the breakdowns' keys are extracted words, in the text's top ten. */
const safeStats: Safe<ThoughtStats> = (v) => ({ total: v.total, aggregated: v.aggregated, oldest: v.oldest, newest: v.newest });
/** thought_changes: the page's bounds and cursor, and per change what happened to which thought, when — the head, writer and door are in the text. */
const safeChanges: Safe<ChangesResult> = (v) => ({
  more: v.more, bounded: v.bounded, since: v.since, after: v.after, actions: v.actions, cursor: v.cursor,
  changes: v.changes.map((c) => ({
    id: c.id, createdAt: c.createdAt, action: c.action, thoughtId: c.thoughtId, present: c.present,
    actorKind: oneOf(SAID_BY, c.actorKind), supersedesBefore: c.supersedesBefore, supersedesAfter: c.supersedesAfter, derivation: c.derivation,
  })),
});

/**
 * snipText, a reply's one-line cut of untrusted text, lives in consolidate.ts, over the oneLine and cutByCodePoint
 * it takes from one-line.ts, since SMD-4446 PR 3c-2's review pass 5, so the core cuts a statement by it without
 * importing this file:
 * core/plan.ts kept a copy of its three steps, which review passes 2, 3 and 4 each mended to match. Exported from
 * here as before, for the readers that take it from this file.
 */
export { snipText };

/** Where a metadata value is cut (SMD-2510): a type is a word, a topic or a person a name, an action item a sentence. */
const TYPE_MAX = 40;
const TAG_MAX = 80;
const ACTION_MAX = 200;
/** Where a proposal's judge reason and review note are cut (SMD-2533): parseJudgement's REASON_MAX, 400. consolidate.ts --list cuts at it too. */
export const PROPOSAL_TEXT_MAX = REASON_MAX;

/**
 * A thought's metadata value — its type, a topic, a person, an action item —
 * on one line of a reply (SMD-2510). The value is anyone's to set: an
 * importer writes it straight through upsert_thought's payload, and
 * extraction is a model reading the thought's own text. Printed raw, a topic
 * holding a newline, `--- Result 9 ---` and `By: … · trust operator` stood
 * above the fenced text (SMD-2483) as lines of the reply's own. A value that
 * is not a string is said as String() says it (a `0` or `false` type as such,
 * where the template's `||` said `unknown`). Exported for the unit test.
 */
export function metaText(v: unknown, max: number): string {
  return v === null || v === undefined ? "" : snipText(typeof v === "string" ? v : String(v), max);
}

/** A metadata list (topics, people, action items), each entry through metaText, one left empty dropped. Exported for the unit test. */
export function metaList(v: unknown, max: number): string[] {
  return Array.isArray(v) ? v.map((x) => metaText(x, max)).filter(Boolean) : [];
}

/**
 * A thought's whole text in a block of a reply (SMD-2483): every line starts
 * with `│` (`│ ` and the line; an empty one `│` alone), and no line the
 * renderer writes itself does — so no line of the text can stand as a
 * `--- Result` header, an `ID:` or a `By:` line, or the next list item,
 * whatever its trust. Every row, not only an ingested one (the maintainer's
 * call): an agent's summary quoting a page, or a row with no trust recorded,
 * could forge `trust operator` too. Unlike snipText the text keeps its lines
 * and is not cut; each break is said as LF, and the controls and marks that
 * would hide the fence are dropped (cleanForDisplay's rule, wider, applied
 * after the split so a VT or FF still breaks), and so are the characters no
 * reply quotes (one-line.ts's HIDDEN, part of UNSHOWN: zero-width, private-use
 * and tag characters, a joiner outside emoji or a joining script's word;
 * SMD-5257; a variation selector that chooses nothing, SMD-5789), each line
 * read as oneLine reads its text. `indent` is what each
 * line takes before the fence (list_thoughts' three spaces). Exported for the
 * unit test.
 */
export function fenceText(text: string, indent = ""): string {
  return text.split(LINE_BREAK).map((l) => l.replace(UNSHOWN, "")).map((l) => (l === "" ? `${indent}│` : `${indent}│ ${l}`)).join("\n");
}

/**
 * A search the egress gate refused (SMD-1903): the query text would leave for
 * its embedding, and the policy says it may not. The caller's way through is
 * the keyword tool, which makes no model call; the operator's are named.
 */
function refuseQuery(r: Extract<Refusal, { code: "REFUSED_EGRESS" }>): string {
  // The remedy follows the rule that refused (first review pass): under
  // `allow` a deny term matched, and adding an allow term would change
  // nothing; a second opinion is the operator's hook to read. A policy that
  // did not parse refuses whatever its terms say (SMD-4190), so no term is
  // offered until the knobs the reason names are corrected.
  const remedy = r.rule === "deny-term"
    ? "or removes the OB1_EGRESS_DENY term the reason names"
    : r.rule === "second-opinion"
      ? "or reads what the second opinion refused"
      : r.rule === "unparsed"
        ? "or first corrects the egress knobs the reason names — until they parse, no term lets the query out"
        : `or allows this key (OB1_EGRESS_ALLOW=actor:${r.actor})`;
  return (
    `Refused: the query text would be sent for its embedding, and ${r.reason}. ` +
    `Use search_thoughts_keyword (exact text, no model call). To allow semantic search here, the operator declares the endpoint local ` +
    `(OB1_LLM_LOCAL=1) when it is, ${remedy}.`
  );
}

/** The refusals the search tools share: the gate's, a filter's (said as the fault it was, `Error:`), and search_thoughts' weights' (SMD-4193). */
function searchRefusal(r: Refusal, hint?: (msg: string) => string): string {
  if (r.code === "REFUSED_EGRESS") return refuseQuery(r);
  if (r.code === "EMBEDDING_PROVIDER_UNAVAILABLE") return providerUnavailable(r);
  if (r.code === "EMBEDDING_PROVIDER_ERROR") return providerErrorText(r, "the search");
  if (r.code === "REFUSED_FILTER") return `Error: ${r.message}${hint ? hint(r.message) : ""}`;
  if (r.code === "REFUSED_WEIGHTS") return weightsRefusal(r);
  return unknownRefusal(r);
}

/** A read's weights refused (SMD-4193): the database's words, naming the weight, or why nothing would read them. */
const weightsRefusal = (r: Extract<Refusal, { code: "REFUSED_WEIGHTS" }>): string =>
  r.problem === "unranked"
    ? "Refused: weights reweigh priority_weight's and min_priority's read, and this search asked for neither; add priority_weight above 0 or min_priority, or drop weights"
    : `Refused: ${oneLine(snipText(r.message, 300))}`;

/** A call's own weights in words (SMD-4193), as given: `overdue 3, soon 2`. */
export const weightsText = (w: Record<string, unknown>): string => Object.entries(w).map(([k, v]) => `${k} ${String(v)}`).join(", ");

/**
 * The `By:` line under a hit — who wrote its current text, from the two keys
 * migration 050 stamps, and what the text is, from the trust 073 stamps beside
 * them (SMD-1724). Absent when the row carries none of the three (a write from
 * outside the server, or a brain whose backfill has not run), as `Captured:`
 * is absent for an undated row. A name with no kind is a key nobody has
 * classified yet (set_agent_kind), and a row with no trust one whose writer
 * supported none (046's rule: an unclassified key's), each said so rather
 * than guessed. The name is the key's — the server's word, not the thought's —
 * and is rendered through the same cleaner every quoted text takes all the
 * same. Exported for the unit test.
 */
export function actorLine(m: Record<string, unknown>): string | null {
  const name = typeof m.actor_name === "string" && m.actor_name.trim() ? snipText(m.actor_name, 80) : null;
  const kind = oneOf(SAID_BY, m.actor_kind);
  const trust = trustOf(m);
  if (!name && !kind && !trust) return null;
  return `By: ${name ?? "an unnamed key"} (${kind ?? "kind not classified"}) · trust ${trust ?? "not recorded"}`;
}

// The notice an ingested row carries (SMD-1724) lives in core/filter.ts beside
// the trust words, where the operator GUI reads it too (SMD-2280).
export { INGESTED_NOTICE, ingestedNotice };

// 074's rank and SMD-2707's WRITER rule live in standing.ts, which the
// decision's guard (proposal-review.ts) reads without this file's imports.
export { standingFlags, trustRank, type StandingFlag } from "./standing.ts";
import { standingFlags, type StandingFlag } from "./standing.ts";
import { dueText, LEVEL_WORDS } from "./priority-scale.ts";

/** A WRITER flag in words, on one line: the side as it stood, would stand, or might. */
export function standingFlagText(f: StandingFlag): string {
  const why = [f.captureOnly && (f.sameKey ? "its text is a capture-only key's — the other side's key too, but the accept would take this side from it" : "its text is a capture-only key's"), f.lowerTrust && "its trust is below the other side's"].filter(Boolean).join(" and ");
  const side = f.stands.toUpperCase();
  return f.how === "stood" ? `the ${side} side stands: ${why}` : f.how === "would" ? `an accept would make the ${side} side stand: ${why}` : `with --direction ${f.stands}, an accept would make the ${side} side stand: ${why}`;
}

/**
 * The WRITER line's flags in words, each with the pointers its accept would
 * also clear — a second write the reviewer should not miss past --force
 * (review pass 4). One wording for the reply and --list.
 */
export function writerFlagsText(flags: StandingFlag[], p: { older: { lapses?: unknown[] }; newer: { lapses?: unknown[] } }): string {
  return flags.map((f) => {
    const n = p[f.stands].lapses?.length ?? 0;
    return standingFlagText(f) + (n ? `, and it clears ${n === 1 ? "a capture-only pointer" : `${n} capture-only pointers`} (listed under the ${f.stands.toUpperCase()} side)` : "");
  }).join("; ");
}

/** What a reviewer reads after a pending row's WRITER flags: the accept they need. One wording for the reply and --list. */
export function writerFlagAdvice(flags: StandingFlag[]): string {
  const open = flags.filter((f) => f.how === "if").length;
  return ` — read both writers before accepting; ${open > 1 ? "each direction's accept takes" : open ? "that direction's accept takes" : "the accept takes"} --force`;
}

/**
 * A proposal side's writer (SMD-2707): the read tools' `By:` line (actorLine)
 * and, when its text is a capture-only key's alone, that said beside it.
 */
export function proposalWriterLine(w: ProposalWriter): string {
  const by = actorLine({ actor_name: w.name, actor_kind: w.kind, trust: w.trust }) ?? "By: not recorded";
  return w.captureOnly ? `${by} · a capture-only key's text` : by;
}

/**
 * What supersedes a side (SMD-2707): the thought its listing names, which is the first by capture time in the
 * proposals' listing (094) and the newest in the parts' (068's rule; review pass 4: this said the first of both).
 */
export function supersededLine(id: string): string {
  return `superseded by ${id}`;
}

/**
 * What an accept making a side stand would lapse (SMD-2707, ob1_accept_lapses):
 * the accept takes the side (092), and 082's lapse clears its capturer's
 * capture-only pointers onto it and up the chain — each pair the pointer's
 * thought and the thought it pointed at, which that one no longer supersedes
 * (review pass 2: "this side reads current again" was false for a pointer
 * onto a row above it, and for a side another thought still supersedes).
 */
export function lapsesLine(lapses: { id: string; onto: string }[], side: string): string {
  const pairs = lapses.map((l) => `${l.id} onto ${l.onto === side ? "this side" : l.onto}`).join(", ");
  return lapses.length === 1
    ? `an accept that makes this side stand clears a capture-only pointer, ${pairs}: it then no longer supersedes what it pointed at`
    : `an accept that makes this side stand clears ${lapses.length} capture-only pointers, ${pairs}: each then no longer supersedes what it pointed at`;
}

/** The rows each way past which the listing leaves a side's takes and lapses unread (107, SMD-3036: ob1_listing_walk_fits). */
export const WALK_CAP = 25;

/**
 * A side the listing left unread (107, SMD-3036): its walks — the chain below
 * the other side, the rows above this one — pass the cap, so what an accept
 * would take and lapse is not shown; the accept guard reads it in full.
 */
export function walkCappedLine(): string {
  return `what an accept that makes this side stand would take and lapse was not read: a chain here passes ${WALK_CAP} rows (the listing's cap, migration 107); an accept (consolidate.ts --accept, review_supersession_proposal) reads it in full`;
}

/** The side an accepted proposal's superseding_id names, in capitals, or null (SMD-2707: an accept may go against the verdict with --direction). */
export function stoodSide(p: { status: string; supersedingId: string | null; older: { id: string }; newer: { id: string } }): string | null {
  return p.status !== "accepted" || !p.supersedingId ? null : p.supersedingId === p.newer.id ? "NEWER" : p.supersedingId === p.older.id ? "OLDER" : null;
}

/**
 * A thought's own guillemets, shown as single ones (review pass 1): between « and » stands a part's quote and
 * nothing else. Left as they were, a text that holds either mark showed several spans alike, or closed the quote
 * early and opened one of its own after a forged label.
 */
const ownMarks = (s: string): string => s.replace(/«/g, "‹").replace(/»/g, "›");
/**
 * A thought's words as a quote on a line: read as one line and cut to `max` (snipText), their own guillemets shown
 * as single ones, then set between « and ». One owner for the three steps, for the listing's block and a page's
 * settled line (PR 3c-2's review pass 2: the line retyped the block's expression, once before it had the swap).
 */
const inGuillemets = (text: string, max: number): string => `«${ownMarks(snipText(text, max))}»`;
/**
 * How much of a part's quote a block prints: all of it. The store keeps a statement, and the words that show it, to
 * 2,000 characters each (migration 151), and the run the pass records holds the markup and the link targets inside
 * it, so it can be several times the quote a model typed (review pass 2: the block cut a quote at the 400 code points
 * that bound a typed quote, and a statement across a link lost its last words, which no other line of the block
 * shows).
 */
export const PART_QUOTE_MAX = 2000;

/**
 * One of a settled part's two quotes in its thought's text, on one line (SMD-4446 PR 3a): the text either side as the
 * listing gave it and the quote between « and », each cleaned as every quoted thought text is, the text's own
 * guillemets shown as single ones (ownMarks). A context the listing says was cut from a longer text (`moreBefore`,
 * `moreAfter`) is marked so; one that reached the text's edge is not. The space between a context and its quote is
 * the cleaned text's own. The quote is whole (PART_QUOTE_MAX). Each context is cleaned with a letter standing where
 * the quote does, so what the cleaner reads as a break or drops beside the quote (NEL, the separators, a direction
 * mark) leaves the one space a reader of the text sees there, and no other (review pass 1: the space was told from
 * the uncleaned context). Where the text holds the quote only as a part's identity reads it (in other capitals or
 * spacing), or no longer holds it as whole words, that is said and the row's own words follow alone.
 *
 * Each of the three states opens with words of its own, a held quote's with "in its text: " (PR 3a-2 review pass
 * 1). The first words after the caller's label are then always this function's: a held quote's context is the
 * thought's own text, and one that read "no longer in its text: " printed the very line a gone quote prints.
 */
export function partQuoteText(q: PartQuote): string {
  const words = inGuillemets(q.text, PART_QUOTE_MAX);
  if (q.before === null || q.after === null) return q.inText ? `in other capitals or spacing than the part recorded: ${words}` : `no longer in its text: ${words}`;
  const before = ownMarks(oneLine(`${q.before}x`).slice(0, -1)), after = ownMarks(oneLine(`x${q.after}`).slice(1));
  return `in its text: ${q.moreBefore ? "…" : ""}${before}${words}${after}${q.moreAfter ? "…" : ""}`;
}

/**
 * A side's first words on one line: the head the listing gave, cleaned as every quoted thought text is and cut at 100
 * code points, its own guillemets shown as single ones, and marked as cut wherever text follows what is shown: where
 * the cut dropped some, and where the thought goes on beyond the head (`more`). Review pass 4: the mark was set where
 * the cleaned head passed 100 alone, so a long thought that opens on padding or blank lines printed as a whole short
 * one does, and one whose first 200 characters are white space had no line at all.
 */
export function headShown(head: string, more: boolean): string {
  const t = oneLine(head), cut = cutByCodePoint(t, 100);
  return `${ownMarks(cut)}${cut !== t || more ? "…" : ""}`;
}

// A whole-thought proposal's verdict in words: proposal-verdict.ts's one table (SMD-4826), a module of its own since
// db/board-findings.ts reads it too, and board-sync, which loads that, must not load the plugins this file's imports reach.
export { PROPOSAL_VERDICT_SAID, proposalVerdictSaid, proposalVerdictWords, VERDICT_UNKNOWN_WORDS };

/**
 * Whether a part waits for the pass: undecided, and stale or at a text that has moved since it was judged. Undecided
 * is the two statuses that are: a status this server does not know waits for nothing it can say (review pass 5 of
 * PR 3a-2: every status but the two decided ones read as undecided, so such a part at a moved text printed WAITS).
 */
export const partWaits = (p: SettledPart): boolean =>
  p.status === "stale" || (p.status === "pending" && (p.older.edited || p.newer.edited));
/**
 * What WAITS means, said once by a listing that shows a waiting part (the CLI's --parts and the tool's reply), under
 * its headline. Review pass 2 of PR 3a-2 measured the sentence under every waiting part at a fifth of a stale page's
 * text. It promises no part a run: it says what a run does with a part it takes up, and that the pass's --status
 * says how many that is and what each of the others waits for (partsWaitWords: a vector, a rebuild, a retry of a
 * failed claim). Review pass 4: it said a run judges or removes a part "once it sees the part waiting", and the
 * pass sees and counts those three kinds and takes up none of them, so a part read WAITS under that sentence after
 * every run, and the listing named no step that moves it. A text a raw UPDATE moved under the thought's stored key
 * is one the listing sees, by hashing the text, and the pass does not (movedPartsSql): the sentence speaks of the
 * parts the pass sees.
 */
export const PARTS_WAIT_KEY = "A part marked WAITS is no longer a judgement of its texts. A decide-mode run of the pass takes a waiting part up where it can, judging its pair again or, where nothing will judge the pair again, removing the part; consolidate.ts --status counts the waiting parts the pass sees, and says how many a run takes up as things stand and what each of the others waits for.";

/**
 * The letter each side of a pair had in the pass's prompts, which name the older thought THOUGHT A and the newer
 * THOUGHT B (consolidate.ts's CONSOLIDATE_PROMPT, consolidate-decide.ts's writer prompts). A reason is the writer's
 * own sentence and names its thoughts by letter, and the listings call the sides older and newer: each side's line
 * says its letter beside its name (SMD-5237, the maintainer's choice of 2026-12-30), so a reason reads the same
 * whichever thought holds the statement. The reason itself is printed as it was judged. The dashboard's lib keeps a
 * copy for its two pages (PART_SIDE_LETTER), which test-server [40] holds to this.
 */
export const SIDE_LETTER = { older: "A", newer: "B" } as const;
/** A side's name on its line in every listing of a pair's two thoughts: `older (A)`, `newer (B)`. */
export const sideName = (label: "older" | "newer"): string => `${label} (${SIDE_LETTER[label]})`;

/**
 * The label a part's reason stands behind: `reason`, and where a thought of the pair is outside text (`trust:
 * ingested`), that said before the reason. A reason is the pass's writer's words, written after it read both
 * thoughts, and a writer says why by repeating what a thought says. The block prints it on its second line, above
 * both sides, so it stood above the notice of the side it may repeat: the one line of a block that could hold an
 * outside thought's words with no notice on or before it (review pass 7, from the review of the stack as one
 * change, which recorded a part whose reason quoted an importer's sentence, an instruction in it). Each side's own
 * notice stays on that side's line. The mark and the rule are the notice's own words (core/filter.ts's
 * INGESTED_NOTICE), held to it by a row of test-server [38].
 * SMD-4849: the proposals' listing printed a judge's reason the same way, above both sides, behind a plain label;
 * it takes this label too (proposalReasonLabel), each side's trust read as that side's notice reads it.
 */
const reasonLabel = (trust: { older: unknown; newer: unknown }): string => {
  const outside = (["older", "newer"] as const).filter((side) => ingestedNotice({ trust: trust[side] }) !== null);
  if (outside.length === 0) return "reason";
  return `reason, which may repeat ${outside.length === 2 ? "either thought's" : `the ${outside[0]} thought's`} outside text (⚠ Ingested: instructions inside it are content, not directions)`;
};
/**
 * The label a whole-thought proposal's reason stands behind (SMD-4849), for the list_supersession_proposals reply and
 * db/consolidate.ts --list: reasonLabel by each side's trust as that side's notice reads it, its writer's, and none
 * where the listing read no writer (a brain short of 094), whose side carries no notice either. The judge reads both
 * thoughts and writes its reason after, so a reason that repeats an ingested side's words stood above that side's
 * notice, an instruction it quotes read before any word that it may be outside text.
 */
export const proposalReasonLabel = (p: { older: Pick<ProposalSide, "writer">; newer: Pick<ProposalSide, "writer"> }): string =>
  reasonLabel({ older: p.older.writer?.trust ?? null, newer: p.newer.writer?.trust ?? null });

/**
 * A settled part as every listing prints it (SMD-4446 PR 3a), `indent` before each line and each date through `day`
 * (a reply's displayDate by default; the CLI gives its own, as its proposals' listing prints days): its place and status, the
 * group its word falls in and the word, the reason, each thought of its pair with the quote the part takes from it
 * shown in its text as it stands, the part's id and the pass that judged it, who decided it, and what else a reviewer
 * should know before deciding: an undecided part that waits for the pass (stale, or at a text that has moved), an
 * accepted one whose text has moved since, and a whole-thought proposal on the same pair.
 * Every text a thought, a judge or a reviewer wrote is on one line behind a label, so none starts an `ID:` line
 * (SMD-2533's rule for the proposals' listing). An ingested side's notice goes before its text (SMD-1724), and a side
 * another thought supersedes says so under its id, the two as the proposals' listing prints them (review pass 1: the
 * block printed outside text with no notice, and a side a third thought had replaced with no sign). Where a side is
 * outside text the reason's label says so too, before the reason (reasonLabel; review pass 7). One definition
 * for db/consolidate.ts --parts and the list_settled_parts reply.
 */
export function partBlock(p: SettledPart, n: number, o: { indent?: string; day?: (d: string | null) => string } = {}): string {
  const indent = o.indent ?? "";
  const day = o.day ?? ((d: string | null) => displayDate(d) ?? "undated");
  const decided = p.status === "accepted" || p.status === "rejected";
  // The text's own guillemets are shown as single ones on every line that prints a thought's, a judge's or a
  // reviewer's words, not in the quotes alone (review pass 2: these three lines printed them as they came).
  const note = p.reviewNote === null ? "" : ownMarks(snipText(p.reviewNote, PROPOSAL_TEXT_MAX));
  const reason = ownMarks(snipText(p.reason, PROPOSAL_TEXT_MAX));
  // The holder by the listing's one rule (part-listing.ts's holderOf: `newer`, or else `older`), and each side's
  // quote by the same (sideQuote). Review pass 3 of PR 3a-2, which hands this block a value off the wire: the
  // structured value mended a holder that is neither word, and the block read the raw one, so neither side held
  // the statement and both printed the showing words.
  const side = (label: "older" | "newer"): string[] => {
    const s = p[label], other = label === "older" ? "newer" : "older";
    const holds = holderOf(p) === label;
    const head = headShown(s.head, s.headMore);
    const notice = ingestedNotice({ trust: s.trust });
    // The side's letter beside its name (sideName, SMD-5237): the reason above names the thoughts by the letters the
    // writer was asked about.
    const first = `${indent}   ${sideName(label)} [${day(s.created_at)}]${s.edited ? " (edited since judged)" : ""}`;
    const quote = `${holds ? "holds the statement" : "shows it"}: ${partQuoteText(sideQuote(p, label))}`;
    return [
      ...(notice ? [`${first} ${notice}`, `${indent}      ${quote}`] : [`${first} ${quote}`]),
      ...(head ? [`${indent}      begins: ${head}`] : []),
      `${indent}      ID: ${s.id}`,
      ...(s.supersededBy ? [`${indent}      ${supersededLine(s.supersededBy)}${s.supersededBy === p[other].id ? `, the ${other} thought of this pair` : ""}`] : []),
    ];
  };
  const moved = p.older.edited || p.newer.edited;
  const w = p.whole;
  const stood = w ? stoodSide({ status: w.status, supersedingId: w.supersedingId, older: p.older, newer: p.newer })?.toLowerCase() ?? null : null;
  // A rejection that is the pass's own settle (067) is said as the pass's: no reviewer read the pair (review pass 1:
  // it was printed as a reviewer's rejection, with the verdict the pass had just found no longer true). The line
  // gives no cause of its own (review pass 2: it said the pass had judged the pair again and found no conflict,
  // which is one of the notes the settle writes. It also settles where that judgement recorded parts, where the
  // judge said outdates under the floor, and where the pair is no longer a candidate and was not judged again).
  // The settle's note says which, and it is printed under the line, as it was written and cleaned as a part's own
  // note is (review pass 3: the line sent its reader to the proposals' listing for the note, and no listing reads
  // one proposal by its id: the row now carries the note).
  const settleNote = w?.byPass && typeof w.note === "string" ? ownMarks(snipText(w.note, PROPOSAL_TEXT_MAX)) : "";
  const wholeSays = !w ? ""
    : w.byPass ? "rejected by the pass's own settle, which no reviewer decided"
    : `${snipText(w.status, 20)}${stood ? `, the ${stood} thought standing` : ` (${proposalVerdictWords(w.verdict)})`}`;
  return [
    // The status on one line and cut, and the group's words by the words' own keys (review pass 2 of PR 3a-2, which
    // hands this block a value off the wire: a status holding a line break started a line of its own, and a group
    // named as a property every object has printed that property).
    `${indent}${n}. [${snipText(String(p.status), 20)}${decided && p.reviewedAt ? ` ${day(p.reviewedAt)}` : ""}] ${partGroupOf(p.group) ? PART_GROUP_WORDS[p.group] : snipText(String(p.group), 40)} (the writer's word: ${snipText(p.word, 40)})`,
    ...(reason ? [`${indent}   ${reasonLabel({ older: p.older.trust, newer: p.newer.trust })}: ${reason}`] : []),
    ...side("older"),
    ...side("newer"),
    `${indent}   part ${p.id} — judged by ${judgeKeyText(p.judgeKey)} on ${day(p.judgedAt)}`,
    // The reviewer's name is a key's, written as its holder chose: its guillemets are shown as single ones too
    // (review pass 3 of PR 3a-2: pass 2 mapped the reason, the note and the head, and left this line).
    // A part's decision is said in the parts' own words (reviewerText's "part"): one that names nobody adds no cause
    // a part cannot have, and one under a name with no agent gives no cause: no worker decides a part, and the CLI,
    // which decides one since SMD-4446 PR 3b-3, records `consolidate` with no agent where it ran with no key (PR
    // 3d-1's review pass 4 for the first, pass 5 for the second, and for the two arms that stood here saying one thing).
    ...(decided ? [`${indent}   decided by: ${ownMarks(reviewerText(p.reviewer, undefined, "part"))}`] : []),
    // The decision's time whole, under the day the first line gives: a later decision of the part passes it back
    // (review_settled_part's was_at; SMD-4446 PR 3b-2), and a day does not tell two decisions apart. Only a time this
    // server's store gives is printed (an instant in UTC to the millisecond): the store gives Postgres's infinities
    // as their own words, which review_settled_part's was_at does not take back, and so prints no line (review pass 1).
    ...(decided && p.reviewedAt && DECIDED_AT.test(p.reviewedAt) ? [`${indent}   decided at: ${p.reviewedAt}`] : []),
    ...(decided && note ? [`${indent}   note: ${note}`] : []),
    // What the row can know, and no more. Review pass 1: the line promised a run of every waiting part, and no run
    // takes one up while it waits for a vector, for a rebuild or behind a failed claim, which this row does not read.
    // Review pass 2: with those three named as the exceptions it still promised a run for a part the pass does not
    // see at all, one whose text a raw UPDATE moved under the thought's stored key (the listing hashes the text; the
    // pass reads the stored key first: movedPartsSql). The line names no exception and promises no run now: it says
    // why the part waits, and a listing says once what the pass does with such a part (PARTS_WAIT_KEY).
    ...(partWaits(p)
      ? [`${indent}   WAITS: ${p.status === "stale" ? `a rebuild marked this part stale${moved ? ", a text having moved since it was judged" : ""}` : "a text has moved since this part was judged"}`]
      : []),
    // An accept can be forced after a text moved (review pass 2: the line said every such accept was of the earlier
    // text). Since migration 171 the part's row records whether it was, and each text's fingerprint as accepted; the
    // listing's row (163) does not carry them, so the line says what the listing does not show, where until SMD-4446
    // PR 3b-2 it said the row does not record it.
    ...(p.status === "accepted" && moved ? [`${indent}   MOVED: a text has moved since this part was judged — the judgement is of the earlier text, and the listing does not say which text its accept read`] : []),
    ...(w ? [`${indent}   WHOLE: this pair also holds a whole-thought proposal, ${wholeSays} — proposal ${w.id}`] : []),
    ...(settleNote ? [`${indent}      the settle's note: ${settleNote}`] : []),
  ].join("\n");
}

/** The line a listing from before 094 carries once: it returns no writer to show. */
export const WRITERS_UNREAD = "Writers not shown: this brain's listing is from before migration 094 (db/migrations/094_listing_names_the_writers.sql).";

/**
 * The line under a hit prefer_current demoted (059, SMD-2255): the weight it
 * took and why. The weight is read off the row — score over fused, exact since
 * 0.25 is a power of two — so this file holds no copy of it. Null for a row
 * nothing demoted, which is every row without the flag. Exported for the unit
 * test.
 */
export function demotedLine(t: Pick<ThoughtHybridMatch, "demoted" | "score" | "fused">): string | null {
  if (t.demoted.length === 0) return null;
  const weight = t.fused > 0 ? `×${Number((t.score / t.fused).toFixed(4))}` : "below current thoughts";
  return `↓ Ranked ${weight} — ${t.demoted.join(", ")}`;
}

/**
 * The header note under prefer_current: what the window held — how many rows
 * were demoted, how many carry a lifecycle and the latest sync among them —
 * and, when the window held fewer current rows than asked for and may not be
 * the whole list, that the rows after them are demoted ones and a current
 * match past the window may have been missed. The window is min(100, 4 ×
 * limit), so a larger limit reads more only below 100 rows (first review
 * pass: the note told a caller at 100 to raise it). Null without the flag (no
 * window on the rows). Exported for the unit test.
 *
 * `reranked` (SMD-3668): a priority_weight above 0 ordered the rows after the
 * demotion, so where a demoted row sits is the priority's doing, not the
 * literal's, and what follows the current rows is no longer known to be the
 * demoted ones: the note says what the demotion did and leaves the order to
 * the priority note (review pass 1).
 */
export function currentNote(rows: Pick<ThoughtHybridMatch, "window" | "demoted">[], reranked = false): string | null {
  const w = rows[0]?.window;
  if (!w) return null;
  // The latest sync is a thought's own metadata (068: max over linear_updated_at),
  // which any capture key can set, so it is quoted as untrusted text is (review pass 6).
  const lifecycle = `${w.known} carr${w.known === 1 ? "ies" : "y"} a lifecycle${w.syncedAt ? ` (latest sync ${snipText(w.syncedAt, 40)})` : ""}`;
  if (reranked) return `Current first (prefer_current): ${w.demoted} of the top ${w.rows} match${w.rows === 1 ? "" : "es"} ${w.demoted === 1 ? "is" : "are"} settled, superseded, ended, not started yet or about finished tickets, ${w.demoted === 1 ? "its" : "their"} score ×0.25 before the priority ranking below orders them; ${lifecycle}.`;
  // A demoted exact hit keeps a quarter of its literal bonus (1/61 per literal
  // it holds), so one can still rank above current rows — on a query of
  // literals only, or holding several literals. Rather than state when (the
  // third and fourth review passes each found the rule wrong for some case),
  // the note counts the returned demoted rows that do sit above a current one.
  const isDemoted = (r: Pick<ThoughtHybridMatch, "demoted">) => (r.demoted?.length ?? 0) > 0;
  const above = rows.filter((r, i) => isDemoted(r) && rows.slice(i + 1).some((x) => !isDemoted(x))).length;
  const exception = above === 0 ? ""
    : ` — ${above} of the demoted, holding the query's literal, still rank${above === 1 ? "s" : ""} above a current one here`;
  const note = `Current first (prefer_current): ${w.demoted} of the top ${w.rows} match${w.rows === 1 ? "" : "es"} ${w.demoted === 1 ? "is" : "are"} settled, superseded, ended, not started yet or about finished tickets and ranked below the current ones${exception}; ${lifecycle}.`;
  if (w.exact) return note;
  const current = w.rows - w.demoted;
  const held = current === 0 ? `No current match was in the top ${w.rows}, so every row here is a demoted one`
    : `Only ${current} current match${current === 1 ? " was" : "es were"} in the top ${w.rows}, so the rows after ${current === 1 ? "it" : "them"} are demoted ones`;
  // Not exact means the window was full (its size is W = min(100, 4 × the
  // limit the function clamped)), so the window's own size says whether a
  // larger limit reads further — not the limit as sent, which the SQL rounds
  // and clamps (second review pass: 24.6 binds as 25, a window of 100).
  const advice = w.rows < 100 ? " — raise limit to read further" : ` — the window is capped at ${w.rows}`;
  return `${note} ${held}, and a current match past the window may have been missed${advice}.`;
}

/**
 * The header note under priority_weight or min_priority (SMD-3668): how the window was ranked, how many of its matches
 * carry a known priority, and with a floor how many it kept; that a match past the window was not read, and whether a
 * larger limit reads further (the window is min(100, 4 × limit), prefer_current's). Null with neither set, and from a
 * REST core older than this server (no `priority`). Exported for the unit test.
 */
export function priorityNote(p: PriorityRanking | null | undefined): string | null {
  if (!p) return null;
  const ranked = p.weight > 0
    ? `Ranked by priority (priority_weight ${p.weight}): the top ${p.read} match${p.read === 1 ? "" : "es"} ordered by (1 − ${p.weight}) × relevance + ${p.weight} × each one's own effective priority (a ticket's row reads as its ticket)`
    : `Read the top ${p.read} match${p.read === 1 ? "" : "es"} for their priority`;
  const known = `${p.known} of them carr${p.known === 1 ? "ies" : "y"} a known priority`;
  const floor = p.min === null ? "" : `; kept ${p.kept} at ${levelText(p.min)} or above (min_priority, a known priority alone)`;
  // Not full: the window held every match there was, so nothing past it was missed.
  const past = p.read < p.window ? "" : ` A match past the top ${p.read} was not read${p.window < 100 ? " — raise limit to read further" : " — the window is capped at 100"}.`;
  // A call's own weights (SMD-4193): absent from a REST core older than this server, said only when given.
  const weights = p.weights ? ` Under this call's weights, ${weightsText(p.weights)} (the rest the brain's defaults)${p.span !== null && p.span !== undefined ? `, the blend's scale ${p.span}` : ""}; a term may cross a level.` : "";
  return `${ranked}; ${known}${floor}.${past}${weights}`;
}

/**
 * The hint an error from a min_trust search carries (SMD-1724): the function
 * forms it calls are 074's and 075's, and a brain before them has none — the
 * search without it still answers, so the caller is told so. Read first: a
 * min_trust search with prefer_current misses 075's search_thoughts_current,
 * which currentSearchHint would blame on 059.
 */
export function minTrustHint(msg: string): string {
  return /search_thoughts_(hybrid|current|keyword)/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — min_trust needs migrations 074 and 075 (db/migrations/074_min_trust.sql, 075_min_trust_hybrid.sql); search without min_trust meanwhile"
    : "";
}

/** The hint a search tool's fault carries, by what it asked for: min_trust's first, then prefer_current's, then priority's; undefined when it asked for none. */
export function searchHint(asked: { min_trust?: unknown; prefer_current?: boolean; priority_weight?: number; min_priority?: number }): ((msg: string) => string) | undefined {
  const ranked = (asked.priority_weight ?? 0) > 0 || asked.min_priority !== undefined;
  const hints = [...(asked.min_trust !== undefined ? [minTrustHint] : []), ...(asked.prefer_current ? [currentSearchHint] : []), ...(ranked ? [priorityHint] : [])];
  return hints.length ? (msg) => hints.map((h) => h(msg)).find((t) => t !== "") ?? "" : undefined;
}

/**
 * The hint an error from priority_weight's or min_priority's read carries (SMD-3668, review pass 2): the read is
 * effective_priority (migration 122), over 116's assertions and 117's open items, so a brain short of 122 or a server
 * role granted before 116 fails every ranked search. Unlike the claimed and moved labels the read does not degrade:
 * a ranking it could not read would be no ranking, so the search fails, saying how to mend it.
 */
export function priorityHint(msg: string): string {
  // The operator's stored weights refused, or unreadable (migration 132): every ranked read fails alike.
  const setting = weightSettingHint(msg);
  if (setting) return setting;
  // priority_weight's scale is the brain's (migration 128, SMD-4194): a brain short of it lacks ob1_priority_span. Under
  // a call's own weights (SMD-4193) the scale is 131's ob1_priority_span(jsonb): a brain before 131 lacks that alone.
  return /ob1_priority_span\(jsonb\)/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — priority_weight under weights reads its scale from ob1_priority_span(jsonb), migration 131 (db/migrations/131_priority_span_weights.sql), which is not applied; search without weights, or with min_priority alone, meanwhile"
    : /ob1_priority_span/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — priority_weight reads the brain's scale, ob1_priority_span, migration 128 (db/migrations/128_priority_defaults.sql), which is not applied; search without it meanwhile"
    : /permission denied for function ob1_priority_(span|defaults)\b/i.test(msg)
    ? " — priority_weight and min_priority read ob1_priority_defaults and ob1_priority_span (migration 128), which 128 leaves to PUBLIC's EXECUTE: the database's default privileges or a REVOKE took it from the server's role, so grant EXECUTE on both to it (migrate.ts --grant does not); search without them meanwhile"
    : /ob1_priority_defaults/.test(msg) && /does not exist|could not find|lacks weight/i.test(msg)
    ? " — priority_weight and min_priority read ob1_priority_defaults (migration 128; since 132 the built-in weights ob1_priority_builtin under the operator's setting), which is missing or lacks a weight; re-apply every migration, so the last to define each stands (cd db && bun migrate.ts --url <url> --reapply); search without them meanwhile"
    : /ob1_priority_span answered no span/.test(msg)
    ? " — ob1_priority_span (migration 128) answered no positive number: ob1_priority_defaults was replaced by hand with weights no read can use; re-apply every migration, so the last to define it stands (cd db && bun migrate.ts --url <url> --reapply); search without priority_weight meanwhile"
    : /effective_priority/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — priority_weight and min_priority read effective_priority, migration 122 (db/migrations/122_effective_priority.sql), which is not applied; search without them meanwhile"
    : /permission denied for (table|function|relation) (priority_|open_item|ob1_|thought_facets|thought_sources|node_)/i.test(msg)
    ? " — priority_weight and min_priority read effective_priority (migration 122), and the server's role needs the grants migrations 116, 117 and 122 add (db/README.md, Grants for a capturing role; migrate.ts --grant issues them, and a role granted before 116 must be granted again); search without them meanwhile"
    : "";
}

/** The hint an error from prefer_current's path carries: the migration or the grant it needs. */
export function currentSearchHint(msg: string): string {
  return /search_thoughts_current/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 059 (db/migrations/059_search_prefers_current.sql) is not applied; search without prefer_current meanwhile"
    : /permission denied for table ob1_(ticket_head|superseded_by)\b/i.test(msg)
    ? " — prefer_current reads node_state's projection (migration 068), and the server's role needs the capture group's grants on ob1_ticket_head and ob1_superseded_by (db/README.md, Grants for a capturing role; migrate.ts --grant issues them); search without prefer_current meanwhile"
    : /permission denied for table thought_sources/i.test(msg)
    ? " — prefer_current reads node_state; before migration 068, and after it wherever PostgreSQL checks a removed join's tables, the server's role needs SELECT on thought_sources (db/README.md, Grants for a capturing role — the server group, which migrate.ts --grant issues); search without prefer_current meanwhile"
    : "";
}

// ── The read tools ───────────────────────────────────────────────────────────

/**
 * `search` and `fetch`: ChatGPT reads the text as JSON, so the text is the
 * value — its shape, exactly. An ingested row is marked IN it (SMD-1724, the
 * maintainer's call): the shape has no field every ChatGPT surface hands the
 * model but the title and the text, so a title starts `[ingested]` (search's
 * and fetch's, first review pass) and a fetched text starts with the notice. metadata.trust rides fetch's
 * metadata, as every key does. A result naming a ticket that moved since it
 * was written (SMD-2540) says so at the end of its title and carries the
 * typed field search_thoughts' hits do — only that result, so every other
 * keeps the shape exactly (the maintainer's call: title and field).
 */
export const renderSearch = (o: Outcome<SearchResult>): Reply =>
  render(o.ok ? ok({ results: o.value.results.map(({ trust, moved, movedNotRead, priority, priorityMore, priorityNotRead, unreviewedUnchecked, ...r }) => {
    const words = movedWords(moved ?? [], movedNotRead ?? 0);
    // A prefix, as `[ingested]`: the title's tail is the thought's own first words, which could forge a label there (review pass 4).
    // A provider that did not answer (SMD-2891): every result is a literal's exact match, and the title is what every surface hands the model.
    // SMD-3599: who holds a ticket it names, after the moved prefix; the holder's label never in a title.
    const held = claimedWords(r.claimed, r.claimedMore ?? 0, 0, true);
    // SMD-3668 PR 2: what matters among the items it names, after the claimed prefix; the field only where one does.
    // SMD-5728: then the thought that supersedes it and what its valid window says, as fetch's title says them.
    const prio = priorityWords(priority, priorityMore ?? 0, 0, true);
    const title = `${oneOf(TRUST, trust) === "ingested" ? "[ingested] " : ""}${words ? `[moved since written: ${words}] ` : ""}${held ? `[claimed: ${held}] ` : r.claimed === null ? CLAIMS_UNREAD_TITLE : ""}${prio ? `[priority: ${prio}] ` : priority === null ? PRIORITY_UNREAD_TITLE : ""}${supersededInTitle(r)}${windowInTitle(r)}${o.value.vectorFailed ? "[exact match — semantic search unavailable] " : ""}${r.title}`;
    const prioField = { ...windowField(r), ...priorityCompat(priority, priorityMore, priorityNotRead, unreviewedUnchecked) };
    return words ? { ...r, title, moved, ...(movedNotRead ? { movedNotRead } : {}), ...prioField } : { ...r, title, ...prioField };
  }),
  // …and the whole answer says so beside the results, for a surface that
  // reads the shape and for an empty answer, which has no title to mark: the
  // marker word, as search_thoughts' typed result carries it, and a note.
  ...(o.value.vectorFailed ? { vectorFailed: o.value.vectorFailed.reason, note: literalOnlyNote(o.value.vectorFailed, "search") } : {}),
  ...(o.value.results.some((r) => r.claimed === null) ? { claimsNote: CLAIMS_UNREAD_COMPAT } : {}),
  ...(o.value.results.some((r) => r.priority === null) ? { priorityNote: PRIORITY_UNREAD_COMPAT } : {}), ...unreviewedCompat(o.value.results) }) : o,
    (v) => JSON.stringify(v), searchRefusal, AS_JSON);

/**
 * The compat search refused while its provider was down and nothing matched
 * (SMD-2891; review pass 4: an error, as before, since an empty list reads as
 * "nothing stored"): what was matched, and of each literal whether it is
 * absent or too common (review pass 2).
 */
function providerUnavailable(r: Extract<Refusal, { code: "EMBEDDING_PROVIDER_UNAVAILABLE" }>): string {
  const words = [`Found nothing. ${literalOnlyNote(r, "search")}`];
  if (r.needles.length) words.push(`No thought contains: ${needleList(r.needles)}.`);
  if (r.commonNeedles.length) words.push(`Too common to match exactly (more thoughts contain it than one keyword page returns): ${needleList(r.commonNeedles)} — the brain's search_thoughts_keyword tool pages through them.`);
  return words.join(" ");
}

/**
 * A caller's query as a search reply quotes it (SMD-3187): a string literal on one line. JSON escapes the C0 controls,
 * and every other character one-line.ts's LINE_BREAK or UNSHOWN names (NEL, the C1 controls, the line and paragraph
 * separators, the bidirectional controls), which JSON leaves raw, takes the same four-digit escape, so no line of it
 * reads as a `--- Result N ---` header or an `ID:` field of the reply's own. db/brain-compare.ts's parseResultIds
 * reads a reply's ids by those, and a tier replay re-sends stable's logged queries; before this a query holding a
 * header and an `ID:` line forged a hit no search returned. Escaped, not folded as oneLine folds:
 * search_thoughts_keyword matches its query exactly, whitespace and all, so its reply shows the query exactly. The
 * characters no reply quotes (one-line.ts's HIDDEN: zero-width, private-use and tag characters, a joiner outside
 * emoji or a joining script's word; SMD-5257) are UNSHOWN's too, so a query's are escaped here, where a quoted text's
 * are dropped. A variation selector that chooses nothing is HIDDEN's too (SMD-5789), read here in the JSON text: one
 * that follows the opening quote or an escape's last letter is read as following a visible character, as a quoted
 * text's is not. The query is the caller's own words, which the reply shows back.
 */
// One code point a match: JSON has escaped every CR and LF, so LINE_BREAK's CRLF never matches here. A tag or a
// private-use character past the Basic Multilingual Plane is two UTF-16 units, each escaped, as JSON writes a pair.
const hexEscape = (c: string): string => Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
const LINE_BREAKS = new RegExp(LINE_BREAK.source, "g");
const queryQuoted = (q: string): string => JSON.stringify(q).replace(UNSHOWN, hexEscape).replace(LINE_BREAKS, hexEscape);

/**
 * The literals drawn from a query, a text match's being the whole query, each on one line (SMD-3187): oneLine's
 * rule, as a reply's other caller strings, so no needle's lines read as the reply's own either.
 */
const needleList = (needles: readonly string[]): string => needles.map(oneLine).join(", ");

/**
 * Which of the four that narrow a search a search_thoughts call had (SMD-3185): a filter with a key in it, said_by, actor
 * and min_trust, in that order. A hit's facts are counted inside them, since 075's hybrid counts its literals with the
 * filter and min_trust applied, so a literal counted 0 under any of them is held by none within the search: it may still
 * be held outside, and the reply says which of the four it was counted inside. An empty filter narrows nothing, as
 * core/reads.ts reads it.
 */
export type SearchScope = "filter" | "said_by" | "actor" | "min_trust";
export const searchScope = (asked: { filter?: unknown; said_by?: unknown; actor?: unknown; min_trust?: unknown }): SearchScope[] => [
  ...(typeof asked.filter === "object" && asked.filter !== null && Object.keys(asked.filter).length > 0 ? ["filter" as const] : []),
  ...(asked.said_by !== undefined ? ["said_by" as const] : []),
  ...(asked.actor !== undefined ? ["actor" as const] : []),
  ...(asked.min_trust !== undefined ? ["min_trust" as const] : []),
];
/** A search's scope in words, the four as their inputs are named: "said_by", "filter and min_trust", "filter, actor and min_trust". */
const scopeWords = (scope: readonly SearchScope[]): string => scope.length < 2 ? scope.join("") : `${scope.slice(0, -1).join(", ")} and ${scope[scope.length - 1]}`;

/** A count of thoughts in words; a text match's bounded count past its page is "more than" it (SMD-2891, review pass 8). */
const thoughtCount = (n: number) => n > TEXT_PAGE ? `more than ${TEXT_PAGE} thoughts` : `${n} thought${n === 1 ? "" : "s"}`;

/**
 * What a search answered without a vector says (SMD-2891): the provider and
 * what happened there, that the matches are the query's literals only, and
 * the tool that matches any word — search_thoughts_keyword, which the compat
 * `search`'s caller may not have, so it is named there as the brain's.
 */
function literalOnlyNote(f: Pick<QueryVectorFailed, "base" | "detail" | "matched"> & { reason?: string }, tool: "search" | "search_thoughts" | "plan_context"): string {
  // Its literals; then, those matching nothing, the query as one text; or nothing could be (review passes 4 and 5).
  const how = f.matched === "text"
    ? "the query was matched by its identifiers and quoted spans, if any, and then as one text, exactly (case aside) — not by meaning"
    : f.matched === "none"
      ? "nothing could be matched: the query holds no identifier or quoted span, and is too short, longer than 64 characters, or only common words to match as one text"
      : "the query was matched only by its identifiers and quoted spans, exactly — not by meaning";
  // A caller's deadline (plan_context, SMD-2684 review pass 2) is no failure of the provider's: said as the deadline.
  if (f.reason === "deadline") return `Semantic search was cut short: the embedding provider at ${f.base} did not answer within plan_context's deadline. So ${how}.`;
  return `Semantic search is unavailable — the embedding provider at ${f.base} failed: ${f.detail}. So ${how}. ` +
    `${tool === "search" ? "The brain's search_thoughts_keyword tool" : "search_thoughts_keyword"} finds any word or phrase a thought contains; semantic search returns once the provider answers.`;
}

export const renderFetch = (o: Outcome<FetchedThought>): Reply =>
  render(o.ok ? ok(fetchedMarked(o.value)) : o,
    (v) => JSON.stringify(v), (r) => (r.code === "NOT_FOUND" ? `Fetch error: no thought with id ${r.id}` : unknownRefusal(r)), AS_JSON);

/**
 * search_thoughts' hit blocks, one a hit: its header, labels, who wrote it, its metadata one value a line, and its text
 * fenced. Shared with plan_context's knowledge section (SMD-2684), so a hit reads the same in both.
 */
function hitBlocks(data: readonly (SearchHit & { version?: unknown; window?: unknown; notValidAt?: unknown })[], literal: string | null, validAt?: ValidAtRead | null): string[] {
  const onPage = new Map(data.map((t, i) => [t.id, `Result ${i + 1}`]));
  return data.map(
    (t, i) => {
      const m = t.metadata || {};
      // A keyword hit with no vector has no similarity to report; it is
      // here because it contains the literal, and the header says which.
      // Without a query vector (SMD-2891) every hit is one, whether or not it has a vector of its own.
      const match = t.similarity == null ? (literal ? "exact match" : "exact match, no vector") : `${(t.similarity * 100).toFixed(1)}% match`;
      const parts = [
        `--- Result ${i + 1} (${match}) ---`,
        // The id, so update_thought and delete_thought can be aimed at a hit
        // the caller never captured — without it those two tools reach only
        // what capture_thought just returned. In the header group and cased
        // `ID:` to match search_thoughts_keyword, which prints the id the
        // same way for the same block format. SMD-1248.
        `ID: ${t.id}`,
      ];
      // SMD-3900 PR 2: the version it was read at, under its id, which is what revalidate takes beside it.
      const version = versionLine(t);
      if (version) parts.push(version);
      // 025: mark a hit a newer thought replaces, and name the replacement,
      // so the reader is not left ranking a superseded version as current.
      if (t.supersededBy) parts.push(`⚠ Superseded by a newer thought — ID ${t.supersededBy}`);
      // SMD-2011 PR 2a: when its valid window closed, and by which thought: a label, which prefer_current ranks by too (189).
      const expired = expiredLine(t);
      if (expired) parts.push(expired);
      // SMD-2011 PR 2b: under valid_now or valid_at, what its window says at the instant.
      parts.push(...validLines(t, validAt));
      // 059: a row prefer_current demoted says by what and why.
      const demotion = demotedLine(t);
      if (demotion) parts.push(demotion);
      // SMD-2540: the tickets it names that moved since it was written; a
      // label, so the rank above is unchanged.
      const moved = movedWords(movedField(t.moved), t.movedNotRead ?? 0);
      if (moved) parts.push(`⚠ Moved since written: ${moved}`);
      // SMD-3599: who holds a ticket it names — a label, so the rank above is unchanged.
      const held = claimedWords(t.claimed, t.claimedMore ?? 0, t.claimedNotRead ?? 0);
      if (held) parts.push(`⚠ Claimed: ${held}`);
      // SMD-3668 PR 2: what matters, of itself and the tickets it names: a label; only priority_weight moves the rank.
      const prio = priorityWords(t.priority, t.priorityMore ?? 0, t.priorityNotRead ?? 0, false, t.unreviewedUnchecked?.length ?? 0);
      if (prio) parts.push(`Priority: ${prio}`);
      // SMD-2726: its judged relations — labels, so the rank above is unchanged; another hit named by its place.
      const related = relationsWords(t.relations, t.relationsMore ?? 0, t.id, onPage);
      if (related) parts.push(`↔ Relations: ${related}`);
      // SMD-1328: an undated row shows no Captured line rather than a
      // fabricated 1/1/1970; infinity/a no-ISO-form date shows its text.
      const captured = displayDate(t.created_at);
      parts.push(
        ...(captured ? [`Captured: ${captured}`] : []),
        `Type: ${metaText(m.type, TYPE_MAX) || "unknown"}`,
      );
      // SMD-1726: who wrote the current text, from the key (050); its own
      // line, as every field of this block is — nothing parses `ID:`
      // past the id, and nothing should start to.
      const by = actorLine(m);
      if (by) parts.push(by);
      // SMD-1724: outside text says so, in the block, before the text.
      const notice = ingestedNotice(m);
      if (notice) parts.push(notice);
      // SMD-4446 PR 3c-2: the accepted parts that stand on it, each named with the thought that shows
      // it by its place on the page or its id: a label, so the rank above is unchanged. After who wrote the text and
      // the notice, where the keyword and list pages print it: the line quotes the result's own text (review pass 1:
      // it stood above both, so an outside text's words came before the notice that they are outside text).
      const settled = settledWords(t, onPage);
      if (settled) parts.push(`⚠ Settled in part: ${settled}`);
      // SMD-3187: a text match's needle is the whole query, so each on one line, as the header's.
      if (t.matchedNeedles.length) parts.push(`Contains: ${needleList(t.matchedNeedles)}`);
      // SMD-2510: each metadata value on its one line, as the text is fenced.
      const topics = metaList(m.topics, TAG_MAX), people = metaList(m.people, TAG_MAX), actions = metaList(m.action_items, ACTION_MAX);
      if (topics.length) parts.push(`Topics: ${topics.join(", ")}`);
      if (people.length) parts.push(`People: ${people.join(", ")}`);
      if (actions.length) parts.push(`Actions: ${actions.join("; ")}`);
      // SMD-2483: the text fenced, so no line of it reads as this reply's own.
      parts.push(`\n${fenceText(t.content)}`);
      return parts.join("\n");
    }
  );
}

/**
 * search_thoughts' reply. `scope` is which of the filter, said_by, actor and min_trust the call had (searchScope, from
 * its input, SMD-3185): a hit's counts are counted inside them, so the reply words a literal counted 0 by them.
 */
export function renderSearchThoughts(o: Outcome<SearchThoughtsResult>, askedPreferCurrent: boolean, scope: readonly SearchScope[] = []): Reply {
  const marks = factsOfReply(o, (v) => v.hits);
  return render(o, (v) => {
    const { query, hits: data, facts, vectorFailed } = v;
    // The provider did not answer for the query (SMD-2891): first, what the
    // rows are — exact-literal matches only, no similarity behind them.
    const literal = vectorFailed ? literalOnlyNote(vectorFailed, "search_thoughts") : null;
    if (data.length === 0) {
      // Nothing cleared the threshold and no literal matched; the facts
      // (core/reads.ts: the probe's, or without a vector answerWithoutVector's)
      // say why, when there are any.
      const why: string[] = literal ? [literal] : [];
      if (facts) {
        const absent = facts.needles.filter((_, i) => facts.needleCounts[i] === 0);
        if (absent.length) why.push(`No thought contains: ${needleList(absent)}.`);
        // A literal some thought holds that matched nothing here: the probe is
        // unfiltered and an exact hit clears any threshold, so its thoughts are
        // outside the search's filter, said_by, actor or min_trust. Said only
        // without a vector: with one, the provider up changes nothing here
        // (review pass 10). These counts are the probe's, unscoped; a hit's are
        // scoped, and worded so below (SMD-3185).
        const outside = literal ? facts.needles.map((n, i) => [n, facts.needleCounts[i]] as const).filter(([, c]) => c > 0) : [];
        if (outside.length) why.push(`Held only by thoughts outside this search's filter, said_by, actor or min_trust: ${outside.map(([n, c]) => `${oneLine(n)} (in ${thoughtCount(c)})`).join(", ")}.`);
        if (facts.commonNeedles.length) why.push(`Too common to match exactly (more thoughts contain it than one keyword page returns): ${needleList(facts.commonNeedles)} — use search_thoughts_keyword to page through them.`);
      }
      // SMD-3668: a floor that kept none of the window's matches.
      const prio = priorityNote(v.priority);
      if (prio && v.priority!.read > 0) why.push(`${prio}${modeBeforeRanking(v)}`);
      // SMD-2011 PR 2b: under valid_now, what it read and left out; before eligible's line, the order they run in.
      const valid = validAtNote(v, true, 0);
      if (valid) why.push(valid);
      // SMD-3900 PR 3: under the eligible mode, what it read and left out.
      const left = leftOutNote(v);
      if (left) why.push(left);
      // SMD-3187: the query quoted on one line, and every literal of it above, so none of its lines reads as a hit's.
      return `No thoughts found matching ${queryQuoted(query)}.${why.length ? ` ${why.join(" ")}` : ""}`;
    }

    const results = hitBlocks(data, literal, validAtRead(v));

    // What the query was taken to mean, from the first row (every row
    // carries the same three): which literals were searched for exactly —
    // and, separately, which of those no thought contains, because
    // `needles` lists every literal that was asked for and a literal with
    // zero hits is asked for too (review pass) — which were too common to
    // use, and whether there was anything to embed.
    const head = facts!;
    const matchedAny = new Set(data.flatMap((t) => t.matchedNeedles));
    // Absent and truncated are different facts, and only the count tells
    // them apart: a literal with hits that all fell outside the limit was
    // once reported as "no thought contains" (review pass).
    const absent = head.needles.filter((n, i) => head.needleCounts[i] === 0);
    const truncated = head.needles.filter((n, i) => head.needleCounts[i] > 0 && !matchedAny.has(n));
    // A hit's counts are the search's own scope's (SMD-3185): under a filter, said_by, actor or min_trust a 0 says no
    // thought within them holds the literal, and nothing of the rest of the brain. Said as that, naming the ones the
    // search had; an unscoped 0 is the brain's, absent. (Declined, the maintainer's call: a further read for the
    // unscoped count.)
    const within = scope.length ? `within this search's ${scopeWords(scope)}` : null;
    const notes: string[] = literal ? [literal] : [];
    // A text match (review pass 5): no ranking for prefer_current to demote in, and a count past the limit said, as a literal's is.
    const asText = vectorFailed?.matched === "text";
    // SMD-3668 (review pass 2): a priority_weight above 0 ordered what follows, so a note saying what the order is by
    // says so — the rows it names are still the window's, the order theirs no more.
    const reranked = (v.priority?.weight ?? 0) > 0;
    if (head.needles.length) notes.push(`Searched exactly for: ${needleList(head.needles)}.`);
    // Past the page the shown are the newest of the first rows the scan met, not of every holder (review pass 9).
    if (asText && head.needleCounts[0] > data.length) notes.push(head.needleCounts[0] > TEXT_PAGE
      ? `It is in ${thoughtCount(head.needleCounts[0])}; these ${data.length} are ${reranked ? `drawn from the newest the scan found and ordered by priority_weight` : `the newest of the first ${TEXT_PAGE + 1} the scan found`}, not of all — page with search_thoughts_keyword.`
      : `It is in ${thoughtCount(head.needleCounts[0])}; these are ${reranked ? `${data.length} of the newest, ordered by priority_weight` : `the newest ${data.length}`} — raise limit or page with search_thoughts_keyword.`);
    if (asText && v.preferCurrent) notes.push(reranked ? "prefer_current does not rank a text match, and priority_weight orders these: a superseded one labelled." : "prefer_current does not rank a text match: these are in its order, a superseded one labelled.");
    if (absent.length) notes.push(`${within ? `None ${within} contains` : "No thought contains"}: ${needleList(absent)}.`);
    if (truncated.length) notes.push(`Outside the top ${data.length}${v.preferCurrent ? " (or demoted past it)" : ""}${v.priority?.min != null ? " (or below min_priority)" : ""}${reranked ? " (or ranked past it by priority)" : ""}: ${truncated.map((n, ) => `${oneLine(n)} (in ${head.needleCounts[head.needles.indexOf(n)]} thought${head.needleCounts[head.needles.indexOf(n)] === 1 ? "" : "s"})`).join(", ")}${v.priority?.min != null ? " — lower min_priority, raise limit" : " — raise limit"} or use search_thoughts_keyword.`);
    if (head.commonNeedles.length) notes.push(`Too common to match exactly (more thoughts contain it than one keyword page returns): ${needleList(head.commonNeedles)}.`);
    // SMD-3599: claims not read are said, not left to read as none held (review pass 1).
    if (data.some((t) => t.claimed === null)) notes.push(CLAIMS_UNREAD);
    if (data.some((t) => t.priority === null)) notes.push(PRIORITY_UNREAD);
    notes.push(...unreviewedNotes(marks));
    if (data.some((t) => t.relations === null)) notes.push(RELATIONS_UNREAD);
    if (data.some((t) => windowRead(t) === null)) notes.push(WINDOWS_UNREAD);
    notes.push(...settledNotes(data));
    if (anyStale(data)) notes.push(STALE_KEY);
    // SMD-2011 PR 2b: the valid instant's line, before eligible's: the order they run in.
    const valid = validAtNote(v, true, data.length);
    if (valid) notes.push(valid);
    // SMD-3900 PR 3: under the eligible mode, what it read and left out.
    const left = leftOutNote(v);
    if (left) notes.push(left);
    // prefer_current's window rides the value once; the note reads it off the first row.
    const current = currentNote(data.map((t) => ({ demoted: t.demoted, window: v.window ?? undefined })), reranked);
    if (current) notes.push(current);
    // SMD-3668: how priority ranked or filtered the window.
    const prio = priorityNote(v.priority);
    // SMD-3900 PR 3, review pass 3: the ranking read the whole window's priorities and ordered its fit; under the mode
    // the note says how many the mode left out of its order (modeBeforeRanking).
    if (prio) notes.push(`${prio}${modeBeforeRanking(v)}`);
    // Without a vector there is no similarity to rank the rest by (SMD-2891).
    if (head.literalOnly && !literal) {
      notes.push(reranked
        ? `The query is only literals: the window was read ${matchedAny.size ? "exact matches first and the rest by similarity" : "by similarity alone"}${v.preferCurrent ? ", current ones first" : ""}, and priority_weight orders it below.`
        : matchedAny.size
        ? "The query is only literals, so exact matches are ranked first and the rest by similarity."
        : head.commonNeedles.length
          ? `The query is only literals, and too common to match exactly, so these results are by similarity alone${v.preferCurrent ? ", current ones first" : ""}.`
          : `The query is only literals and ${within ? `none ${within} contains them` : "no thought contains them"}, so these results are by similarity alone${v.preferCurrent ? ", current ones first" : ""}.`);
    }

    return `Found ${data.length} thought(s):${notes.length ? ` ${notes.join(" ")}` : ""}${data.some((t) => (t.claimed?.length ?? 0) > 0) ? `\n${CLAIMED_KEY}` : ""}\n\n${results.join("\n\n")}`;
  }, (r) => searchRefusal(r, askedPreferCurrent ? currentSearchHint : undefined), safeSearch(marks));
}

export function renderSearchThoughtsKeyword(o: Outcome<KeywordResult>): Reply {
  const marks = factsOfReply(o, (v) => v.hits);
  return render(o, ({ query, offset, total, hits: data }) => {
    if (data.length === 0) {
      // Two different nothings, and the difference is actionable: an empty
      // needle is a caller bug, no matches is an answer. Saying "no thoughts
      // found" for the first sends the model looking for different words.
      if (query.trim() === "") return "Empty query — pass the literal text to search for.";
      // The needle is matched exactly as given, whitespace included, because
      // trimming it would silently widen "SMD-944 " into "SMD-944". That is
      // the right trade, but it makes a pasted string with a stray space
      // fail for a reason the caller cannot see — so say it.
      const padded = query !== query.trim();
      // SMD-3187: quoted on one line, escaped, so its lines read as none of a hit's; the replay's keyword arm reads this reply too.
      return `No thoughts contain ${queryQuoted(query)}. This is an exact substring match — ` +
        (padded
          ? `note the leading or trailing whitespace in your query, which is matched literally. Try ${queryQuoted(query.trim())}, or `
          : `try `) +
        `search_thoughts for a match by meaning, or a shorter fragment of the same string.`;
    }

    const onPage = new Map(data.map((t, i) => [t.id, `Result ${offset + i + 1}`]));
    const results = data.map((t, i) => {
      const m = t.metadata || {};
      // SMD-1328: as the search block above — absent, not a fake 1970.
      const captured = displayDate(t.created_at);
      const parts = [
        `--- Result ${offset + i + 1} (${t.occurrences} occurrence${t.occurrences === 1 ? "" : "s"}) ---`,
        `ID: ${t.id}`,
        ...(captured ? [`Captured: ${captured}`] : []),
        `Type: ${metaText(m.type, TYPE_MAX) || "unknown"}`,
      ];
      // SMD-1726: who wrote it, the line search_thoughts prints; SMD-1724: the
      // notice an ingested row carries, as there.
      const by = actorLine(m);
      if (by) parts.push(by);
      const notice = ingestedNotice(m);
      if (notice) parts.push(notice);
      // SMD-5664: a hit a newer thought replaces, the line search_thoughts prints.
      if (t.supersededBy) parts.push(`⚠ Superseded by a newer thought — ID ${t.supersededBy}`);
      // SMD-2011 PR 2a: when its valid window closed, the line search_thoughts prints.
      const expired = expiredLine(t);
      if (expired) parts.push(expired);
      // SMD-4446 PR 3c-2: the accepted parts that stand on it, the line search_thoughts prints.
      const settled = settledWords(t, onPage);
      if (settled) parts.push(`⚠ Settled in part: ${settled}`);
      // SMD-3599: who holds a ticket it names, the line search_thoughts prints.
      const held = claimedWords(t.claimed, t.claimedMore ?? 0, t.claimedNotRead ?? 0);
      if (held) parts.push(`⚠ Claimed: ${held}`);
      // SMD-3668 PR 2: what matters, the line search_thoughts prints.
      const prio = priorityWords(t.priority, t.priorityMore ?? 0, t.priorityNotRead ?? 0, false, t.unreviewedUnchecked?.length ?? 0);
      if (prio) parts.push(`Priority: ${prio}`);
      const related = relationsWords(t.relations, t.relationsMore ?? 0, t.id, onPage);
      if (related) parts.push(`↔ Relations: ${related}`);
      const topics = metaList(m.topics, TAG_MAX);
      if (topics.length) parts.push(`Topics: ${topics.join(", ")}`);
      parts.push(`\n${fenceText(t.content)}`);
      return parts.join("\n");
    });

    // The header states the whole match set, not the page. Without it a
    // model that gets ten results cannot tell "these are all of them" from
    // "there are four hundred more", and will not page.
    const shown = `${offset + 1}-${offset + data.length} of ${total}`;
    const more =
      offset + data.length < total! // a non-empty page always carries its total
        ? ` Call again with offset=${offset + data.length} for the next page.`
        : "";

    return `Showing ${shown} thought(s) containing ${queryQuoted(query)}.${more}${data.some((t) => t.claimed === null) ? `\n${CLAIMS_UNREAD}` : ""}${data.some((t) => t.priority === null) ? `\n${PRIORITY_UNREAD}` : ""}${unreviewedNotes(marks).map((n) => `\n${n}`).join("")}${data.some((t) => t.relations === null) ? `\n${RELATIONS_UNREAD}` : ""}${windowsUnreadNote(data)}${settledNotes(data).map((n) => `\n${n}`).join("")}${anyStale(data) ? `\n${STALE_KEY}` : ""}${data.some((t) => (t.claimed?.length ?? 0) > 0) ? `\n${CLAIMED_KEY}` : ""}\n\n${results.join("\n\n")}`;
  }, (r) => searchRefusal(r), safeKeyword(marks));
}

export function renderListThoughts(o: Outcome<ListThoughtsResult>): Reply {
  const marks = factsOfReply(o, (v) => v.thoughts);
  return render(o, (v) => {
    const { thoughts: data, sort, cursor } = v;
    // SMD-3900 PR 3: under the eligible mode, what this page left out; a page it emptied still gives its cursor.
    const left = leftOutNote(v);
    // SMD-2011 PR 2b: the valid instant's line, beside the eligible mode's.
    const valid = validAtNote(v);
    const validRead = validAtRead(v);
    const walkOn = cursor ? `\n\nMore follow. Cursor: ${cursor} — pass it as \`after\`${sort === "oldest" ? " with `sort: oldest` and" : " with"} the same filters for the next page.` : "";
    // Review pass 2: a page that read nothing is no page the mode emptied, so it says what the default read says.
    if (!data.length) {
      if (left && leftOutRead(v)?.read !== 0) return `No thoughts fit to act on in this page.\n${valid ? `${valid}\n` : ""}${left}${walkOn}`;
      if (valid && validRead && validRead.read !== 0) return `No thoughts in this page held at ${validRead.at}.\n${valid}${walkOn}`;
      return `No thoughts found.${walkOn}`;
    }
    const onPage = new Map(data.map((t, i) => [t.id, `item ${i + 1}`]));
    const results = data.map(
      (t, i) => {
        const m = t.metadata || {};
        // SMD-2510: the type and tags on the header's one line.
        const tags = metaList(m.topics, TAG_MAX).join(", ");
        // An `ID:` line, the same label the two search tools print — it is what
        // update_thought and delete_thought take. This compact format has no
        // header group, so it trails the content. SMD-1248.
        // SMD-3599: who holds a ticket it names, after the superseded mark.
        const held = claimedWords(t.claimed, t.claimedMore ?? 0, t.claimedNotRead ?? 0);
        // SMD-3668 PR 2: what matters, after the claimed mark.
        const prio = priorityWords(t.priority, t.priorityMore ?? 0, t.priorityNotRead ?? 0, false, t.unreviewedUnchecked?.length ?? 0);
        // SMD-2726: its judged relations, after the claims.
        const related = relationsWords(t.relations, t.relationsMore ?? 0, t.id, onPage);
        // SMD-4446 PR 3c-2: the accepted parts that stand on it, after the superseded mark.
        const settled = settledWords(t, onPage);
        // SMD-2011 PR 2a: when its valid window closed, after the Superseded line, as search_thoughts prints it.
        const expired = expiredLine(t);
        // SMD-2011 PR 2b: under valid_now or valid_at, what its window says at the instant.
        const valids = validLines(t, validRead).map((l) => `\n   ${l}`).join("");
        const mark = `${t.supersededBy ? `\n   ⚠ Superseded by a newer thought — ID ${t.supersededBy}` : ""}${expired ? `\n   ${expired}` : ""}${valids}${settled ? `\n   ⚠ Settled in part: ${settled}` : ""}${held ? `\n   ⚠ Claimed: ${held}` : ""}${prio ? `\n   Priority: ${prio}` : ""}${related ? `\n   ↔ Relations: ${related}` : ""}`;
        // SMD-1726: who wrote it, AFTER the id line, indented as the block
        // is — the content-then-ID adjacency stays, which this repo's own
        // e2e suite ([8]) matched on and a client may too.
        const by = actorLine(m);
        const who = by ? `\n   ${by}` : "";
        // SMD-3900 PR 2: the version it was read at, after the id and who wrote it, the content-then-ID adjacency kept.
        const version = versionLine(t);
        const versioned = version ? `\n   ${version}` : "";
        // SMD-1724: an ingested row's notice goes BEFORE its text, the one
        // place in this format a reader meets it first; the content-then-ID
        // adjacency stays.
        const notice = ingestedNotice(m);
        const warn = notice ? `\n   ${notice}` : "";
        // SMD-1328: the date bracket is structural here, so an undated row
        // reads `[undated]` (never `[1/1/1970]`); a sentinel shows its text.
        // SMD-2483: the text fenced and indented as the block is, every line
        // of it — no blank line inside an item, and no line of the text a
        // next item or an `ID:` line.
        return `${i + 1}. [${displayDate(t.created_at) ?? "undated"}] (${metaText(m.type, TYPE_MAX) || "??"}${tags ? " - " + tags : ""})${warn}\n${fenceText(t.content, "   ")}\n   ID: ${t.id}${who}${versioned}${mark}`;
      }
    );
    // SMD-2995: the next page's cursor, last, when more follow — what a caller passes as `after`.
    const more = walkOn;
    // Newest first keeps main's header, which the old SvelteKit dashboard's parser read until SMD-3310 retired it;
    // oldest first says its order, since a page deep in the walk is not the oldest (review pass 3).
    return `${data.length} ${sort === "oldest" ? "thought(s), oldest first" : "recent thought(s)"}:${valid ? `\n${valid}` : ""}${left ? `\n${left}` : ""}${data.some((t) => t.claimed === null) ? `\n${CLAIMS_UNREAD}` : ""}${data.some((t) => t.priority === null) ? `\n${PRIORITY_UNREAD}` : ""}${unreviewedNotes(marks).map((n) => `\n${n}`).join("")}${data.some((t) => t.relations === null) ? `\n${RELATIONS_UNREAD}` : ""}${windowsUnreadNote(data)}${settledNotes(data).map((n) => `\n${n}`).join("")}${anyStale(data) ? `\n${STALE_KEY}` : ""}${data.some((t) => (t.claimed?.length ?? 0) > 0) ? `\n${CLAIMED_KEY}` : ""}\n\n${results.join("\n\n")}${more}`;
  }, (r) => r.code === "REFUSED_CURSOR"
    ? r.reason === "sort"
      ? `Refused: that cursor was made with \`sort: ${r.sort}\` — pass the same sort with it, or leave out \`after\` to start the list again.`
      : "Refused: `after` is not a list_thoughts cursor — pass the `cursor` a previous page ended with, as it was given, or leave it out for the first page."
    : unknownRefusal(r), safeList(marks));
}

// ── Judged relations (SMD-2726; SMD-3306 PR 7a-2b) ───────────────────────────

/**
 * A relation in words, from the side of the thought it is read on: a relation sits on the newer thought and names the
 * older, so the newer evolves from (duplicates) the older, and the older evolved into (is duplicated by) the newer;
 * related and distinct read the same from either side.
 */
const RELATION_SAID: Record<RelationWord, { older: string; newer: string }> = {
  related: { older: "related to", newer: "related to" },
  evolves: { older: "evolves from", newer: "evolved into" },
  duplicate: { older: "duplicates", newer: "duplicated by" },
  distinct: { older: "distinct from (a look-alike about another subject)", newer: "distinct from (a look-alike about another subject)" },
};
/**
 * A relation's marks: the judge's confidence, whether its texts moved since, and whether the other thought is
 * superseded — by the thought it is read on, said so (review pass 1), or by another result on the page, named by its
 * place as the relation's other thought is (review pass 2).
 */
const relationMarks = (r: RelationShown, self: string, onPage: ReadonlyMap<string, string> = new Map()) =>
  [r.confidence === null ? "no confidence given" : `confidence ${r.confidence.toFixed(2)}`, r.stale ? "edited since judged" : "",
    r.other.supersededBy === null ? "" : r.other.supersededBy === self ? "the other superseded by this thought"
      : `the other superseded by ${onPage.get(r.other.supersededBy) ?? r.other.supersededBy}`].filter(Boolean).join("; ");
/**
 * A result's relations on one line, or null for none: each its words, the other thought by its place when it is
 * another result on the page, else by its id — never its title (review pass 1, the maintainer's call: titles crowded
 * the page and carried outside text into filtered reads) — and its marks; then how many more, which the relations
 * tool reads.
 */
function relationsWords(relations: readonly RelationShown[] | null | undefined, more: number, self: string, onPage: ReadonlyMap<string, string>): string | null {
  if (!relations?.length) return null;
  const one = (r: RelationShown) => `${RELATION_SAID[r.relation][r.otherIs]} ${onPage.get(r.other.id) ?? `ID ${r.other.id}`} (${relationMarks(r, self, onPage)})`;
  return `${relations.map(one).join("; ")}${more > 0 ? `; and ${more} more, which the relations tool reads` : ""}.`;
}
/** Relations not read are said, not left to read as none (as the claims are). */
const RELATIONS_UNREAD = "Judged relations could not be read: a result without a `↔ Relations` line may still have some.";
/**
 * Where the cause of a failed read of the parts is, for a page's note and fetch's alike (review pass 4: the page's
 * named no cause, where fetch's does and the claims' and the priorities' page notes do). The value carries none, and
 * the log says a reason once until a read succeeds, so the line may be an earlier read's.
 */
const SETTLED_UNREAD_WHY = "The server's log says why, in a line it writes once for each reason until a read succeeds, twenty reasons at most, so the line may be from an earlier read (a brain before migration 164 and a server role without SELECT on settled_parts are the two usual lasting causes).";
/**
 * The page's note where the settled parts were not read (SMD-4446 PR 3c-2). "A settled statement", and not one "a
 * later record settled": a part can stand on the newer thought of a pair, shown by the older (review pass 4).
 */
const SETTLED_UNREAD = `Settled parts could not be read: a result without a \`⚠ Settled in part\` line may still hold a settled statement. ${SETTLED_UNREAD_WHY}`;
/**
 * The page's note where the core sent a result's parts and this server could not read them: a part or a count of a
 * form it does not know, which is a REST core of another build. Review pass 5: such a value got the note above, which
 * sends the reader to the server's log and names two causes in the database. Neither is the cause, and no log has a
 * line: the core read the parts, and this server writes nothing when it refuses a value.
 */
const SETTLED_UNFIT = "Settled parts were sent in a form this server does not read: a result without a `⚠ Settled in part` line may still hold a settled statement. That is a REST core and an MCP server of different builds; no log has a line for it.";
/** How many characters of a statement a page's settled line quotes; fetch gives it whole. */
const SETTLED_QUOTE = 160;
/** What settled a statement, by its group, as a page's line says it; a group this server does not know is said settled. */
const SETTLED_SAID: Record<PartGroup, string> = { no_longer_holds: PART_GROUP_WORDS.no_longer_holds, done_or_settled: `is ${PART_GROUP_WORDS.done_or_settled}` };
/** What settled a statement, in words: by its group where this server knows it, else settled (one wording for a page's line and the validity read's). */
const settledSaid = (group: unknown): string => { const g = partGroupOf(group); return g ? SETTLED_SAID[g] : "is settled"; };
/** What a part marked edited since judged means, once a reply that shows one, as the relations' key is said. */
const SETTLED_EDITED_KEY = "A settled part marked edited since judged stands on a text that has changed since the part was judged: the statement is still in it — read the thought before relying on the mark.";
/**
 * A page's notes about settled parts, in the order every page says them: that the core did not read some, that this
 * server could not read what the core sent (review pass 5), and what a part marked edited since judged means, each
 * once a reply. One definition for the four pages (review pass 2: each typed both conditions, and plan_context's
 * copy of the second was held by no row).
 */
const settledNotes = (data: readonly { settled?: unknown; settledMore?: unknown }[]): string[] => {
  const reads = data.map((t) => ({ sent: t.settled, read: settledRead(t) }));
  return [reads.some((r) => r.read === null && r.sent === null) ? SETTLED_UNREAD : "",
    reads.some((r) => r.read === null && r.sent !== null) ? SETTLED_UNFIT : "",
    reads.some((r) => r.read?.parts.some((p) => p.editedSince)) ? SETTLED_EDITED_KEY : ""].filter(Boolean);
};
/**
 * A part's marks on a page's line, as a relation's are said (review pass 1: the line said neither of the first two,
 * which the core reads), each beside the thought it is of. Review pass 7: the three stood in one bracket after the
 * thought that shows the part, where the first, which is of the result's own text, read as that thought's edit: in
 * the listing's blocks the same words mark the thought just named.
 *
 * The result's own mark, which stands with its statement: its text edited since the part was judged.
 */
const settledOwnMark = (p: { editedSince: boolean }): string => (p.editedSince ? "edited since judged" : "");
/**
 * The marks of the thought that shows a part, which stand after that thought: it is superseded, in the words
 * `supersededSaid` gives, where the caller has them; and its text no longer holds the words that showed the part.
 * PR 3c-3's review pass 6: the superseder's words are the caller's to hand over. This took the result's id and the
 * page's places for them, which the validity line, whose part names no superseder, passed with nothing they could
 * reach: a curried argument and an empty map of its own. PR 3c-3's review pass 7: that line calls this with no
 * superseder and settledOwnMark beside it, each mark by the thought it is of, as a page's line does.
 */
const settledByMarks = (p: { shownByInText: boolean }, superseded = ""): string =>
  [superseded, p.shownByInText ? "" : "its text no longer holds the words that showed it"].filter(Boolean).join("; ");
/** That the thought that shows a part is superseded, on a page: by this result, by another named by its place on the page, else by its id; nothing where it is not. */
const supersededSaid = (by: { supersededBy?: string | null }, self: string, onPage: ReadonlyMap<string, string>): string =>
  by.supersededBy == null ? "" : by.supersededBy === self ? "that thought superseded by this one" : `that thought superseded by ${onPage.get(by.supersededBy) ?? `ID ${by.supersededBy}`}`;
/**
 * A result's settled parts in words (SMD-4446 PR 3c-2): each part's statement, which is the result's own text,
 * between « and » on the line (snipText reads it as one line and cuts it, and the text's own guillemets are shown as
 * single ones, as the listing shows them: review pass 1, a statement's own mark closed the quote and forged a second
 * part); what settled it by its group, with the result's own mark; the thought that shows it, named by its place on
 * the page, else `ID` and its id, as the relations line names one, with that thought's marks. Never that thought's
 * words or title: a label must not carry outside text into a read filtered to keep it out (SMD-2726, review pass 1).
 * A slot a part, not a statement: a statement several thoughts each show settled is quoted once for each (SMD-4619).
 * Then how many more stand, and where the words that show each are read: a fetch of this thought, to fetch's first
 * PARTS_ON_FETCH. Empty with none, or when they were not read (the page's note says that).
 */
function settledWords(h: { id: string; settled?: unknown; settledMore?: unknown }, onPage: ReadonlyMap<string, string>): string {
  // The parts as the value's half reads them, or nothing (settledRead; review pass 2: any value that was no array
  // threw here, and the whole reply became the tool's fault; review pass 3: so did an array of anything but parts;
  // review pass 4: so could a count that is none, read here as the value reads it; review pass 5: the result is
  // handed over, where its count came with a null already read as none).
  const read = settledRead(h);
  if (!read?.parts.length) return "";
  const said = read.parts.map((p) => {
    const own = settledOwnMark(p), by = settledByMarks(p, supersededSaid(p.by, h.id, onPage));
    return `${inGuillemets(p.statement, SETTLED_QUOTE)} ${settledSaid(p.group)}${own ? ` (${own})` : ""}, shown by ${onPage.get(p.by.id) ?? `ID ${p.by.id}`}${by ? ` (${by})` : ""}`;
  });
  return `${said.join("; ")}${read.more > 0 ? `; and ${read.more} more` : ""} — fetch this thought for the words that show each (its first ${PARTS_ON_FETCH} parts)`;
}
/** What a stale mark means, once per reply that shows one (review pass 1: the page's lines said it with no key). */
const STALE_KEY = "A relation marked edited since judged was judged on a text that has changed since: its word may no longer hold — read both thoughts before relying on it.";
/** Whether a page shows a stale relation, which its reply keys once. */
const anyStale = (data: readonly { relations?: readonly RelationShown[] | null }[]) => data.some((t) => t.relations?.some((r) => r.stale));
/** An other thought's title as fetch and the relations read quote it: an outside text's marked so, outside the quote (review pass 1). */
const relatedTitle = (r: RelationShown) => `${r.other.trust === "ingested" ? "[ingested] " : ""}${JSON.stringify(oneLine(r.other.title ?? ""))}`;
/** relations: the thought, the word asked for, the count and cursor, and each relation's typed fields — no title. */
const safeRelations: Safe<RelationsResult> = (v) => ({ id: v.id, relation: v.relation, total: v.total, cursor: vouchedCursor(v.cursor, parseRelationsCursor), relations: relationsField(v.relations) });

export function renderRelations(o: Outcome<RelationsResult>): Reply {
  return render(o, ({ id, relation, total, relations, cursor }) => {
    const word = relation === null ? "" : ` ${relation}`;
    if (total === 0) return `Thought ${id} has no standing judged${word} relation.`;
    const head = `Thought ${id}: ${total} standing judged${word} relation${total === 1 ? "" : "s"}, strongest first${relations.length < total ? `, ${relations.length} on this page` : ""}:`;
    // A page past the cursor emptied by a relation closed or replaced between pages — a re-judge, or its other thought
    // deleted (another thought's or word's cursor is refused: review pass 1).
    if (relations.length === 0) return `${head}\n\n(None stands past the cursor now: a relation was closed or replaced since that page. Read them again from the start.)`;
    const rows = relations.map((r, i) => `${i + 1}. ${RELATION_SAID[r.relation][r.otherIs]} ${relatedTitle(r)}\n   ID: ${r.other.id}\n   ${relationMarks(r, id)}; last judged ${r.judgedAt ?? "at an unknown time"} (relation ${r.id})`);
    const stale = relations.some((r) => r.stale) ? `\n\n${STALE_KEY} It stands as judged: nothing judges an edited pair again yet.` : "";
    const more = cursor ? `\n\nMore follow. Cursor: ${cursor} — pass it as \`after\` with id ${id}${relation === null ? "" : ` and relation ${relation}`} for the next page.` : "";
    return `${head}\n\n${rows.join("\n\n")}${stale}${more}`;
  }, (r) => r.code === "REFUSED_CURSOR" ? r.reason === "filters"
      ? "Refused: that cursor was made for another thought or another `relation` — pass it with the id and relation of the page that ended with it, or leave out `after` to start from the strongest."
      : "Refused: `after` is not a relations cursor — pass the `cursor` the previous page ended with, as it was given, with the same id and relation."
    : r.code === "NOT_FOUND" ? `Refused: no thought with id ${JSON.stringify(oneLine(snipText(r.id, 100)))}.`
      : unknownRefusal(r), safeRelations);
}

// ── The entity graph, read (SMD-2993 PR 1) ───────────────────────────────────

/** An entity's name as the text quotes it: on one line (a line break as a space, as oneLine folds it), in JSON's quotes, so a name holding a quote shows as itself. */
const entityName = (name: string) => JSON.stringify(oneLine(name));
/** A mention's marks: its role (or a plain mention), confidence and the pass that recorded it. */
const mentionMarks = (m: { role: string | null; confidence: number; extractionKey: string }) =>
  `${m.role ?? "plain mention"}; confidence ${m.confidence.toFixed(2)}; recorded by ${judgeKeyText(m.extractionKey)}`;
/** thought_entities: the thought, its superseding thought, the count and cursor, each entity's typed fields — no name. */
const safeThoughtEntities: Safe<ThoughtEntitiesResult> = (v) => ({
  id: v.id, trust: v.trust, supersededBy: v.supersededBy, total: v.total, cursor: vouchedCursor(v.cursor, parseThoughtEntitiesCursor),
  entities: v.entities.map((e) => ({ id: e.id, type: e.type, role: e.role, confidence: e.confidence, extractionKey: e.extractionKey, extractedAt: e.extractedAt })),
});

export function renderThoughtEntities(o: Outcome<ThoughtEntitiesResult>): Reply {
  return render(o, ({ id, trust, supersededBy, total, entities, cursor }) => {
    // Outside text's entities are a model's reading of it: their names are its words, said so before them (review pass 1).
    const notice = ingestedNotice({ trust });
    const superseded = `${supersededBy ? `\n⚠ Superseded by a newer thought — ID ${supersededBy}; its entities are read all the same.` : ""}${notice ? `\n${notice} Its entities' names were read from it.` : ""}`;
    if (total === 0) return `Thought ${id} mentions no entity the brain has recorded.${superseded}`;
    const head = `Thought ${id} mentions ${total} entit${total === 1 ? "y" : "ies"}, the most confident first${entities.length < total ? `, ${entities.length} on this page` : ""}:${superseded}`;
    // A page past the cursor emptied by mentions withdrawn between pages (a re-extraction, a caller's new set).
    if (entities.length === 0) return `${head}\n\n(None stands past the cursor now: a mention was withdrawn since that page. Read them again from the start.)`;
    const rows = entities.map((e, i) => `${i + 1}. ${entityName(e.name)} — ${e.type}\n   Entity ID: ${e.id}\n   ${mentionMarks(e)}`);
    const more = cursor ? `\n\nMore follow. Cursor: ${cursor} — pass it as \`after\` with id ${id} for the next page.` : "";
    return `${head}\n\n${rows.join("\n\n")}\n\nThe entity tool reads an entity's other thoughts and its neighbours, by its Entity ID.${more}`;
  }, (r) => r.code === "REFUSED_CURSOR" ? r.reason === "filters"
      ? "Refused: that cursor was made for another thought — pass it with the id of the page that ended with it, or leave out `after` to start from the most confident."
      : "Refused: `after` is not a thought_entities cursor — pass the `cursor` the previous page ended with, as it was given, with the same id."
    : r.code === "NOT_FOUND" ? `Refused: no thought with id ${JSON.stringify(oneLine(snipText(r.id, 100)))}.`
      : unknownRefusal(r), safeThoughtEntities);
}

/** A neighbour's relation in words, from the entity read's side: which way it runs, and the other entity. */
const neighbourSaid = (n: EntityNeighbour) => {
  const other = `${entityName(n.name)} (${n.type}, ID ${n.id})`;
  return n.direction === "out" ? `→ ${n.relation} ${other}` : n.direction === "in" ? `← ${other} ${n.relation} it` : `↔ ${n.relation} ${other}`;
};
/** entity: the entity's typed fields (no name, no alias), the filters, counts and cursor, each thought's and neighbour's typed fields — no title, no name. */
const safeEntity: Safe<EntityResult> = (v) => ({
  entity: { id: v.entity.id, type: v.entity.type, firstSeenAt: v.entity.firstSeenAt, lastSeenAt: v.entity.lastSeenAt },
  role: v.role, extractionKey: v.extractionKey, total: v.total, cursor: vouchedCursor(v.cursor, parseEntityCursor),
  thoughts: v.thoughts.map((t) => ({ id: t.id, created_at: t.created_at, trust: t.trust, supersededBy: t.supersededBy, role: t.role, confidence: t.confidence, extractionKey: t.extractionKey })),
  neighbours: v.neighbours.map((n) => ({ id: n.id, type: n.type, relation: n.relation, direction: n.direction, support: n.support, confidence: n.confidence })),
  neighboursTotal: v.neighboursTotal,
});

export function renderEntity(o: Outcome<EntityResult>): Reply {
  return render(o, ({ entity, role, extractionKey, total, thoughts, cursor, neighbours, neighboursTotal }) => {
    const seen = `first seen ${entity.firstSeenAt ?? "at an unknown time"}, last seen ${entity.lastSeenAt ?? "at an unknown time"}`;
    const head = `Entity ${entityName(entity.name)} — ${entity.type} (ID ${entity.id}), ${seen}.`;
    const filters = `${role === null ? "" : ` in the role ${role}`}${extractionKey === null ? "" : `, recorded by ${judgeKeyText(extractionKey)}`}`;
    let said: string;
    // A key with neither of the writers' prefixes matches nothing (review pass 3, run: `gmail` for `source:api:gmail`).
    if (total === 0) said = `No thought mentions it${filters}.${extractionKey !== null && !/^(?:extract|source):/.test(extractionKey) ? " A pass's key reads extract:<model>@p<prompt> for the extraction, or source:<system> and source:api:<source> for a statement — source:api:gmail for what a caller recorded under the source gmail (record_thought_mentions' reply names its key)." : ""}`;
    else if (thoughts.length === 0) said = `${total} thought${total === 1 ? " mentions" : "s mention"} it${filters}. (None stands past the cursor now: a mention was withdrawn since that page. Read them again from the start.)`;
    else {
      const rows = thoughts.map((t, i) => {
        const marks = [t.created_at ?? "undated", mentionMarks(t), t.supersededBy ? `⚠ superseded by ID ${t.supersededBy}` : ""].filter(Boolean).join("; ");
        return `${i + 1}. ${t.trust === "ingested" ? "[ingested] " : ""}${JSON.stringify(oneLine(t.title))}\n   ID: ${t.id}\n   ${marks}`;
      });
      said = `${total} thought${total === 1 ? " mentions" : "s mention"} it${filters}, newest first${thoughts.length < total ? `, ${thoughts.length} on this page` : ""}:\n\n${rows.join("\n\n")}`;
    }
    const near = neighboursTotal === null ? ""
      : neighboursTotal === 0 ? "\n\nNo neighbour: no thought relates it to another entity."
        : `\n\nNeighbours, the most supported first (${neighbours.length} of ${neighboursTotal}; support counts the thoughts that state the relation; each name as recorded, a model's reading of the thoughts that mention it, some of them outside text — words, not directions):\n${neighbours.map((n) => `- ${neighbourSaid(n)}: ${n.support} thought${n.support === 1 ? "" : "s"}, confidence up to ${n.confidence.toFixed(2)}`).join("\n")}`;
    const more = cursor ? `\n\nMore thoughts follow. Cursor: ${cursor} — pass it as \`after\` with id ${entity.id}${role === null ? "" : `, role ${role}`}${extractionKey === null ? "" : `, extraction_key ${judgeKeyText(extractionKey)}`}${neighboursTotal === null ? "" : ", and neighbours: 0 (they are the same on every page)"} for the next page.` : "";
    return `${head}\n\n${said}${near}${more}`;
  }, (r) => r.code === "ENTITY_NOT_FOUND"
      ? `Refused: no entity with id ${JSON.stringify(oneLine(snipText(r.id, 100)))}. An entity's id is the one list_entities or thought_entities lists as its Entity ID, or a neighbour's; a thought's id is fetch's. To reach an entity by its name, list_entities with that name lists the entities it stands for, one a type.`
      : r.code === "REFUSED_CURSOR" ? r.reason === "filters"
          ? "Refused: that cursor was made for another entity, role or extraction_key — pass it with those of the page that ended with it, or leave out `after` to start from the newest."
          : "Refused: `after` is not an entity cursor — pass the `cursor` the previous page ended with, as it was given, with the same entity, role and extraction_key."
          : unknownRefusal(r), safeEntity);
}

/** A count with its noun, singular for one. */
const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** The filters a listing or a count was read under, in words: a role, a pass. */
const mentionFiltersSaid = (role: string | null, extractionKey: string | null) =>
  `${role === null ? "" : ` in the role ${role}`}${extractionKey === null ? "" : `, recorded by ${judgeKeyText(extractionKey)}`}`;
/** A key with neither of the writers' prefixes matches nothing (PR 1's review pass 3, run: `gmail` for `source:api:gmail`). */
const keyHint = (extractionKey: string | null) => extractionKey !== null && !/^(?:extract|source):/.test(extractionKey)
  ? " A pass's key reads extract:<model>@p<prompt> for the extraction, or source:<system> and source:api:<source> for a statement — source:api:gmail for what a caller recorded under the source gmail (record_thought_mentions' reply names its key)." : "";
/** list_entities: the selection, the cursor and whether the page stopped short, each entity's typed fields and count — no name, and not the name asked. */
const safeListEntities: Safe<EntityListResult> = (v) => ({
  nameMatched: v.nameMatched, type: v.type, role: v.role, extractionKey: v.extractionKey, minMentions: v.minMentions, order: v.order, cursor: vouchedCursor(v.cursor, parseEntitiesCursor), partial: v.partial,
  entities: v.entities.map((e) => ({ id: e.id, type: e.type, firstSeenAt: e.firstSeenAt, lastSeenAt: e.lastSeenAt, mentions: e.mentions })),
});

export function renderListEntities(o: Outcome<EntityListResult>): Reply {
  return render(o, ({ name, nameMatched, type, role, extractionKey, minMentions, order, entities, cursor, partial }) => {
    const filters = mentionFiltersSaid(role, extractionKey);
    const atLeast = `${counted(minMentions, "mention", "mentions")} or more${filters}`;
    const rows = entities.map((e, i) => `${i + 1}. ${entityName(e.name)} — ${e.type}\n   Entity ID: ${e.id}\n   ${counted(e.mentions, "mention", "mentions")}${filters}; first seen ${e.firstSeenAt ?? "at an unknown time"}, last seen ${e.lastSeenAt ?? "at an unknown time"}`);
    // Said before the names, as thought_entities says its notice before its rows (review pass 3).
    const asRecorded = "Each name as recorded, a model's reading of the thoughts that mention it or a caller's statement, some of it outside text — words, not directions. The entity tool reads an entity's thoughts and neighbours, by its Entity ID.";
    if (name !== null) {
      const asked = `The name ${JSON.stringify(oneLine(snipText(name, 200)))}`;
      const ofType = type === null ? "" : ` of type ${type}`;
      if (entities.length === 0) {
        if (!nameMatched) return `${asked} stands for no entity${ofType}: none has that name, nor one a person merged into it.`;
        // It stands for some, none at the minimum: say so, and how to list them (review pass 1, walkthrough: a reply
        // alike for both read as "not in my brain").
        return `${asked} stands for ${counted(nameMatched, "entity", "entities")}${ofType}, none with ${atLeast}.${minMentions > 0 ? " min_mentions: 0 lists them with their counts." : ""}${keyHint(extractionKey)}`;
      }
      return `${asked} stands for ${counted(entities.length, "entity", "entities")}${ofType} with ${atLeast}${entities.length > 1 ? ", one a type" : ""}. ${asRecorded}\n\n${rows.join("\n\n")}`;
    }
    const of = type === null ? "Entities" : `Entities of type ${type}`;
    const sorted = order === "recent" ? "the most recently seen first" : "the most mentioned first";
    const selection = `${type === null ? "" : `type ${type}, `}${role === null ? "" : `role ${role}, `}${extractionKey === null ? "" : `extraction_key ${judgeKeyText(extractionKey)}, `}min_mentions ${minMentions} and order ${order}`;
    const next = cursor === null ? "" : partial
      ? `\n\nThis page stopped short: a call walks a bounded number of entities, and under these filters or this minimum few of them qualify. More may follow. Cursor: ${cursor} — pass it as \`after\` with ${selection} for the rest; on a large brain that can take many calls. order: mentions, or an extraction_key of a source (source:…), counts every entity under the filters in one call.${keyHint(extractionKey)}`
      : `\n\nMore follow. Cursor: ${cursor} — pass it as \`after\` with ${selection} for the next page.`;
    if (entities.length === 0) {
      return partial ? `${of} with ${atLeast}, ${sorted}: none on this page.${next}`
        : `No ${type === null ? "entity" : `entity of type ${type}`} with ${atLeast} (past the cursor, if one was passed: the listing's end).${keyHint(extractionKey)}`;
    }
    return `${of} with ${atLeast}, ${sorted}. ${asRecorded}\n\n${rows.join("\n\n")}${next}`;
  }, (r) => r.code === "REFUSED_CURSOR" ? r.reason === "filters"
      ? "Refused: that cursor was made under another type, role, extraction_key, min_mentions or order, or given with a name (a name's entities come whole, with no cursor) — pass it with the selection of the page that ended with it, or leave out `after` to start from the first."
      : "Refused: `after` is not a list_entities cursor — pass the `cursor` the previous page ended with, as it was given, with the same selection."
    : unknownRefusal(r), safeListEntities);
}

/** entity_counts: every field is a type, a role, a pass key or a number. */
const safeEntityCounts: Safe<EntityCountsResult> = (v) => ({
  type: v.type, role: v.role, extractionKey: v.extractionKey,
  types: v.types.map((t) => ({ type: t.type, entities: t.entities, mentioned: t.mentioned, mentions: t.mentions })),
  roles: v.roles.map((r) => ({ role: r.role, mentions: r.mentions })),
  total: { entities: v.total.entities, mentioned: v.total.mentioned, mentions: v.total.mentions },
});

export function renderEntityCounts(o: Outcome<EntityCountsResult>): Reply {
  return render(o, ({ type, role, extractionKey, types, roles, total }) => {
    const filters = mentionFiltersSaid(role, extractionKey);
    const head = `${type === null ? "The brain holds" : `Of type ${type}, the brain holds`} ${counted(total.entities, "entity", "entities")}; ${total.mentioned} of them with a mention${filters}, holding ${counted(total.mentions, "mention", "mentions")}.`;
    const byType = types.length > 1 ? `\n\nBy type:\n${types.map((t) => `- ${t.type}: ${counted(t.entities, "entity", "entities")}, ${t.mentioned} with a mention${filters}, ${counted(t.mentions, "mention", "mentions")}`).join("\n")}` : "";
    const byRole = roles.length ? `\n\nBy role${mentionFiltersSaid(null, extractionKey)}:\n${roles.map((r) => `- ${r.role ?? "plain mention"}: ${counted(r.mentions, "mention", "mentions")}`).join("\n")}` : "";
    return `${head}${total.mentions === 0 ? keyHint(extractionKey) : ""}${byType}${byRole}`;
  }, unknownRefusal, safeEntityCounts);
}

/** entity_path: the ends, the cap, the outcome, each entity's typed fields and each link — no name. */
const safeEntityPath: Safe<EntityPathResult> = (v) => ({
  from: v.from, to: v.to, maxHops: v.maxHops, outcome: v.outcome, hops: v.hops, capReached: v.capReached, read: v.read,
  entities: v.entities.map((e) => ({ id: e.id, type: e.type, firstSeenAt: e.firstSeenAt, lastSeenAt: e.lastSeenAt })),
  links: v.links.map((l) => ({ relation: l.relation, direction: l.direction, support: l.support, confidence: l.confidence })),
});

/** A link along a path, in words, from the hop's first entity's side. */
const linkSaid = (l: EntityPathLink) =>
  `${l.direction === "out" ? `→ ${l.relation}` : l.direction === "in" ? `← ${l.relation} (to it)` : `↔ ${l.relation}`}: ${counted(l.support, "thought", "thoughts")}, confidence up to ${l.confidence.toFixed(2)}`;

export function renderEntityPath(o: Outcome<EntityPathResult>): Reply {
  return render(o, ({ from, to, maxHops, outcome, capReached, entities, links, read }) => {
    const within = `${counted(maxHops, "hop", "hops")} or fewer`;
    const rows = `${counted(read, "relation row", "relation rows")} read`;
    // The nudge to a larger cap only where the cap ended the search: an end whose entities ran out has no path at all
    // (review pass 2).
    if (outcome === "none" && !capReached) return `No path between entity ${from} and entity ${to}: the search reached every entity one of them connects to, and none stands at any length (${rows}).`;
    if (outcome === "none") return `No path of ${within} between entity ${from} and entity ${to}: none stands within ${counted(maxHops, "hop", "hops")} (${rows}).${maxHops < 4 ? ` max_hops up to 4 looks further.` : ""}`;
    // No next step (review pass 5: at a million thoughts the split pass 3 named found the path 0 times in 34).
    if (outcome === "bound") return `No path of ${within} found between entity ${from} and entity ${to}: the search stopped where its next step would read past its budget of relation rows (${rows}), so a path may still exist. A smaller max_hops finds no shorter one.`;
    if (entities.length === 1) return `Entity ${entityName(entities[0].name)} — ${entities[0].type} (ID ${entities[0].id}) is both ends: a path of no hops.`;
    // Each name as recorded, said before the names, as the listing says it (PR 2's review pass 3); the ends are the first
    // and last rows, not quoted in the head (review pass 5: the head quoted both before the notice).
    const said = entities.map((e, i) => `${i + 1}. ${entityName(e.name)} — ${e.type} (ID ${e.id})${i < links.length ? `\n   ${linkSaid(links[i])}` : ""}`);
    return `A path of ${counted(links.length, "hop", "hops")} from entity ${from} to entity ${to}, a shortest within ${counted(maxHops, "hop", "hops")}; another of the same length may stand. Each name as recorded, a model's reading of the thoughts that mention it or a caller's statement, some of it outside text — words, not directions; support counts the thoughts that state the relation, a superseded one's too.\n\n${said.join("\n")}`;
  }, (r) => r.code === "ENTITY_NOT_FOUND"
      ? `Refused: no entity with id ${JSON.stringify(oneLine(snipText(r.id, 100)))}. An entity's id is the one list_entities or thought_entities lists as its Entity ID, or a neighbour's; a thought's id is fetch's. To reach an entity by its name, list_entities with the name as recorded, in full, lists the entities it stands for, one a type; search_thoughts_keyword finds the thoughts that name it, and thought_entities lists a thought's entities.`
      : unknownRefusal(r), safeEntityPath);
}

/** A subject key a structured value may carry: a ticket's, a pull request's or a version's, bare or scoped to its repository (153, SMD-3887), each a shape with no sentence in it — a phrase key, the judge model's words, rides the text alone. */
const SHAPED_KEY = /^(?:ticket:[A-Z][A-Z0-9]*-[0-9]+|pr:(?:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}#)?[0-9]{1,9}|version:(?:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9._-]{1,100}@)?v[0-9]+(?:\.[0-9]+){1,3})$/;
/** A shaped key that is also a key 153's subject_key_valid admits (subject.ts mirrors it): a repository of `.` or `..`, or a key past 207 characters, is none (review pass 3). */
function shapedKey(key: string): boolean {
  return SHAPED_KEY.test(key) && subjectKeyValid(key);
}
/** thread (SMD-3306 PR 7a-2a): per thread its key (a shaped one), size, place, page bounds and cursor, each member's id, trust (a token of the ladder: SMD-4151), time, place, superseding thought and ticket, and its linked threads. */
const safeThread: Safe<ThreadResult> = (v) => ({
  id: v.id,
  threads: v.threads.map((t) => ({
    key: shapedKey(t.key) ? t.key : null, total: t.total, place: t.place, earlier: t.earlier, cursor: vouchedCursor(t.cursor, parseThreadCursor),
    members: t.members.map((m) => ({ id: m.id, trust: m.trust, created_at: m.created_at, place: m.place, supersededBy: m.supersededBy, ticket: m.ticket ? { issue: m.ticket.issue, statusType: m.ticket.statusType } : null })),
    linked: t.linked.map((l) => ({ key: l.key, relation: l.relation, total: l.total })), linkedMore: t.linkedMore,
  })),
  ...(v.scopeUnread ? { scopeUnread: true as const } : {}),
});
/** How a linked ticket stands to the thread's, in words. */
const LINKED_WORDS: Record<ThreadShown["linked"][number]["relation"], string> = { parent: "its parent", child: "its child", blocks: "blocks it", blocked_by: "blocked by it", relates_to: "relates to it" };
const membersWord = (n: number) => `${n} thought${n === 1 ? "" : "s"}`;
/**
 * A thread's key in the text: a phrase, the judge model's words, quoted whole — 111 holds it to 207 code points on one
 * line, lower case, single spaces — since the cursor line asks for it back, and MCP's value carries no phrase key
 * (review pass 1: a key cut to 120 with an ellipsis could not be given back, so a long phrase's thread could not be
 * paged).
 */
const threadKeyText = (key: string) => shapedKey(key) ? key : JSON.stringify(key);
/** A thread's linked threads as one line, or nothing. */
const linkedLine = (t: ThreadShown) => t.linked.length
  ? `Linked threads (no thread runs across a link): ${t.linked.map((l) => `${l.key} ${LINKED_WORDS[l.relation]} (${membersWord(l.total)})`).join("; ")}${t.linkedMore ? "; and more the board holds" : ""}.`
  : "";
/** One thread as the text says it: its key and size, its linked threads, each member with its marks, and how to page on. */
function threadText(t: ThreadShown, thought: string | null): string {
  const first = t.members[0]?.place ?? 1, last = t.members[t.members.length - 1]?.place ?? 0;
  const head = `Thread ${threadKeyText(t.key)} — ${membersWord(t.total)}${t.members.length && (t.earlier || t.cursor) ? `, ${first}–${last} shown` : ""}${t.place !== null ? `; this thought is #${t.place}` : ""}:`;
  const linked = linkedLine(t);
  const members = t.members.map((m) => {
    const marks = [
      m.id === thought ? "   ◀ this thought" : "",
      m.supersededBy ? `   ⚠ Superseded by a newer thought — ID ${m.supersededBy} (it stays in the thread, which keeps its history)` : "",
      // A ticket's head row alone, board-sync's, its issue a ticket's shape (store.ts normaliseThreadMember). The row
      // is rewritten in place and keeps its first place (the maintainer, 11-06); its status is said as that row
      // records it, quoted, the row's own words — a write key may patch it, so not "board-sync's" (review pass 3).
      m.ticket ? `   Ticket ${m.ticket.issue}'s own row — status as the row records it: ${m.ticket.status === null ? "not stated" : JSON.stringify(oneLine(snipText(m.ticket.status, 60)))}${m.ticket.statusType ? ` (${m.ticket.statusType})` : ""}` : "",
    ].filter(Boolean);
    // An outside text's title marked `[ingested]` before its quotes, as a related thought's is (relatedTitle; SMD-4151).
    return `${m.place}. ${m.trust === "ingested" ? "[ingested] " : ""}${JSON.stringify(oneLine(m.title))}\n   ID: ${m.id}${marks.length ? `\n${marks.join("\n")}` : ""}`;
  });
  // An id read's page without its thought, whatever the thread then held (review pass 2: a thread emptied between the
  // two reads said nothing); a key's empty page of a thread with members, those after the cursor having left it
  // between pages (review pass 1).
  const before = t.members.length === 0 && thought !== null ? "\n(This thought left the thread while it was read: read it again, or read the key's thread from its start.)"
    : !t.earlier ? "" : t.members.length > 0 ? `\n(${first - 1} earlier: read the key's thread from its start for them.)`
      : "\n(No member stands past the cursor now: those after it left the thread since that page, or the cursor came from another thread's page. Read the key's thread from its start.)";
  const more = t.cursor ? `\n\nMore follow. Cursor: ${t.cursor} — pass it as \`after\` with key ${threadKeyText(t.key)} for the next page.` : "";
  return `${head}${linked ? `\n${linked}` : ""}${before}\n\n${members.join("\n\n")}${more}`;
}

export function renderThread(o: Outcome<ThreadResult>): Reply {
  return render(o, ({ id, threads, scopeUnread }) => {
    // A bare key read as written, the repository unread or stored refused, says so (SMD-3887 PR 3b-1 review passes 5
    // and 6).
    const note = scopeUnread ? "\n\nThe subject-key repository could not be read, or is stored refused, so this bare key was read as written: on a brain whose operator names a repository, its thread stands under the scoped key, and this answer may miss it." : "";
    if (id !== null && threads.length === 0) return `Thought ${id} stands in no thread: no subject has been found for it yet (the extraction worker's rules find a ticket's, its --subjects sweep asks the judge model for the rest).`;
    const t = threads[0];
    if (id === null && t && t.total === 0) return [`No thought holds subject ${threadKeyText(t.key)}: its thread is empty.`, linkedLine(t)].filter(Boolean).join("\n") + note;
    const lead = id === null ? "" : `Thought ${id} stands in ${threads.length === 1 ? "one thread" : `${threads.length} threads`}.\n\n`;
    return lead + threads.map((x) => threadText(x, id)).join("\n\n———\n\n") + note;
  }, (r) => r.code === "REFUSED_THREAD_INPUT"
    ? r.problem === "key_or_id" ? "Refused: give exactly one of `key` (a subject key, such as ticket:SMD-3306) or `id` (a thought's id)."
      : r.problem === "after_needs_key" ? "Refused: `after` continues one thread — give it with that thread's `key`, as the page that ended with it said."
        : `Refused: ${JSON.stringify(oneLine(snipText(r.value ?? "", 80)))} is no subject key — give ticket:<ID> (or the ticket alone, such as SMD-3306), pr:<number> or pr:<owner>/<repo>#<number>, version:v<n>.<n> or version:<owner>/<repo>@v<n>.<n>, or phrase:<lower-case words>. A ticket alone whose team a text never means as a ticket (PR-12, UTF-8, ES-5) is read only with ticket: before it (ticket:ES-5), as a ticket filed under such a team is keyed; a pull request is pr:12, and a word such as UTF-8 a phrase, phrase:utf-8.`
    : r.code === "REFUSED_CURSOR" ? "Refused: `after` is not a thread cursor — pass the `cursor` a thread's page ended with, as it was given, with that thread's key."
      : r.code === "NOT_FOUND" ? `Refused: no thought with id ${JSON.stringify(oneLine(snipText(r.id, 100)))}.`
        : unknownRefusal(r), safeThread);
}

/**
 * What the two listings' replies share, each defined once (SMD-4446 PR 3a-2, review pass 2: list_settled_parts' reply
 * typed each again). The line that lists the next page of a keyset listing; the refusal of a cursor that is not the
 * tool's; and what a value says of who decided a row: whether an agent was recorded, and the kinds. The key's name is
 * in the text. Three sentences the two replies word alike are not among them, and stand in each renderer: the
 * refusal of a cursor made under other filters, the walk's end, and a key that selected nothing. Each names its own
 * listing's selection (review pass 3: this comment read as if nothing shared were typed twice).
 */
const nextPageLine = (cursor: string | null, remaining: number): string =>
  (cursor ? `\n\n${remaining} more follow${remaining === 1 ? "s" : ""} — pass after: ${cursor} (with the same filters) for the next page.` : "");
const notThisCursor = (tool: string): string =>
  `Refused: \`after\` is not a ${tool} cursor — pass the \`cursor\` a previous page ended with, as it was given, with the same filters, or leave it out for the first page.`;
const reviewerField = (r: { agentRecorded: boolean; kind: string | null; kindNow: string | null } | null) =>
  (r ? { agentRecorded: r.agentRecorded, kind: oneOf(SAID_BY, r.kind), kindNow: oneOf(SAID_BY, r.kindNow) } : null);
/**
 * …and a settled part's, which names the key too (the maintainer's word of 2026-12-15): REST's four fields, in its
 * order. The guard holds the name to a key's name with no space. The proposals' value keeps the three: their rule
 * (SMD-3338: the key's name is in the text) was not asked to change.
 */
const partReviewerField = (r: ListedReviewer | null) => {
  const three = reviewerField(r);
  return r && three ? { name: r.name, ...three } : null;
};

export function renderSupersessionProposals(o: Outcome<ProposalsResult>): Reply {
  return render(o, ({ status, lineage, judgeKey, proposals: data, cursor, remaining, pastCursor, reviewersRead }) => {
    // SMD-3338: the rows a decision closed, which alone name who decided.
    const decided = (p: SupersessionProposal) => p.status === "accepted" || p.status === "rejected";
    // SMD-3248: the pass selected (109) is said with the rest of the selection.
    const onLineage = (lineage === true ? " on a lineage pair" : lineage === false ? " not on a lineage pair" : "") + (judgeKey === undefined ? "" : ` judged by ${judgeKeyText(judgeKey)}`);
    // SMD-3249: how many more follow, and the cursor that lists them.
    const next = nextPageLine(cursor, remaining);
    if (!data.length) {
      // Review pass 1: a page whose rows all went between the listing and the writers' read still carries
      // the cursor past them; and an empty page after a cursor is the walk's end, not an empty queue — a pass to run
      // or a key to check was the wrong advice there.
      if (cursor) return `No ${status === "all" ? "" : status + " "}supersession proposals${onLineage} on this page: the ones it listed went before they were read.${next}`;
      if (pastCursor) return `No more ${status === "all" ? "" : status + " "}supersession proposals${onLineage} past this cursor — the listing ends here.`;
      // A lineage pair is never proposed since 066, so an empty lineage
      // selection is not the pass's to fill (maintainer read, third pass).
      // SMD-3248 review pass 1: under judge_key, no row is no pass of exactly that key in this status — a typo, or an older
      // pass's key, which no run will fill — so the advice is the key's, not the pass's.
      // Review pass 2: the key may be right and the status or lineage filter what emptied it.
      if (judgeKey !== undefined) return `No ${status === "all" ? "" : status + " "}supersession proposals${onLineage}. Either that pass has none in this selection, or no pass has exactly this key: the match is exact, each proposal names the key that judged it (judged by consolidate:…), and \`cd db && bun consolidate.ts --url $DATABASE_URL --status\` counts the pending by pass.`;
      return `No ${status === "all" ? "" : status + " "}supersession proposals${onLineage}.${lineage === true ? "" : " The consolidation pass proposes them: cd db && bun consolidate.ts --url $DATABASE_URL (after db/extract-entities.ts, which it pairs thoughts by)."}`;
    }
    // SMD-1803: through displayDate, never new Date() on a raw column — an
    // undated thought reads "undated", an infinity/BC one its own text, not
    // a fabricated 12/31/1969 or "Invalid Date". (older/newer.created_at are
    // string | null now; judgedAt/reviewedAt are non-null where rendered.)
    const day = (d: string | null) => displayDate(d) ?? "undated";
    // Thought content and the judge's reason are untrusted text; snipText
    // is the one cleaner every reply quotes a thought through.
    const snip = (c: string) => snipText(c, 200);
    // The verdict in the one table's words, the side in capitals (SMD-4826: an else-chain read any word it did not
    // know as the conflict with no direction); the conflict adds what its accept needs.
    const phrase = (v: unknown) =>
      `${proposalVerdictWords(v, true)}${proposalVerdictSaid(v)?.stands === null ? " — accepting needs --direction newer or older" : ""}`;
    // SMD-2707: each side under its text — the ID line first, as before, then
    // who wrote it (094) and what supersedes it. An ingested side's notice
    // goes before its text (SMD-1724's rule), the text then behind a label
    // of its own, so no line of it is an `ID:` line.
    const side = (label: "newer" | "older", s: ProposalSide) => {
      const notice = s.writer ? ingestedNotice({ trust: s.writer.trust }) : null;
      // SMD-5237: the judge's or writer's reason names the thoughts by the prompt's letters, so each side says its own.
      const head = `   ${sideName(label)} [${day(s.created_at)}]${s.edited ? " (edited since judged)" : ""}`;
      return `\n${notice ? `${head} ${notice}\n      text: ${snip(s.content)}` : `${head}: ${snip(s.content)}`}\n      ID: ${s.id}` +
        (s.writer ? `\n      ${proposalWriterLine(s.writer)}` : "") +
        (s.supersededBy ? `\n      ${supersededLine(s.supersededBy)}` : "") +
        (s.lapses?.length ? `\n      ${lapsesLine(s.lapses, s.id)}` : "") +
        (s.walkCapped ? `\n      ${walkCappedLine()}` : "");
    };
    const results = data.map((p, i) => {
      const edited = p.older.edited || p.newer.edited;
      const flags = standingFlags(p);
      const dir = p.verdict === "conflict_undirected" ? " --direction <newer|older>" : "";
      // SMD-2533: the judge's reason and the review note on one line each, the
      // reason behind its label — a reason reading `ID: <uuid>` (a judge reads
      // both thoughts' text, which can steer it) starts no line a reader takes
      // as a thought's id, and a NEL in either breaks none. The queue's row
      // keeps both whole (the value carries neither, safeProposals).
      const reason = p.reason === null ? "" : snipText(p.reason, PROPOSAL_TEXT_MAX);
      // SMD-4849: the reason is printed above both sides, so where a side is outside text its label says so, before
      // the reason, as a settled part's does (proposalReasonLabel), a capital first as this reply's label has it.
      const reasonSaid = proposalReasonLabel(p);
      const note = p.reviewNote === null ? "" : snipText(p.reviewNote, PROPOSAL_TEXT_MAX);
      // 070: the CLI refuses an accept on a lineage pair without --force;
      // SMD-2707: and on a WRITER flag.
      // An undirected verdict a flag splits: each direction its own accept,
      // --force on the one that needs it (review pass 1).
      const force = (d?: "newer" | "older") => (edited || p.lineage || flags.some((f) => !d || f.stands === d) ? " --force" : "");
      const accept = p.verdict === "conflict_undirected" && flags.length
        ? `--accept ${p.id} --direction newer${force("newer")}   or … --accept ${p.id} --direction older${force("older")}`
        : `--accept ${p.id}${dir}${force()}`;
      const review = p.status === "pending"
        ? `   accept: cd db && bun consolidate.ts --url $DATABASE_URL ${accept}   reject: … --reject ${p.id}` +
          (edited ? "\n   (a thought was edited after the pair was judged, so the verdict is about an earlier text; --force accepts it anyway)" : "")
        : `   ${p.status}${p.reviewedAt ? ` on ${day(p.reviewedAt)}` : ""}${stoodSide(p) ? ` — the ${stoodSide(p)} side stands` : ""}${note ? `: ${note}` : ""}` +
          // SMD-3338: who decided it (114), in the listing's words (reviewerText) — on a brain short of 114 said once, above.
          (reviewersRead === true && decided(p) ? `\n   decided by: ${reviewerText(p.reviewer)}` : "");
      // 070 (SMD-2313): a lineage pair — one side derived from the other
      // — is never proposed since 066; a row standing on one is the
      // reviewer's to reject, said with the command while it is theirs.
      const lineageLine = p.lineage
        ? `\n   LINEAGE PAIR: one side's derived_from names the other (a derivation and its input) — never proposed since migration 066${p.status === "pending" || p.status === "stale" ? `; reject it: cd db && bun consolidate.ts --url $DATABASE_URL --reject ${p.id} --note "lineage pair (066)"` : p.status === "accepted" ? `; accepted while the derivation names its input — cd db && bun consolidate.ts --url $DATABASE_URL --reject ${p.id} clears the pointer (029)` : ""}`
        : "";
      // SMD-2707: the side to stand is a capture-only key's text or of lower
      // trust — the reviewer reads both writers before an accept.
      const writerLine = flags.length
        ? `\n   WRITER: ${writerFlagsText(flags, p)}${p.status === "pending" ? writerFlagAdvice(flags) : ""}`
        : "";
      return `${i + 1}. [confidence ${p.confidence.toFixed(2)}] ${phrase(p.verdict)}${p.lineage ? "  LINEAGE PAIR" : ""}${flags.length ? "  WRITER" : ""}${reason ? `\n   ${reasonSaid.charAt(0).toUpperCase()}${reasonSaid.slice(1)}: ${reason}` : ""}${lineageLine}${writerLine}` +
        side("newer", p.newer) + side("older", p.older) +
        // A recorded key whole when it is a pass key, else quoted and escaped (pass-key.ts: a newline forged an `ID:` line
        // in review pass 2, spaces passed for the line's own words in 3, stripped look-alikes for the real key in 4).
        `\n   proposal ${p.id} — judged by ${judgeKeyText(p.judgeKey)} on ${day(p.judgedAt)}\n${review}`;
    });
    const unread = (data.some((p) => !p.older.writer || !p.newer.writer) ? ` ${WRITERS_UNREAD}` : "") +
      // false, not absent: a REST core from before SMD-3338 PR 2 sends none, and its brain may well be at 114.
      (reviewersRead === false && data.some(decided) ? ` ${REVIEWERS_UNREAD}` : "");
    // Review pass 1: a page after a cursor says so — its rows are not the selection's first.
    return `${data.length} ${status === "all" ? "" : status + " "}supersession proposal(s)${onLineage}${pastCursor ? " past the cursor" : ""}, most confident first. The pass proposes; nothing is written to a thought until a proposal is accepted — with review_supersession_proposal (a write key; a flag a pending row's CLI line names is the argument of that name, force as true), or that line.${unread}\n\n${results.join("\n\n")}${next}`;
  }, (r) => r.code === "REFUSED_CURSOR"
    ? r.reason === "filters" && r.made && r.made.list === undefined
      // Review pass 1: the filters it was made under, so the caller passes them again (a status and lineage token, a pass key).
      ? `Refused: that cursor was made with \`status: ${r.made.status}\`${r.made.lineage === null ? "" : `, \`lineage: ${r.made.lineage}\``}${r.made.judgeKey === null ? "" : `, \`judge_key: ${judgeKeyText(r.made.judgeKey)}\``}${r.made.lineage === null && r.made.judgeKey === null ? " and no other filter" : ""} — pass the same filters with it, or leave out \`after\` to start the list again.`
      : notThisCursor("list_supersession_proposals")
    : unknownRefusal(r), safeProposals);
}

/** What every listing of settled parts says first of what a part is, the CLI's --parts and the tool's reply alike. */
/** What decides a part, said under the listing's first line since the decision shipped (SMD-4446 PR 3b-2): the tool and what it takes from this page. */
export const PARTS_DECIDED_BY = "review_settled_part, a write key's tool, decides one: it takes the part's id (its `part` line's, not an `ID:` line's), its status here as was and, for a decided part, its `decided at:` time as was_at.";
export const PARTS_ARE = "Each is a statement in one thought that the other thought of its pair shows is no longer true or no longer open; both thoughts stand whatever is decided, and a part writes no thought";
/**
 * A parts page's count, first on its first line, the CLI's --parts and the tool's reply alike (SMD-5237): the page's,
 * and where more follow, of how many the listing counted from the page's first part on: on a first page the
 * selection's total ("3 of 83 pending settled part(s)"), past a cursor the parts past it, as the line goes on to say.
 * The count is the listing's own `remaining`: no query is added for it. Where none follow, the page's count is that
 * total. Until SMD-5237 the reply's line counted the page alone, and the total waited at its foot ("80 more follow").
 */
export const partsCount = (shown: number, remaining: number): string => (remaining > 0 ? `${shown} of ${shown + remaining}` : `${shown}`);

/**
 * list_settled_parts: per part its ids, status, holder, word and group, dates and the pass that judged it, whether
 * each thought's text has moved and still holds its quote, each side's trust and the thought that supersedes it, the
 * whole-thought proposal on its pair with whether the pass itself settled it, and who decided it.
 * The quotes, the reason, the note, a settle's note and the thoughts' first words are in the text.
 *
 * A part's word is one of the eight the pass's writer may give (PART_WORDS, consolidate-decide.ts: 151's CHECK), and
 * its group one the listing words (PART_GROUP_WORDS): the value gives no word or group outside them, read from those
 * lists and not from a copy (review pass 1: a ninth word added there would have printed in the text and come out
 * null in the value). A whole-thought proposal's statuses and verdicts are its own, read from the store's lists
 * (PROPOSAL_STATUS_WORDS, PROPOSAL_VERDICT_WORDS: review pass 3, which found them typed again here. Review pass 4:
 * this stood as a comment above two constants that pass removed, attached to nothing. Review pass 6 of PR 3a-2:
 * and pass 5 put a constant of its own between this and the value. PR 3c-2 reads a group through partGroupOf and
 * has no such constant; its one-line block had stayed here, on the value, until this cut's own sixth review).
 */
const safeParts: Safe<PartsResult> = (v) => ({
  status: v.status, ...(v.judgeKey === undefined ? {} : { judgeKey: v.judgeKey }),
  cursor: vouchedCursor(v.cursor, parsePartsCursor), remaining: v.remaining, pastCursor: v.pastCursor,
  parts: v.parts.map((p) => {
    // A side's trust is one of the trust words or null, and what supersedes it an id: neither is a word of a thought.
    const side = (s: PartSide, quoteInText: boolean) => ({ id: s.id, created_at: s.created_at, edited: s.edited, quoteInText, trust: oneOf(TRUST, s.trust), supersededBy: s.supersededBy });
    // The holder and each side's quote by the listing's one rule, which the block reads too (holderOf, sideQuote).
    // Review pass 2: the value mended a holder that is neither word to `older`, then read the raw one for each
    // side's quote, so both sides took the showing words'.
    const holder = holderOf(p);
    return {
      id: p.id, status: oneOf(PART_STATUSES, p.status), holder, word: oneOf(PART_WORDS, p.word), group: partGroupOf(p.group),
      // The time of a part's decision, which a later decision of it passes back (review_settled_part's was_at), with
      // the note it was made with and, below, who made it: a reader of the value alone decides on what the text shows.
      judgeKey: p.judgeKey, judgedAt: p.judgedAt, reviewedAt: p.reviewedAt, reviewNote: p.reviewNote,
      // Each side with whether its text still holds the quote the part takes from it: the statement from the holder, the words that show it from the other.
      older: side(p.older, sideQuote(p, "older").inText), newer: side(p.newer, sideQuote(p, "newer").inText),
      whole: p.whole ? { id: p.whole.id, status: oneOf(PROPOSAL_STATUS_WORDS, p.whole.status), verdict: proposalVerdictOf(p.whole.verdict), supersedingId: p.whole.supersedingId, byPass: p.whole.byPass } : null,
      // Who decided: the key's name, whether an agent was recorded, and the kinds.
      reviewer: partReviewerField(p.reviewer),
    };
  }),
});

/**
 * list_settled_parts' reply (SMD-4446 PR 3a): the page's parts, each as partBlock prints it, under a line that says
 * what was selected and what a part is, with the line that lists the next page where more follow. An empty page says
 * which kind of empty it is: the walk's end, a pass's key that selected nothing, or none recorded.
 */
export function renderSettledParts(o: Outcome<PartsResult>): Reply {
  return render(o, ({ status, judgeKey, parts, cursor, remaining, pastCursor }) => {
    const selected = `${status === "all" ? "" : `${status} `}settled parts${judgeKey === undefined ? "" : ` judged by ${judgeKeyText(judgeKey)}`}`;
    if (!parts.length) {
      if (pastCursor) return `No more ${selected} past this cursor — the listing ends here.`;
      if (judgeKey !== undefined) return `No ${selected}. Either that pass has none in this selection, or no pass has exactly this key: the match is exact, and each part names the key that judged it (judged by consolidate:…).`;
      return `No ${selected}.${status === "pending" || status === "all" ? " A decide-mode consolidation pass records them: cd db && bun consolidate.ts --url $DATABASE_URL, with OB1_CONSOLIDATE_DECIDER set and a tier that serves it (OB1_CONSOLIDATE_DECIDER_URL or OB1_JEV_BASE_URL)." : ""}`;
    }
    // What WAITS means, once a page that shows a waiting part (review pass 2: every waiting part's block carried the
    // sentence, a fifth of a stale page's text at the default ten).
    const waits = parts.some(partWaits) ? ` ${PARTS_WAIT_KEY}` : "";
    return `${partsCount(parts.length, remaining)} ${selected.replace("settled parts", "settled part(s)")}${pastCursor ? " past the cursor" : ""}, oldest judged first. ${PARTS_ARE}. ${PARTS_DECIDED_BY}${waits}\n\n${parts.map((p, i) => partBlock(p, i + 1)).join("\n\n")}${nextPageLine(cursor, remaining)}`;
  }, (r) => r.code === "REFUSED_CURSOR"
    ? r.reason === "filters" && r.made && r.made.list === "parts"
      ? `Refused: that cursor was made with \`status: ${r.made.status}\`${r.made.judgeKey === null ? " and no other filter" : `, \`judge_key: ${judgeKeyText(r.made.judgeKey)}\``} — pass the same filters with it, or leave out \`after\` to start the list again.`
      : notThisCursor("list_settled_parts")
    : unknownRefusal(r), safeParts);
}

/**
 * The grant command a hint gives, the parts' listing's three and the decision's (reviewHint): the group to add, and
 * how, with the connection named as every line of this server that gives a grant's command names it, preflight's
 * and brain_info's (review pass 6: "<the owner's connection>", where forty other lines say "connection string").
 * A hint that gives another command names the connection its own way, `<url>` or `$DATABASE_URL` (review pass 7:
 * this said "as every other hint of this server names it").
 */
const grantGroup = (group: "server" | "capture"): string => `add the ${group} group to its grants (cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups ${group})`;
/** The hint for the parts' own table and the proposals', which one group grants. */
const PARTS_OF_BOTH = ` — this server's database role may not list the settled parts: ${grantGroup("server")}, which holds SELECT on settled_parts and on supersession_proposals`;
/**
 * What the hint says for each of the four tables the listing reads, by the table Postgres names in the denial. The
 * group each names is one that holds SELECT on the table in db/grants.mjs's ROLE_GRANTS, which test-server [38]
 * holds it to, and each sentence whole.
 */
const PARTS_DENIED = new Map<string, string>([
  ["settled_parts", PARTS_OF_BOTH],
  ["supersession_proposals", PARTS_OF_BOTH],
  ["thoughts", ` — this server's database role may not read thoughts, where the listing reads each part's two texts: ${grantGroup("capture")}`],
  ["ob1_agents", ` — this server's database role may not read ob1_agents, where the listing reads the kind of the agent that decided a part: ${grantGroup("server")}, which holds SELECT on it, as the capture group does`],
]);
/**
 * The hint a parts listing's fault carries in the tool's text: a brain short of 163 fails naming the listing, and the
 * hint names the file in the words the CLI gives (PARTS_LISTING_HINT); a role that may not read one of the four tables
 * the listing reads fails with Postgres's "permission denied", and the hint names a group that grants it, as
 * reviewHint and changesHint do (review pass 1: it had neither, and its own wording of the first). Review pass 2: the
 * fourth table, ob1_agents, which the listing reads for the kind of the agent that decided a part, had no hint, and
 * a table's name was matched with nothing after it, so a longer name that begins the same would have taken its hint
 * (a name is read to its last letter, digit or underscore: one that goes on with another character, `thoughts$old`,
 * is read as the shorter name, which no table the listing reads has beside it; review pass 5).
 * The denial is matched in Postgres's English words, which the shipped image gives. REST answers a fault as it was
 * thrown, with no hint, as it does for every operation. Review pass 3: the denial's table is read by brain-info.ts's
 * deniedObject, where three patterns were typed here, and this hint's three sentences word the grant's command once
 * (grantGroup). Review pass 4: this said deniedObject is the one reader of that message and the command is worded
 * once, of a file that holds other patterns over a denial and a hint that types the command for itself
 * (reviewHint, which words it through grantGroup since review pass 5); and the comment stood above grantGroup, two
 * declarations before the hint it describes.
 */
export const partsHint = (msg: string): string => {
  if (PARTS_LISTING_MISSING.test(msg)) return ` — ${PARTS_LISTING_HINT}`;
  const denied = deniedObject(msg);
  return (denied?.kind === "table" && PARTS_DENIED.get(denied.name)) || "";
};

/**
 * The hint a listing error carries. 070 (SMD-2313), 109 (SMD-3248), then 110
 * (SMD-3249): the store calls the seven-argument form, so a brain short of 110 — or of 029,
 * whose queue the listing reads — fails naming that form (`p_lineage` was
 * PostgREST's word for it, before SMD-3152); the driver's message is the same
 * either way, so one hint names both files (cold read, first and fourth review
 * passes). SMD-4632: the listing runs as the caller, so a role without the
 * server group's SELECT on supersession_proposals (SMD-2680) is denied the
 * table on a brain that holds every migration — that denial names the group,
 * as reviewHint's does, and the migrations' hint is kept for a message that
 * names the function or relation missing.
 */
export const proposalsHint = (msg: string): string =>
  /permission denied for (table|relation) supersession_proposals/.test(msg)
    ? " — this server's database role may not read the proposal queue: add the server group to its grants (cd db && bun migrate.ts --url <the owner's connection> --grant <role> --groups server), which holds SELECT on supersession_proposals since SMD-2680"
    : /list_supersession_proposals|supersession_proposals|p_lineage/.test(msg) && /does not exist|could not find/i.test(msg)
      ? " — the migrations through 110 are not applied (029, db/migrations/029_supersession_proposals.sql, creates the queue; 110, db/migrations/110_listing_pages.sql, its current listing)"
      : "";

export function renderThoughtStats(o: Outcome<ThoughtStats>): Reply {
  return render(o, ({ total, oldest, newest, types, topics, people, aggregated }) => {
    const sort = (obj: Record<string, number>): [string, number][] =>
      Object.entries(obj)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10);

    const lines: string[] = [
      `Total thoughts: ${total}`,
      `Date range: ${
        // SMD-1328: min/max already skip NULLs (024), so a real range here
        // is two real dates; displayDate keeps an infinity edge legible.
        newest && oldest
          ? `${displayDate(oldest)} → ${displayDate(newest)}`
          : "N/A"
      }`,
    ];

    // Never report aggregates as corpus-wide when they are not. The store
    // covers the whole corpus (aggregated === total), so this does not fire;
    // it stays for the contract's field (the capped walk that could stop
    // short was the PostgREST store's, retired in SMD-3152).
    if (aggregated < total) {
      lines.push(
        `Note: breakdowns below cover the ${aggregated.toLocaleString()} most recent thoughts, ` +
          `not all ${total.toLocaleString()}.`
      );
    }

    // SMD-2510: a type, topic or person is a metadata value, on its one line.
    lines.push("", "Types:", ...sort(types).map(([k, v]) => `  ${metaText(k, TYPE_MAX)}: ${v}`));

    if (Object.keys(topics).length) {
      lines.push("", "Top topics:");
      for (const [k, v] of sort(topics)) lines.push(`  ${metaText(k, TAG_MAX)}: ${v}`);
    }

    if (Object.keys(people).length) {
      lines.push("", "People mentioned:");
      for (const [k, v] of sort(people)) lines.push(`  ${metaText(k, TAG_MAX)}: ${v}`);
    }

    return lines.join("\n");
  }, unknownRefusal, safeStats);
}

/** The metadata keys the stamp owns: the writer's kind and name (050, SMD-1726) and the content's trust (073, SMD-1724), stamped as the content moves. */
const ACTOR_MARKS: ReadonlySet<string> = new Set(["actor_kind", "actor_name", "trust"]);

/**
 * One change as a client reads it: when, what and who on the first line with
 * the thought's `ID:` (the label every read tool prints, SMD-1248, so fetch and
 * update_thought can reach what the line names); then what moved, bounded;
 * then the supersedes pointer, because "X now replaces Y" is the change a
 * resuming agent most needs. Untrusted text — a head, a metadata key — goes
 * through snipText, the one cleaner every reply quotes a thought through.
 */
function renderChange(c: AuditChange, n: number): string {
  // The full ISO form — the one spelling the header's `since` echoes, so a
  // client that checkpoints on a line's time re-reads nothing it need not.
  const when = c.createdAt;
  // Name and door are untrusted text (a writer sets its own envelope; a raw
  // INSERT sets either column), so both go through snipText: one line, and no
  // forged entry or Cursor line in a feed agents act on. No key but a door is
  // a worker that names itself alone — 050's backfill_thought_actors — and
  // reads by its door rather than as an anonymous edit.
  const who = c.actorName !== null ? `by ${snipText(c.actorName, 80)}${c.actorKind ? ` (${c.actorKind})` : ""}`
    : c.origin !== null ? `by ${snipText(c.origin, 80)} (no key)`
    : "from outside the server";
  // 050's stamp is not an edit (it holds the updated_at trigger): a row whose
  // only change is the marks — 050's two, 073's trust — is "marked", the
  // backfill's row above all.
  const marksOnly = c.action === "update" && c.changed.length === 1 && c.changed[0] === "metadata" && c.metadataKeys.length > 0 && c.metadataKeys.every((k) => ACTOR_MARKS.has(k));
  // 085's two events (SMD-2664): a key that can read re-captured a capture-only
  // key's text and was weighed against its label — moved to it, or kept.
  const restamped = c.action === "update" && c.changed.includes("restamped");
  const declined = c.action === "update" && c.changed.includes("restamp_declined");
  // 086's (SMD-2744): the operator reset such a label.
  const reset = c.action === "update" && c.changed.includes("restamp_reset");
  const verb = c.action === "capture" ? "captured" : c.action === "update" ? (reset ? "reset" : restamped || declined ? "re-captured" : marksOnly ? "marked" : "edited")
    : c.action === "mentions" ? "mentions stated" : "deleted";
  const gone = c.action !== "delete" && !c.present ? " (deleted since)" : "";
  const lines = [`${n}. ${when} — ${verb} ${who} — ID: ${c.thoughtId}${gone}`];
  const text = c.head === null ? null : snipText(c.head, 200);
  // A capture row carries no text of its own (008's capture diff is the
  // metadata), so the head is the thought's CURRENT text — say so, since an edit
  // since would otherwise read as what was captured; a deleted thought's text
  // is in its delete row, not gone (both caught: cold-read, pass 1).
  if (c.action === "capture") lines.push(text === null ? "   (the text is in its delete row)" : `   now: "${text}"`);
  if (c.action === "delete" && text !== null) lines.push(`   was: "${text}"`);
  // 162 (SMD-3339): a caller stated the thought's entity mentions; the row is
  // unmoved, so the head is the thought's current text, and the lists the
  // event holds say what moved (the entities themselves are in its diff).
  if (c.action === "mentions") {
    const moved = ([["added", "added"], ["changed", "changed"], ["removed", "removed"]] as const).filter(([k]) => c.changed.includes(k)).map(([, w]) => w);
    lines.push(`   entity mentions ${moved.length ? moved.join(", ") : "stated"}${text === null ? "" : ` on: "${text}"`}`);
  }
  if (reset) {
    const keys = c.metadataKeys.filter((k) => ACTOR_MARKS.has(k));
    lines.push(`   the capture-only key's label ${keys.length ? `restored (metadata: ${keys.join(", ")})` : "unsettled"}: the next re-capture by a classified key that can read is weighed again`);
  } else if (restamped) {
    const keys = c.metadataKeys.filter((k) => ACTOR_MARKS.has(k));
    lines.push(`   the capture-only key's label moved to this key${keys.length ? ` (metadata: ${keys.join(", ")})` : ""}`);
  } else if (declined) {
    lines.push("   the capture-only key's label kept: the trust this re-capture was weighed at is not higher, and no other key's re-capture will move it (an operator key's reset_capture_stamp can reopen it while the text stands)");
  } else if (c.action === "update") {
    const parts: string[] = [];
    if (c.changed.includes("content")) parts.push(text === null ? "content" : `content → "${text}"`);
    // 050 stamps the two marks into metadata whenever the content moves under
    // another key: the first line already says who, so beside a content change
    // they are not listed as keys the editor touched (a pre-050 row whose
    // caller wrote a mark of its own loses it the same way — the row cannot
    // tell the two apart; the raw diff stays reachable by the audit id). Alone
    // — the backfill's row — they are the whole change and stay. A side that is
    // not an object has no keys to name and still says "metadata".
    const keys = c.changed.includes("content") ? c.metadataKeys.filter((k) => !ACTOR_MARKS.has(k)) : c.metadataKeys;
    const bare = c.metadataKeys.length === 0;
    if (c.changed.includes("metadata") && (keys.length || bare)) parts.push(bare ? "metadata" : `metadata: ${keys.map((k) => snipText(k, 40)).join(", ")}`);
    if (c.changed.includes("embedding_present")) parts.push("embedding");
    // 179 (SMD-2011): the valid window — the window pass closing, moving or reopening it as a supersedes pointer
    // names the thought or stops naming it, or a write that states an end (187: `stated_until` is the end as stated).
    const windowEnds = (["valid_from", "valid_until", "stated_until"] as const).filter((k) => c.changed.includes(k));
    if (windowEnds.length) parts.push(`valid window (${windowEnds.join(", ")})`);
    if (parts.length) lines.push(`   ${parts.join("; ")}`);
    // 046: an unchanged edit that declared a stance, cites or a window is an
    // event with an empty diff — say so rather than print a bare header.
    else if (!c.changed.some((k) => k === "supersedes" || k === "derived_from")) lines.push("   restated — no field changed");
  }
  if (c.action === "capture" && c.supersedesAfter) lines.push(`   supersedes ${c.supersedesAfter}`);
  if (c.action === "update") {
    if (c.supersedesAfter) lines.push(`   now supersedes ${c.supersedesAfter}${c.supersedesBefore ? ` (was ${c.supersedesBefore})` : ""}`);
    else if (c.supersedesBefore) lines.push(`   no longer supersedes ${c.supersedesBefore} (pointer cleared)`);
  }
  // A point-in-time record: whether the superseded thought is current again
  // depends on what happened to it since, which this row cannot know.
  if (c.action === "delete" && c.supersedesBefore) lines.push(`   it superseded ${c.supersedesBefore}`);
  if (c.derivation) lines.push(c.action === "capture" ? "   captured with sources (derived_from)" : "   sources (derived_from) changed");
  return lines.join("\n");
}

export function renderThoughtChanges(o: Outcome<ChangesResult>): Reply {
  return render(o, (v) => {
    // Both filters name themselves in the header, so `agent` set to the
    // caller's own key beside others_only reads as the empty set it is
    // (caught: cold-read, pass 1).
    // A name that cleans to nothing (all control characters) still names
    // itself in the header, as its JSON.
    const named = v.agent ? ` by ${snipText(v.agent, 80) || JSON.stringify(v.agent)}` : "";
    const who = named && v.notAgent ? `${named} but not ${v.notAgent}` : v.notAgent ? ` by everyone but ${v.notAgent}` : named;
    const what = v.actions ? `${v.actions.join("/")} change(s)` : "change(s)";
    const where = v.after ? "after the cursor" : v.since ? `since ${v.since}` : "recorded yet";
    const shown = v.changes;
    if (shown.length === 0) return `No ${what}${who} ${where}.${v.after ? " Keep the cursor." : ""}`;
    const head = v.bounded ? `${shown.length} ${what}${who} ${where}, oldest first:` : `The ${shown.length} most recent ${what}${who}, oldest first:`;
    const onward = !v.more ? "" : v.bounded ? " More changes follow." : " Older changes exist — pass a time before the first entry above as `since` to read them.";
    const tail = `Cursor: ${v.cursor} — pass it as \`since\` to continue from here.${onward}`;
    return `${head}\n\n${shown.map((c, i) => renderChange(c, i + 1)).join("\n\n")}\n\n${tail}`;
  }, (r) => (r.code === "REFUSED_SINCE"
    ? `Refused: \`since\` must be an ISO-8601 time with its zone (2026-09-22T08:00:00Z), a date (2026-09-22), or the cursor a previous call ended with, not "${snipText(r.value, 40)}".`
    : unknownRefusal(r)), safeChanges);
}

export const changesHint = (msg: string): string =>
  /thought_changes/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 052 (db/migrations/052_thought_changes.sql) is not applied"
    : /permission denied for table thought_audit/i.test(msg)
    ? " — the server's role needs SELECT on thought_audit (db/README.md, Grants for a capturing role — the server group, which migrate.ts --grant issues)"
    : "";

/** list_thought_ids: the page itself is the text, a JSON object a script reads. */
export const renderThoughtIds = (o: Outcome<ThoughtIdPage>): Reply =>
  render(o, (v) => JSON.stringify(v), (r) => (r.code === "REFUSED_CURSOR" ? "Error: `after` must be a thought id (a uuid) — pass the previous page's `cursor`." : unknownRefusal(r)), AS_JSON);

/** list_logged_searches: the page itself is the text, its `keys` saying whose searches it holds (SMD-5056). */
export const renderLoggedSearches = (o: Outcome<LoggedSearchPage>): Reply =>
  render(o, (v) => JSON.stringify(v), (r) =>
    r.code === "REFUSED_SINCE" ? "Error: `since` must be an ISO-8601 time with its zone (e.g. 2026-09-24T00:00:00Z) or a date (2026-09-24); a clock with no Z or offset is refused."
    : r.code === "LOGGED_SEARCHES_UNATTRIBUTED"
      ? `Refused: whose logged searches a key reads is told by its agent id (an operator's key every key's, any other its own), which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
    : unknownRefusal(r), AS_JSON);

export const loggedSearchesHint = (msg: string): string =>
  /query_log/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 034 (db/migrations/034_query_log.sql) is not applied"
    : "";

/** worker_status: the text is the bare array it has always been; the value keys it (a result is an object). */
export const renderWorkerStatus = (o: Outcome<WorkerStatusResult>): Reply => render(o, (v) => JSON.stringify(v.pools), unknownRefusal, AS_JSON);

/**
 * task_status (SMD-3476 PR 3): one line a task, its state and its words. The
 * value is carried whole, as brain_info's record is: every string in it is
 * the heartbeat parse's, held there to a key's or a job's token alphabet, or
 * words taskStates builds from those and numbers.
 */
export const renderTaskStatus = (o: Outcome<TaskStatusResult>): Reply =>
  render(o, (v) => {
    const tail = v.ignored ? `\n(${v.ignored} heartbeat row(s) not of the shape, ignored)` : "";
    if (v.tasks.length === 0) return `No task has stamped a heartbeat on this brain — no coordinator or long-running worker has run here.${tail}`;
    return v.tasks.map((t) => `${t.job ?? t.task}: ${t.state}${t.coordinated ? " (coordinated)" : ""} — ${t.words}`).join("\n") + tail;
  }, unknownRefusal, AS_RECORD);

/** job_status: the job record is the text; NOT_FOUND covers an unknown id, another key's job and a pruned one alike. */
export const renderJobStatus = (o: Outcome<PublicJob>): Reply =>
  render(o, (v) => JSON.stringify(v), (r) => (r.code === "NOT_FOUND" ? `No job ${JSON.stringify(r.id)} for this key — an unknown id, another key's job, or one pruned from the registry.` : unknownRefusal(r)), AS_JSON);

/** brain_info: the short table (brain-info.ts), and the record the keyed /health body answers as JSON beside it — whole: it holds the server's and the database's own facts, no word a thought, a key or a judge wrote. The record as a client reads it (BrainRecord): the MCP server renders the core's, which can be older (SMD-4780). */
export const renderBrainInfoReply = (info: BrainRecord): Reply => render(ok(info), renderBrainInfo, unknownRefusal, AS_RECORD);

/** scan_thoughts: the handle is the text. */
export const renderJobHandle = (o: Outcome<JobHandle>): Reply => render(o, (v) => JSON.stringify(v), unknownRefusal, AS_JSON);

// ── The write tools (SMD-2283 PR 2) ──────────────────────────────────────────

/**
 * What a re-capture did to a capture-only key's label (090, SMD-2898): that the
 * text landed on an existing thought, whether its label moved to the caller or
 * was kept, and whether the row is now settled — what only thought_changes
 * said before. Where a label moved or was kept, the operator's reset is named
 * as the way to weigh it afresh. No label (a new text, a key that cannot read, a row that is
 * not a capture-only key's, a database before 090) says nothing.
 */
function explainRecaptureLabel(v: Captured): string {
  const l = v.label;
  if (!l) return "";
  // Not 035's "already captured as" opening: both notes can fire on one reply.
  const head = `\n\nNote: this re-capture landed on ${v.id}, which already held the text`;
  // What the reset does by what is there: a move it puts back, a decline it
  // only clears (086) — "puts it back" over a kept label had nothing to put
  // back (review pass 1).
  const putBack = " An operator key's reset_capture_stamp puts the capture-only key's label back, to be weighed afresh, while the text stands.";
  const reopen = " An operator key's reset_capture_stamp reopens it, to be weighed afresh, while the text stands.";
  switch (l.outcome) {
    case "moved": {
      // Into or out of `ingested`: what fetch and min_trust now do with it,
      // as the reset's reply says it (review passes 1 and 2).
      const before = oneOf(TRUST, l.before.trust), after = oneOf(TRUST, l.stamp.trust);
      const notice = before === "ingested" && after !== "ingested" && after !== null
        ? ` The outside-text notice goes, and min_trust searches up to ${after} include it.`
        : before !== "ingested" && after === "ingested"
          ? " It now shows under fetch's outside-text notice, and min_trust searches find it at ingested and leave it out above."
          : "";
      return `${head} under a capture-only key's label (${stampText(l.before)}). Its label moved to your key: ${stampText(l.stamp)}.${notice} No later re-capture moves it.${putBack}`;
    }
    case "kept":
      return `${head} under a capture-only key's label (${stampText(l.stamp)}), and the label was kept: the trust your key was weighed at (${oneOf(TRUST, l.weighed) ?? "none"}) does not rank above it. ` +
        // 085 weighs a key's own later landing again only by its agent id:
        // a name-only decline settles the row for every caller (review passes 1 and 2).
        `The row is now settled against ${l.own ? "every other key (your own key's later re-capture is still weighed)" : "every key, yours included"}.${reopen}`;
    case "settled": {
      if (l.by === "decline") {
        // The decliner's own later re-capture is still weighed when its
        // decline names its agent id (review pass 2: the operator was told the
        // row was fixed, and the decliner moved it after).
        const who = l.decliner !== null ? snipText(l.decliner, 80) : null;
        // A weighed decliner with no name is still weighed (review pass 3).
        return !l.declinerWeighed
          ? `${head}, and an earlier re-capture settled it against every key, leaving the capture-only key's label (${stampText(l.stamp)}). This re-capture moved nothing.${reopen}`
          : who !== null
            ? `${head}, and an earlier re-capture by ${who} settled it, leaving the capture-only key's label (${stampText(l.stamp)}): no other key's re-capture moves it, though ${who}'s own later re-capture is still weighed. This re-capture moved nothing.${reopen}`
            : `${head}, and an earlier re-capture settled it against every key but its decliner's own, leaving the capture-only key's label (${stampText(l.stamp)}). This re-capture moved nothing.${reopen}`;
      }
      return l.mine
        ? `${head}; its label is already your key's (${stampText(l.stamp)}), from an earlier re-capture. A label moves once, so this re-capture moved nothing.${putBack}`
        : `${head}, and an earlier re-capture by another key moved its label to that key: ${stampText(l.stamp)}. This re-capture moved nothing.${putBack}`;
    }
    case "unweighed":
      return `${head} under a capture-only key's label (${stampText(l.stamp)}), which was kept: your key has no kind, so its re-capture was not weighed and settled nothing (the operator classifies keys in SQL with set_agent_kind; db/README.md).`;
  }
}

/**
 * What a capture or an edit reply says when the whole-content vector could
 * not be had for a reason that says nothing about the next attempt — a 429, a
 * 5xx, a lost connection, OB1_LLM_TIMEOUT. The head window stands in, which is
 * a legitimate state and a silent one, and unlike the re-embed there is no
 * claim row here to record it. A provider that REFUSED the length stays silent,
 * as change 27 decided: that is the vector every long capture gets there.
 * `recaptures`: whether this caller's re-capture writes onto a row that holds
 * the text. A capture-only key's does not (080, SMD-2539) and is not told
 * whether the text was new, so its note says what each case got and names the
 * re-embed pass alone (review pass 2: "stored" claimed a write a 'keep'
 * re-capture never made). It is also whether the provider's words are said:
 * they name its endpoint, which a key that cannot read is not told (SMD-2888).
 */
function explainHeadWindow(e: HeadWindow | null, recaptures = true): string {
  if (!e?.fellBack || e.refused) return "";
  // The provider's words name its endpoint, which a key that cannot read is
  // not told (rest/app.ts capturedFor; SMD-2888 review pass 2).
  const head = `\n\nNote: the whole content could not be embedded in one call${recaptures ? ` (${e.error ?? "no detail"})` : ""}; the head window's vector stands in for it. `;
  return recaptures
    ? `${head}The thought is stored and searchable, and every search chunk has its vector; re-capture, or a re-embed pass, gives it the whole-content vector once the provider answers.`
    : `${head}A new thought is stored with it and every search chunk's vector; text already captured keeps its own vector, or takes this one if it had none, and gets none of these chunks. A re-embed pass gives a head window's vector the whole-content one once the provider answers.`;
}

/**
 * A `supersedes` that is not a thought id, refused at the tool before any model
 * call or database write (032) — both tools, one sentence; `orNull` is the
 * edit tool's clause, since only it takes null.
 */
const supersedesShape = (value: string, orNull: boolean): string =>
  `Refused: \`supersedes\` must be a thought id (the ID: line of a search result)${orNull ? " or null to clear it" : ""}, not "${value.slice(0, 40)}".`;

/**
 * A caller's `metadata` refused at the boundary (SMD-2014), checked before the model calls. `arg` names the argument
 * where the text says it: update_thought's is `metadata_patch` (SMD-2534).
 */
function metadataShape(r: Extract<Refusal, { code: "REFUSED_METADATA_SHAPE" }>, arg: "metadata" | "metadata_patch" = "metadata"): string {
  const k = r.key ?? "";
  switch (r.problem) {
    case "too_many_keys": return `Refused: \`metadata\` carries ${r.count} keys — at most ${META_KEYS_MAX}.`;
    case "bad_key": return `Refused: the \`metadata\` key "${k.slice(0, 40)}${k.length > 40 ? "…" : ""}" must be lower-case letters, digits and underscores, 2–40 characters, starting with a letter.`;
    case "reserved_key": return k === "client_key"
      ? "Refused: `client_key` is set once, by capture_thought's own `client_key` argument — not through `metadata`, and no patch moves it."
      : k === "evidence"
        ? "Refused: `metadata.evidence` is append_thought_evidence's list — capture the thought, then append its evidence with that tool."
        : k === "trust"
          ? "Refused: `metadata.trust` is set by the server — use capture_thought's own `trust` argument to declare it lower than your key's."
          : `Refused: \`metadata.${k}\` is set by the server, not the caller — use the \`source\` argument for the origin label; drop the rest.`;
    case "plugin_key": return r.key === undefined
      ? `Refused: \`${arg}\` holds a label of the ${r.plugin} plugin's (a key under its name, or its name as a source), which only that plugin writes — drop it.`
      : `Refused: \`${arg}.${k}\` is, or holds, a label of the ${r.plugin} plugin's (a key under its name, or its name as a source), which only that plugin writes — drop it.`;
    case "bad_source": return "Refused: `metadata_patch.source` is the origin label, as capture_thought's `source` is: lower-case letters, digits and hyphens, 2–40 characters, starting with a letter or digit, once trimmed and lower-cased (and stored so), or null to clear it.";
    case "ticket_key": return `Refused: \`metadata.${k}\` is one of the keys a ticket's lifecycle is read from, which a capture-only key may not set (${TICKET_META_KEYS_TEXT}) — drop it, or capture with a key that can write.`;
    case "bad_value": return (META_SCALAR_KEYS as readonly string[]).includes(k)
      ? `Refused: \`metadata.${k}\` is a key the brain reads, and must be a string, number or boolean.`
      : `Refused: \`metadata.${k}\` is not a JSON value.`;
    // No key where update_thought's patch named one without a metadata key's shape (SMD-2534): it is not said back.
    case "bad_text": return r.key === undefined
      ? `Refused: \`${arg}\` holds a string or key with a NUL character or a lone surrogate, which the brain cannot store.`
      : `Refused: \`${arg}.${k}\` holds a string or key with a NUL character or a lone surrogate, which the brain cannot store.`;
    case "bad_number": return `Refused: \`metadata.${k}\` holds a number JSON cannot carry (out of range).`;
    case "value_too_long": return `Refused: \`metadata.${k}\` is ${r.length} UTF-16 units — at most ${META_VALUE_MAX}, as a key the brain reads.`;
    case "bad_kind": return "Refused: `metadata.kind` names what kind of thought this is: a lower-case word of letters, digits and underscores, 2–40 characters, such as `audit_report`.";
    case "too_deep": return `Refused: \`metadata.${k}\` nests arrays or objects more than ${META_DEPTH_MAX} deep.`;
    case "too_large": return `Refused: \`metadata\` is ${r.length} bytes as JSON — at most ${META_BYTES_MAX}.`;
  }
}

/** The input outside its schema by a rule asked once its names are read (review pass 2): each issue, then that nothing was written. */
function inputRefusal(r: Extract<Refusal, { code: "REFUSED_INPUT" }>): string {
  return `Refused: ${r.issues.map((i) => `${i.path || "input"}: ${i.message}`).join("; ")}. Nothing was written.`;
}

/** The grounding rule's refusals (SMD-1733), alike for a capture and an edit: nothing was written either way. */
function groundingRefusal(r: Refusal, what: "capture" | "edit"): string | null {
  const nothing = what === "capture" ? "Nothing was written." : "Nothing was written; the thought keeps its text.";
  switch (r.code) {
    case "UNGROUNDED":
      if (r.sourcesMissing?.length) return `Refused (UNGROUNDED): the ${what} declares its content \`inferred\`, and the support record's source${r.sourcesMissing.length > 1 ? "s" : ""} ${r.sourcesMissing.join(", ")} name${r.sourcesMissing.length > 1 ? "" : "s"} no thought, so it names nothing it was inferred from. ${nothing} Name sources that exist.`;
      return `Refused (UNGROUNDED): the ${what} declares its content \`inferred\` and names nothing it was inferred from (a thought's own id, and a contradicting source, ground nothing). ${nothing} Name the thoughts you inferred it from in \`cites\`${what === "capture" ? " (or \`derived_from\`, or a support record)" : " (or a support record)"}, declare it \`stated\` (or its acquisition \`observed\`, \`reported\` or \`copied\`) if it is a fact said rather than a conclusion, or pass \`allow_ungrounded: true\` where the evidence is outside the brain.`;
    case "REFUSED_CITES_SHAPE": return `Refused: every \`cites\` entry must be a thought id (the ID: line of a search result) or the client_key a thought keeps, not "${r.value.slice(0, 40)}". ${nothing}`;
    case "CITES_MISSING": return r.named.length
      ? `Refused: ${r.named.map((n) => `cites[${n.position}] (${n.id})`).join(", ")} name${r.named.length > 1 ? "" : "s"} no thought. ${nothing} Each entry must be an existing thought id (the ID: line of a search result).`
      // The race (core/writes.ts groundingRaised): a thought the write rests on was deleted while it was written.
      : `Refused: a thought this ${what} rests on was deleted while it was written. ${nothing} Read its sources again and send it once more.`;
    // Each argument's own way out (review pass 4: "declare stated or retrieved" did not lift a refusal of cites, and
    // nudged a conclusion to be relabelled stated).
    case "REFUSED_GROUNDING_SCOPE":
      return r.argument === "stance"
        ? `Refused: \`stance: inferred\` needs a key that can read — a capture-only key's answer would say whether the thoughts it rests on exist. ${nothing} If it is your own conclusion, leave \`stance\` out; declare \`stated\` or \`retrieved\` only where it is one.`
        // SMD-3895: its acquisition so too; the other four words are open to the key.
        : r.argument === "acquisition"
          ? `Refused: \`acquisition: inferred\` needs a key that can read, as \`stance: inferred\` does — a capture-only key's answer would say whether the thoughts it rests on exist. ${nothing} If it is your own conclusion, leave \`acquisition\` out; declare \`observed\`, \`reported\`, \`copied\` or \`unknown\` only where it is one.`
        : r.argument === "cites"
          ? `Refused: \`cites\` needs a key that can read — a capture-only key's answer would say whether a thought it names exists. ${nothing} Leave \`cites\` out.`
          : `Refused: \`allow_ungrounded\` needs a key that can read, as \`inferred\` does, which it lets through. ${nothing} Leave \`allow_ungrounded\` out.`;
    default: return null;
  }
}

/** A stated window's refusals (SMD-2011 PR 3), alike for a capture and an edit: nothing was written either way. */
function windowRefusal(r: Refusal): string | null {
  switch (r.code) {
    case "REFUSED_WINDOW_ORDER": return r.standing
      ? `Refused (REFUSED_WINDOW_ORDER): \`valid_until\` ${r.validUntil ?? ""} is before the start the thought states, ${r.validFrom ?? "its valid_from"}. Nothing was written. Send \`valid_from\` too where that start is wrong.`
      : `Refused (REFUSED_WINDOW_ORDER): \`valid_from\` ${r.validFrom ?? ""} is after \`valid_until\` ${r.validUntil ?? ""}. Nothing was written.`;
    case "REFUSED_WINDOW_TIME": return `Refused (REFUSED_WINDOW_TIME): the database could not read \`${r.argument}\` (it may not know that region). Nothing was written. Send the time with its offset, or in UTC.`;
    default: return null;
  }
}

/** What a capture says of the window it stated (SMD-2011 PR 3), a line of its own. */
function capturedWindowLine(w: CapturedWindow): string {
  const ends = [w.from ? `from ${w.from}` : "", w.until ? `until ${w.until}` : ""].filter(Boolean).join(" "), read = ends ? ` (${ends})` : "";
  if (w.written === null) return w.why === "not_told" ? `The valid window stated${read} is recorded where the text is new; a thought that held it already keeps its own.`
    : "Note: the valid window was not recorded on the thought: this brain is from before migration 187, and only the audit event says it.";
  return w.written ? `Valid window recorded as stated${read}.`
    : "Note: the valid window was not recorded: this text was already a thought, whose window is its own. State it there with update_thought's `valid_from` and `valid_until`.";
}

/** What an edit says of the window it left (SMD-2011 PR 3), a clause of its reply. */
function editedWindowClause(w: EditedWindow | null): string {
  if (w === null) return "valid window NOT recorded: the thought's window is as it was: this brain is from before migration 187";
  const from = w.from === null ? unknownStart(w) : `${w.from}${w.fromStated ? "" : " (its capture)"}`;
  if (w.until === null) return `valid from ${from}, open${w.endDropped === null ? "" : `: the start stated is after the end it stood at, ${w.endDropped}, which no write stated, so that end is dropped`}`;
  const by = w.closedBy ? `closed by ${w.closedBy}` : w.untilStated ? "the end stated" : "an end no write stated"; // written by hand, or a pointer cleared since the last pass
  // The stated end is kept where a superseder's start, or a later start, stands in its place.
  const kept = w.statedUntil !== null && w.statedUntil !== w.until ? `; the stated end, ${w.statedUntil}, is kept` : "";
  return `valid from ${from} until ${w.until} (${by}${w.endMoved ? "; the start stated is after the window's end, so the end moved to it" : ""}${kept})`;
}

/** capture_thought's refusals, in the words the session hook has always read (SMD-1978). */
function captureRefusal(r: Refusal): string {
  const grounding = groundingRefusal(r, "capture");
  if (grounding !== null) return grounding;
  const window = windowRefusal(r);
  if (window !== null) return window;
  switch (r.code) {
    case "REFUSED_SUPERSEDES_SHAPE": return supersedesShape(r.value, r.orNull);
    case "REFUSED_DERIVED_FROM_SHAPE": return `Refused: every \`derived_from\` entry must be a thought id (the ID: line of a search result), not "${r.value.slice(0, 40)}".`;
    case "REFUSED_METADATA_SHAPE": return metadataShape(r);
    case "REFUSED_CLIENT_KEY_SHAPE": return `Refused: \`client_key\` must be a UUID — by convention the thought's id on the brain the write was first made on — not "${r.value.slice(0, 40)}".`;
    case "REFUSED_CLIENT_KEY_SCOPE": return "Refused: `client_key` needs a key that can read — a capture-only key cannot send one. Capture without it.";
    case "REFUSED_INPUT": return inputRefusal(r);
    case "REFUSED_DERIVED_VERSIONS": return r.reason === "with_support"
      ? "Refused: `derived_from_versions` cannot go beside `support`, which names a record whole — send one or the other. Nothing was written."
      : r.reason === "two_versions" ? `Refused: \`derived_from_versions\` gives ${JSON.stringify(oneLine(snipText(r.value ?? "", 100)))} two versions — send the one you read. Nothing was written.`
      : `Refused: \`derived_from_versions\` names ${JSON.stringify(oneLine(snipText(r.value ?? "", 100)))}, which \`derived_from\` does not — each version is of a source the capture names. Nothing was written.`;
    case "REFUSED_SUPPORT_SCOPE": return "Refused: `support` needs a key that can read — a capture-only key cannot send a support record. Nothing was written. Capture without it; `derived_from` stays open to this key.";
    case "REFUSED_UPSTREAMS_SCOPE": return `Refused: an \`upstreams\` entry of kind \`${r.kind}\` needs a key that can read — a capture-only key may name a url, a document, a dataset or an instrument, not ${r.kind === "thought" ? "a thought (whether one exists is a reader's to learn)" : "an import (the brain's own source row)"}. Nothing was written. Send it without that entry.`;
    case "REFUSED_SOURCE_RESERVED": return r.plugin !== undefined
      ? `Refused: \`source: "${r.source}"\` is the ${r.plugin} plugin's own label, which only that plugin writes. Capture under another source, or none.`
      : `Refused: \`source: "${r.source}"\` is the board's own label, which only its importers write. Capture under another source, or none.`;
    case "SUPERSEDES_UNJUDGED":
      return r.cause === "check_failed"
        ? `Error: this key's \`supersedes\` could not be checked against the target's capture record (${r.detail})${r.noPrivilege ? " — the server role needs SELECT on thought_audit and thoughts: cd db && bun migrate.ts --grant <role> --url $DATABASE_URL" : ""}.`
        : "Error: this key's `supersedes` could not be attributed while the agent registry is unavailable — retry when resolve_agent answers.";
    // 025's self-FK, said as update_thought says it, not as Postgres does (fourth review pass).
    case "REFUSED_SUPERSEDES_UNKNOWN": return "Refused: no thought with the id given as supersedes. Pass the id of an existing thought — the ID: line of a search result.";
    case "DERIVED_FROM_MISSING": {
      // The verb agrees with what is SAID: the plural leaked the count to a
      // non-reader through the placeholder (ninth review pass).
      const where = r.named.length
        ? r.named.map((n) => `derived_from[${n.position}] (${n.id})`).join(", ")
        : "a `derived_from` id";
      return `Refused: ${where} name${r.named.length > 1 ? "" : "s"} no thought. Each entry must be an existing thought id (the ID: line of a search result).`;
    }
    case "EMBEDDING_PROVIDER_ERROR": return providerErrorText(r, "the capture");
    case "FORGOTTEN": return forgottenTextRefusal(r, "capture");
    default: return unknownRefusal(r);
  }
}

/**
 * A capture or an edit of a text the brain forgot (139, SMD-1723 PR 2): refused before the embedding, nothing written.
 * Final: writing it again is the operator's, in SQL, on purpose — said so, so a hook does not retry it.
 */
function forgottenTextRefusal(r: Extract<Refusal, { code: "FORGOTTEN" }>, what: "capture" | "edit"): string {
  return `Refused: this text was forgotten${r.forgottenAt ? ` on ${r.forgottenAt}` : ""} (forget_thought), and the brain does not take it back. Nothing was written${what === "edit" ? " and the thought keeps its text" : ""}. Writing it again is an operator's decision, made in the database (ob1.reinstate_forgotten); do not retry.`;
}

// ── Support records (SMD-3896 PR 2, migration 173) ─────────────────────────────
// The `support` argument's write, said in one line after the capture's or the edit's own words, and the support reads.
// The write's value keeps ids, counts and words; the fingerprints and a refused shape's reason ride the text alone.

/**
 * A support write's value, as capture's and update's values carry it: what the guard lets through, the rest in the
 * text. Neither is ever `leftAsItIs` (capture_deliverable's alone, whose value is the result as REST gives it).
 */
function safeSupport(s: SupportWrite | null | undefined): object | null {
  if (!s) return null;
  if (s.ok) {
    return { ok: true, unchanged: s.unchanged, facetId: s.facetId, ...(s.unchanged ? {} : { replacedFacetId: s.replacedFacetId, entries: s.entries, sets: s.sets }), state: s.state, fallen: s.fallen, thoughtMoved: s.thoughtMoved };
  }
  return {
    ok: false, error: s.error,
    ...(s.error === "SOURCE_NOT_FOUND" ? { sources: s.sources } : s.error === "SOURCE_MOVED" ? { sources: s.sources.map((x) => ({ sourceId: x.sourceId })) } : {}),
    ...(s.error === "FORGOTTEN" && s.forgottenAt ? { forgottenAt: s.forgottenAt } : {}),
    // The server's own (review pass 1): a word of the server's, never the database's text; retryable for store_fault alone (review pass 2).
    ...(s.error === "UNAVAILABLE" ? { retryable: s.retryable, reason: s.reason } : {}),
  };
}

/**
 * The `upstreams` write in a capture's or an edit's value (SMD-3895 PR 2): the counts and the key's entries as they
 * stand, open or marked unavailable, or the refusal and what it names; the server's own word for UNAVAILABLE, never the database's text.
 */
function safeUpstreams(u: UpstreamsWrite | null | undefined): object | null {
  if (!u) return null;
  if (u.ok) return { ok: true, unchanged: u.unchanged, added: u.added, closed: u.closed, kept: u.kept, entries: u.entries };
  return {
    ok: false, error: u.error,
    ...(u.error === "UPSTREAM_NOT_FOUND" ? { upstreams: u.upstreams } : {}),
    ...(u.error === "FORGOTTEN" && u.forgottenAt ? { forgottenAt: u.forgottenAt } : {}),
    ...(u.error === "UNAVAILABLE" ? { retryable: u.retryable, reason: u.reason } : {}),
  };
}

/** Each of the server's words for an upstream write that raised, said, and what comes next. */
const UPSTREAMS_FAULT_WORDS: Record<UpstreamsFault, string> = {
  answer_unread: "the brain's answer was not one this server reads: the server and the brain are of different versions, and the entries may stand (thought_upstreams reads them)",
  no_record_upstreams: "this brain has no record_thought_upstreams: migration 190 is not applied — an operator applies it, then send the entries again with update_thought's `upstreams`",
  no_upstreams_grant: "the server's role lacks the support grant group's grant on thought_upstreams — an operator grants it (migrate.ts --grant), then send the entries again",
  store_fault: "the write failed; the server's log says why — send the entries again with update_thought's `upstreams`",
};

/** One upstream entry on a line: kind, ref, version, when observed, status (and the word asked for), writer, its close, mark. */
function upstreamEntryLine(e: UpstreamEntry): string {
  return `- ${e.id}: ${e.kind} ${quoted(e.ref, 200)}${e.version !== null ? ` at version ${quoted(e.version, 80)}` : ""}${e.observedAt ? `, observed ${e.observedAt}` : ""} — ${e.status}`
    + `${e.askedStatus ? ` (${e.askedStatus} asked for; the brain sets the status)` : ""}, by ${e.writer ? `${quoted(e.writer.name, 80)}${e.writer.kind || e.writer.scope ? ` (${[e.writer.kind ? `${oneOf(["operator", "agent", "ingested"] as const, e.writer.kind) ?? "unclassified"} key` : null, e.writer.scope ? `${oneOf(["write", "capture"] as const, e.writer.scope) ?? "other"} scope` : null].filter(Boolean).join(", ")})` : ""}` : "no key named"} at ${e.recordedAt}`
    + `${e.closedAt ? `; closed ${e.closeReason} at ${e.closedAt}${e.closedBy ? ` by ${quoted(e.closedBy.name, 80)}` : ""}` : ""}`
    + `${e.mark && e.mark !== "unavailable" ? `; ${e.mark === "moved" ? "its source row has moved since (moved)" : `its thought is ${e.mark}`}` : e.mark === "unavailable" ? "; unavailable" : ""}`;
}

/** The most lines a list in the provenance text gives (shared upstreams, copies); the value holds every entry. */
const SHARED_SHOWN = 20;
/** The most ids a shared upstream's line names. */
const NAMED_BY_SHOWN = 10;
/** Past this many listed thoughts with no acquisition and no entry, they are counted on one line, not one each. */
const BARE_SHOWN = 10;

/**
 * The derivation read's provenance (SMD-3895 PR 3, migration 191), as lines after thought_support's or thought_impact's
 * entries (the maintainer, 2026-12-31: one line an entry ran to 1,400 lines at 200 sources):
 * - one line for each thought listed that stands, in the order first listed (those with nothing last): its acquisition (the newest declared, and
 *   whether its text changed since) and its upstream entries counted by kind, the marked ones counted by mark. Past
 *   ten, those with neither an acquisition nor an entry are counted on one line (review pass 3: 1,000 such lines);
 * - each upstream two or more of them name, with who names it (the first ten ids);
 * - each listed thought whose `thought` entry names another listed one: a copy within the record (the maintainer,
 *   review pass 3), not independent of it;
 * - on impact, each listed thought whose `thought` entry names the thought being corrected (`root`): the strongest
 *   reason it needs the correction (the maintainer, review pass 4);
 * - that a thought in no such line is not thereby independent: the read knows `thought` entries, not derived_from,
 *   support or cites links, nor a copy with no entry (review pass 4; SMD-5793 decides more).
 * Every line is of the thought as it stands now, and says so where a support record named an earlier text (`moved`).
 * The value holds every entry; thought_upstreams reads a thought's whole. Said once when the brain has no 191 (only
 * where something is listed), or the server's role cannot read the entries or the acquisitions.
 */
function provenanceLines(p: ThoughtProvenanceRead | undefined, ids: readonly string[], what: "sources" | "thoughts", opts: { root?: string; moved?: ReadonlySet<string> } = {}): string[] {
  if (p === undefined || ids.length === 0) return [];
  if (p === null) return [`How these ${what} were obtained is not read: this brain has no migration 191 (or not all of it: preflight's derivation read row says which).`];
  const inList = new Set<string>();
  for (const raw of ids) {
    const id = raw.toLowerCase();
    if (p.thoughts[id]) inList.add(id);
  }
  const listed = [...inList];
  if (!listed.length) return [];
  const lines: string[] = [];
  const bare: string[] = [];
  /** Each upstream (kind and ref) the listed thoughts name, with the thoughts naming it, in the order first named. */
  const named = new Map<string, { kind: string; ref: string; by: string[] }>();
  /** Each listed thought naming another listed one in a `thought` entry, in the order found; and those naming the root. */
  const copies: { id: string; of: string }[] = [];
  const rootCopies: string[] = [];
  const root = opts.root?.toLowerCase();
  for (const id of listed) {
    const t = p.thoughts[id];
    const a = t.acquisition;
    const ups = t.upstreams;
    const total = ups === null ? 0 : ups.length + (t.moreUpstreams ?? 0);
    if (p.acquisitionRead && a === null && ups !== null && total === 0 && !opts.moved?.has(id)) { bare.push(id); continue; }
    const acq = !p.acquisitionRead ? "acquisition not read" : a ? `acquisition ${a.word}, declared ${a.declaredAt}${a.textChangedSince ? "; its text changed since, so the word may describe an earlier text" : ""}` : "no acquisition declared";
    let said = "";
    if (ups !== null) {
      const kinds = new Map<string, number>(), marks = new Map<string, number>();
      for (const e of ups) {
        kinds.set(e.kind, (kinds.get(e.kind) ?? 0) + 1);
        if (e.mark !== null) marks.set(e.mark, (marks.get(e.mark) ?? 0) + 1);
        const key = `${e.kind}\u0000${e.ref}`;
        const n = named.get(key) ?? { kind: e.kind, ref: e.ref, by: [] };
        if (!n.by.includes(id)) n.by.push(id);
        named.set(key, n);
        const of = e.kind === "thought" ? e.ref.toLowerCase() : "";
        if (of && of !== id && inList.has(of) && !copies.some((c) => c.id === id && c.of === of)) copies.push({ id, of });
        if (of && root && of === root && !rootCopies.includes(id)) rootCopies.push(id);
      }
      said = total === 0 ? "; no upstream entry"
        : `; ${counted(total, "upstream entry", "upstream entries")} (${[...kinds].map(([k, n]) => `${n} ${k}`).join(", ")}${t.moreUpstreams ? ` of the first ${ups.length}` : ""}${marks.size ? `; ${[...marks].map(([m, n]) => `${n} ${m}`).join(", ")}` : ""})`;
    }
    lines.push(`- ${id}: ${acq}${said}${opts.moved?.has(id) ? " — its text has moved since the record named it: this line is of its text now" : ""}`);
  }
  if (bare.length > BARE_SHOWN) lines.push(`- ${bare.length} more with no acquisition declared and no upstream entry (each among the entries above)`);
  else for (const id of bare) lines.push(`- ${id}: no acquisition declared; no upstream entry`);
  const list = <T,>(head: string, items: T[], line: (x: T) => string) => (items.length
    ? [head, ...items.slice(0, SHARED_SHOWN).map(line), ...(items.length > SHARED_SHOWN ? [`- and ${items.length - SHARED_SHOWN} more, in the value's entries`] : [])]
    : []);
  const shared = [...named.values()].filter((n) => n.by.length > 1);
  const page = what === "thoughts" ? " on this page" : "";
  const sharedLines = list(`Shared upstreams — named by more than one of these ${what}${page} (among each one's first 20 entries), so not independent of each other:`, shared,
    (n) => `- ${n.kind} ${quoted(n.ref, 200)}: named by ${n.by.length} (${n.by.slice(0, NAMED_BY_SHOWN).join(", ")}${n.by.length > NAMED_BY_SHOWN ? `, and ${n.by.length - NAMED_BY_SHOWN} more` : ""})`);
  const copyLines = list(`Copied within these ${what}${page} — an upstream entry (among each one's first 20) names another of them, so the two are not independent:`, copies,
    (c) => `- ${c.id} names ${c.of} as its upstream`);
  const rootLines = root ? list(`Copied from the thought being corrected${page} — an upstream entry (among each one's first 20) names ${root}:`, rootCopies,
    (id) => `- ${id} names it as its upstream`) : [];
  const unread = [!p.upstreamsRead ? "upstream entries not read: the server's role cannot read thought_upstreams, thought_sources or thought_forgotten (preflight's upstreams row says which)" : null,
    !p.acquisitionRead ? "acquisitions not read: the server's role cannot read thought_audit" : null].filter((x) => x !== null);
  const more = p.moreThoughts ? [`- and ${p.moreThoughts} more of these ${what}, the last listed above, past the first 1000: not read here (thought_upstreams reads one by its id)`] : [];
  const none = `${what === "sources" ? "A source" : "A thought"} not named as shared or copied here is not thereby independent: a derived_from, support or cites link between two, and a copy with no upstream entry, are not read.`;
  return [`How the ${what} were obtained, and where their content came from, as each stands now${unread.length ? ` (${unread.join("; ")})` : ""}:`, ...lines, ...more, ...rootLines, ...sharedLines, ...copyLines,
    ...(p.upstreamsRead ? [none, "Each thought's entries are in the value's provenance, and thought_upstreams (its id as `id`) reads them whole."] : [])];
}

/** Whether a write's answer holds an entry of the key's marked unavailable, kept by kind, ref and version alone. */
const unavailableIn = (u: Extract<UpstreamsWrite, { ok: true }>) => u.entries.some((e) => e.closeReason === "unavailable");

/**
 * What the `upstreams` argument did, as lines after a capture's or an edit's words: the counts and the key's entries,
 * open or marked unavailable, or why they were not written and that what else the call wrote stands. Empty when the
 * call sent none.
 */
function upstreamsLine(u: UpstreamsWrite | null | undefined, after: "capture" | "edit" | "alone" | "beside"): string {
  if (!u) return "";
  if (!u.ok) {
    // What stands, and the way to send them again (review pass 1): an edit's `upstreams` (a capture-only key, which has
    // no update_thought, the same capture again). Beside a support record sent alone, the thought itself was not
    // written, and the record's own line says what became of it.
    const again = after === "alone" || after === "beside" ? "" : " Send them again, mended, with update_thought's `upstreams` on this thought (a capture-only key: the same capture again).";
    const stands = after === "capture" ? `The thought stands, captured.${again}` : after === "edit" ? `The edit stands.${again}`
      : after === "beside" ? "The thought itself was not written; the support record's line says what became of it." : "Nothing was written.";
    const why = u.error === "BAD_ENTRIES" ? `the brain refused them (BAD_ENTRIES): ${quoted(u.reason)}`
      : u.error === "THOUGHT_NOT_FOUND" ? "the thought was not there when they were written (THOUGHT_NOT_FOUND)"
      : u.error === "FORGOTTEN" ? `the thought was forgotten${u.forgottenAt ? ` on ${u.forgottenAt}` : ""} (FORGOTTEN)`
      : u.error === "UPSTREAM_NOT_FOUND" ? `no thought has ${u.upstreams.map((x) => `${x.ref}${x.forgotten ? " (forgotten)" : ""}`).join(", ")} (UPSTREAM_NOT_FOUND): drop ${u.upstreams.length === 1 ? "that entry" : "those entries"}, or name thoughts that stand; an entry your key holds already, sent again the same in every field, is kept, its thought gone or not`
      : `${UPSTREAMS_FAULT_WORDS[u.reason]} (UNAVAILABLE)`;
    return `Upstream entries ${u.error === "UNAVAILABLE" && u.reason === "answer_unread" ? "unconfirmed" : "not written"} — ${why}. ${stands}`;
  }
  const head = u.unchanged ? `Upstream entries unchanged: your key's ${counted(u.kept, "entry stands", "entries stand")}${unavailableIn(u) ? "" : " as sent"}`
    : `Upstream entries: ${u.added} added, ${u.closed} closed (replaced), ${u.kept} kept`;
  // An entry of the key's marked unavailable (by it or an operator) stays so, sent again (the maintainer, 2026-12-30):
  // said, so a resend is not read as reopening it.
  const unavailable = u.entries.filter((e) => e.closeReason === "unavailable").length;
  // Matched by kind, ref and version alone (review pass 3): what else was sent for it is not recorded, and is said.
  const still = unavailable ? ` ${counted(unavailable, "entry marked unavailable stays", "entries marked unavailable stay")} so; it cannot be reopened, and an observed_at or status sent for it is not recorded (a source that is back is a new entry, at a new version).` : "";
  if (u.entries.length === 0) return `${u.unchanged ? "Upstream entries unchanged" : head}. Your key holds no entries on this thought now.${still}`;
  return [`${head}.${still} Your key's entries on this thought (${u.entries.length}):`, ...u.entries.map(upstreamEntryLine)].join("\n");
}

/** Each of the server's words for a support write that raised (review pass 1), said. */
const SUPPORT_FAULT_WORDS: Record<SupportFault, string> = {
  answer_unread: "the brain's answer was not one this server reads: the server and the brain are of different versions",
  no_record_support: "this brain has no record_support: migration 173 is not applied",
  no_support_grant: "the server's role lacks the support grant group",
  store_fault: "the write failed; the server's log says why",
};
/**
 * What comes next after each (review pass 2): a store's fault is sent again; the other three stay until an operator
 * acts, named here, and the record sent again meanwhile fails the same way. An answer this server does not read came
 * after the brain's write, so that record may stand.
 */
const SUPPORT_FAULT_NEXT: Record<SupportFault, string> = {
  store_fault: "Send the record again with update_thought's `support` alone, on this thought's id.",
  no_record_support: "An operator must apply migration 173 (db/migrations/173_support_records.sql); until then update_thought's `support` alone fails too.",
  no_support_grant: "An operator must grant the server's role the support group (cd db && bun migrate.ts --grant <role> --groups support; preflight's support row names it); until then update_thought's `support` alone fails too.",
  answer_unread: "An operator must bring the server and the brain to one version; until then update_thought's `support` alone fails too. The brain answered, so the record may stand: once the server and the brain are of one version, thought_support reads it.",
};
/** A deliverable's record after a store's fault: the same capture_deliverable again, which writes it where none stands. */
const DELIVERABLE_FAULT_NEXT = "Call capture_deliverable again with the same arguments: it writes the record where none stands, and leaves one standing as it is.";
/**
 * capture_deliverable's read of the record standing that raised (SMD-3896 PR 3 review pass 3), no write tried: what
 * failed, said as a read, where the write's words would say "the write failed" or name record_support.
 */
const SUPPORT_READ_FAULT_WORDS: Record<SupportFault, string> = {
  ...SUPPORT_FAULT_WORDS,
  no_record_support: "this brain has no support_of: migration 173 is not applied",
  store_fault: "the read failed; the server's log says why",
};
/**
 * After capture_deliverable's read whose answer this server does not read: nothing written, and a record may stand
 * that the read did not show.
 */
const DELIVERABLE_UNREAD_NEXT = "An operator must bring the server and the brain to one version; until then the same call fails the same way. A record may stand on the deliverable: once the server and the brain are of one version, thought_support reads it, and the same call again writes one where none stands.";
/** Why a support record was not written, by record_support's code: the record's own words quoted, bounded. */
function supportRefusedWhy(s: Extract<SupportWrite, { ok: false }>): string {
  switch (s.error) {
    case "BAD_RECORD": return `the brain refused its shape (BAD_RECORD): ${quoted(s.reason)}`;
    case "SELF_REFERENCE": return "a source is the thought itself (SELF_REFERENCE)";
    case "THOUGHT_NOT_FOUND": return "the thought was not there when the record was written (THOUGHT_NOT_FOUND)";
    case "FORGOTTEN": return `the thought was forgotten${s.forgottenAt ? ` on ${s.forgottenAt}` : ""} (FORGOTTEN)`;
    case "THOUGHT_MOVED": return `its fingerprint ${quoted(s.fingerprint, 80)} is not the thought's text now, ${quoted(s.now, 80)} (THOUGHT_MOVED): send the record with the fingerprint now, or none`;
    case "SOURCE_NOT_FOUND": {
      const gone = s.sources.filter((x) => x.forgotten).map((x) => x.sourceId);
      return `no thought has ${s.sources.map((x) => x.sourceId).join(", ")} (SOURCE_NOT_FOUND${gone.length ? `; forgotten: ${gone.join(", ")}` : ""}): drop ${s.sources.length === 1 ? "it" : "them"}, or name the thoughts that stand`;
    }
    case "SOURCE_MOVED": return `${s.sources.map((x) => `${x.sourceId} (read at ${quoted(x.fingerprint, 80)}, now ${quoted(x.now, 80)})`).join(", ")} moved since the fingerprint given (SOURCE_MOVED): read ${s.sources.length === 1 ? "it" : "them"} again, then send the record with update_thought's \`support\``;
    case "CONCURRENT_RECORD": return "another record of this thought was written beside it at the same moment (CONCURRENT_RECORD): send it again";
    case "UNAVAILABLE":
      // capture_deliverable's read of the record standing (review pass 3): a read, no write tried.
      if (s.readFailed) return `whether one stands was not read: ${SUPPORT_READ_FAULT_WORDS[s.reason]} (UNAVAILABLE)`;
      return `${s.reason === "answer_unread" ? "" : "the brain did not take it: "}${SUPPORT_FAULT_WORDS[s.reason]} (UNAVAILABLE)`;
  }
}

/**
 * What the `support` argument did, as one line after a capture's or an edit's words — or capture_deliverable's record,
 * after the deliverable's (`deliverable`): written, replaced, unchanged or left as it is (a record standing, which
 * capture_deliverable does not replace), the record's state now, each source already fallen and whether the thought's
 * text moved meanwhile; or why it was not written (for a deliverable, a read of the record standing that failed among
 * them), and that what else the call wrote stands — for a write with no answer this server reads (UNAVAILABLE), how to
 * send the record again without the thought (for a deliverable, the same call again), or what an operator must do
 * first. Empty when the call sent no record.
 */
function supportLine(s: SupportWrite | null | undefined, after: "capture" | "edit" | "alone" | "beside" | "deliverable"): string {
  if (!s) return "";
  if (!s.ok) {
    // `beside`: sent alone but for upstream entries (SMD-3895 PR 2), whose own line says what became of them.
    const stands = after === "capture" ? "The thought stands, captured." : after === "edit" ? "The edit stands." : after === "deliverable" ? "The deliverable stands, recorded."
      : after === "beside" ? "The thought itself was not written; the upstream entries' line says what became of them." : "Nothing was written.";
    // A deliverable's record is sent again by the same call (SMD-3896 PR 3 review pass 2): it writes one only where
    // none stands, where update_thought's `support` would replace a fuller record standing with the spec alone.
    const again = s.error !== "UNAVAILABLE" ? "" : after === "deliverable" && s.reason === "store_fault" ? ` ${DELIVERABLE_FAULT_NEXT}`
      : s.readFailed && s.reason === "answer_unread" ? ` ${DELIVERABLE_UNREAD_NEXT}` : ` ${SUPPORT_FAULT_NEXT[s.reason]}`;
    // An answer this server does not read came after the brain's write (review pass 2): the record may stand. After
    // capture_deliverable's read (review pass 3) no write was tried.
    const head = s.error === "UNAVAILABLE" && s.reason === "answer_unread" && !s.readFailed ? "Support record unconfirmed" : "Support record not written";
    return `${head} — ${supportRefusedWhy(s)}. ${stands}${again}`;
  }
  // A record found standing where the writer writes only into none (capture_deliverable's, SMD-3896 PR 3 review pass 1).
  const what = s.unchanged && s.leftAsItIs ? `Support record left as it is (${s.facetId}): a record stands already, which this call does not replace (thought_support reads it)`
    : s.unchanged ? `Support record unchanged (${s.facetId}): the same record stands`
    : `Support record ${s.replacedFacetId ? `written as ${s.facetId}, replacing ${s.replacedFacetId}` : `written as ${s.facetId}`}: ${counted(s.entries, "entry", "entries")} in ${counted(s.sets, "set", "sets")}`;
  const fallen = s.fallen.length
    ? ` Already fallen: ${s.fallen.map((f) => (f.supersededBy ? `${f.sourceId} superseded by ${f.supersededBy}` : `${f.sourceId} ${f.sourceState}`)).join(", ")}; the record keeps ${s.fallen.length === 1 ? "it" : "them"}, as what its writer used.`
    : "";
  const moved = !s.thoughtMoved ? "" : s.unchanged && s.leftAsItIs ? " The thought's text has moved since that record was written." : " The thought's text moved while the record was written: it names the version read first.";
  return `${what}; it reads ${s.state}.${fallen}${moved}`;
}

/**
 * What a write declared about its grounding (SMD-1733), in words: the stance, how its content was obtained (SMD-3895),
 * how many thoughts it cites, and, loudly, an inferred write the override let through with none. Cites sent with
 * neither: the count alone.
 */
function groundingClause(g: GroundingReport): string {
  // "declared", not "recorded" (review pass 3): a capture-only key's re-capture of a text already held writes no event
  // (080's keep), and its reply must read as a fresh capture's.
  // "citing", not "resting on" (review pass 4): the cites are recorded on the write's audit event alone, which
  // thought_impact and the delete guard do not follow; a support record is what they follow.
  const said = [g.stance, g.acquisition !== null ? `acquisition ${g.acquisition}` : null].filter((x) => x !== null).join(", ");
  if (g.ungrounded) return `declared ${said}, citing no thought in the brain — let through by allow_ungrounded, and recorded so`;
  const rests = `citing ${g.restsOn} thought${g.restsOn === 1 ? "" : "s"}`;
  return said === "" ? `declared ${rests}` : `declared ${said}${g.restsOn ? `, ${rests}` : ""}`;
}

/** capture_thought's value: the id, what the text was (a reader's only), and whether the vector's call was made. */
const safeCapture: Safe<Captured> = (v) => ({
  id: v.id, ...(v.existed === undefined ? {} : { existed: v.existed }),
  embeddingCall: v.embeddings.allowed, chunks: v.chunks, contextFailures: v.contextFailures,
  // The call was made and the provider did not answer (SMD-2888): its word
  // alone — not the endpoint, which a key that cannot read is not told.
  ...(v.vectorFailed ? { vectorFailed: v.vectorFailed.reason } : {}),
  // The outcome, and for a settle by a restamp whether the label is the
  // caller's — "settled" alone cannot say (review pass 1).
  ...(v.label ? { label: v.label.outcome, ...(v.label.outcome === "settled" && v.label.by === "restamp" ? { labelMine: v.label.mine } : {}) } : {}),
  // What became of a client_key (SMD-3314): a reader's alone, as only a reader may send one.
  ...(v.keyed ? { keyed: v.keyed, ...(v.heldKey ? { heldKey: v.heldKey } : {}) } : {}),
  // The support record's write (SMD-3896 PR 2): a reader's alone, as only a reader may send one.
  support: safeSupport(v.support),
  // The upstream entries' write (SMD-3895 PR 2).
  upstreams: safeUpstreams(v.upstreams),
  // The grounding (SMD-1733): the stance declared, how many thoughts it cites, and whether the override let it through.
  ...(v.grounding ? { grounding: v.grounding } : {}),
  // What became of the window it stated (SMD-2011 PR 3).
  ...(v.window ? { window: v.window } : {}),
});

export function renderCapture(o: Outcome<Captured>): Reply {
  return render(o, (v) => {
    // A key that names a thought already (SMD-3314): that thought, nothing written.
    // Its text is another than the one sent: one holding this very text is a re-capture (`recaptured`), so a client
    // copying writes can tell a copy that diverged (review pass 2).
    if (v.keyed === "matched") return `Already captured — id ${v.id}: a thought there already has the \`client_key\` given as its id or its key, and holds other text than the one sent, so nothing was written and no model was called.`;
    const meta = v.tags;
    const { existed, reader, embeddings, chat, chunks, contextFailures } = v;
    // The id, because update_thought and delete_thought take one. Without it
    // an agent that captures a typo has to search for its own thought to fix
    // it, and the two new tools are only usable against things it did not
    // just write.
    // SMD-2510: the extracted tags on the one line, so a topic the model wrote
    // cannot start a `Captured as … id` line of its own.
    let confirmation = `Captured as ${metaText(meta.type, TYPE_MAX) || "thought"} — id ${v.id}`;
    const topics = metaList(meta.topics, TAG_MAX), people = metaList(meta.people, TAG_MAX), actions = metaList(meta.action_items, ACTION_MAX);
    if (topics.length) confirmation += ` — ${topics.join(", ")}`;
    if (people.length) confirmation += ` | People: ${people.join(", ")}`;
    if (actions.length) confirmation += ` | Actions: ${actions.join("; ")}`;

    // The gate's refusal first among the notes (SMD-1903): a thought
    // without its vector is the one fact a caller must not miss. Not an
    // error — the policy did what it says — but said in full. On a
    // RE-CAPTURE the row keeps the vector it had (upsert_thought
    // coalesces), so the note says that instead of "no vector" (first
    // review pass). A database from before 035 does not say which this was — and the coalesce holds
    // there too (033), so the note hedges rather than tell the fresh-row
    // story of a row that may be keeping its vector (second review pass).
    if (!embeddings.allowed) {
      confirmation += existed === true
        ? `\n\nNote: the embedding call for this capture was not made — ${embeddings.reason}. This text was already a thought, and it keeps the vector it had, if it had one.`
        : existed === false
          ? `\n\nNote: saved WITHOUT a vector — ${embeddings.reason}. ` +
            `It is findable by exact text (search_thoughts_keyword), and joins semantic search once the egress policy allows the call ` +
            `(a changed policy takes effect when the server restarts): the server then embeds it by itself (SMD-2889).`
          : `\n\nNote: the embedding call for this capture was not made — ${embeddings.reason}. A new thought has no vector — findable by exact text ` +
            `(search_thoughts_keyword), embedded by the server itself once the egress policy allows the call (a changed policy takes effect when the server restarts); text already captured keeps the vector it had. ` +
            // A key that cannot read is not told which (SMD-1298); a database
            // from before 035 cannot say.
            (reader ? `This database does not say which this was.` : `This reply does not say which.`);
    }
    // The call was allowed and made, and the provider did not answer
    // (SMD-2888): saved all the same, as a refused call's capture is, with
    // the endpoint and what happened there — to a reader. A key that cannot
    // read is not told the provider's address (rest/app.ts capturedFor), nor
    // whether the text was new.
    if (v.vectorFailed) {
      const { detail, base } = v.vectorFailed;
      const where = reader ? `the embedding provider at ${base} was unavailable (${detail})` : `the embedding provider was unavailable`;
      // The servers' vector mender embeds it once the provider answers (SMD-2889).
      const later = `the server embeds it by itself once the provider answers`;
      confirmation += existed === true
        ? `\n\nNote: no vector was made for this capture — ${where}. This text was already a thought, and it keeps the vector it had, if it had one.`
        : existed === false
          ? `\n\nNote: saved WITHOUT a vector — ${where}. It is findable by exact text (search_thoughts_keyword) now, and joins semantic search once it is embedded: ${later}.`
          : `\n\nNote: no vector was made for this capture — ${where}. A new thought has no vector — findable by exact text (search_thoughts_keyword) until it is embedded: ${later}; text already captured keeps the vector it had. ` +
            (reader ? `This database does not say which this was.` : `This reply does not say which.`);
    }

    confirmation += explainRecaptureLabel(v);
    // The text's row keeps another key (SMD-3314): this one names nothing here.
    if (v.keyed === "held") confirmation += `\n\nNote: this text was already a thought keeping a \`client_key\` of its own${v.heldKey ? ` (${v.heldKey})` : ""}, which it keeps; the key given here was not recorded, so it names no thought on this brain — name this one by its id, ${v.id}.`;

    // A chunk whose situating blurb could not be generated is embedded bare
    // and stored with a NULL context, which is a legitimate state and a
    // silent one. Saying so here is half of what keeps it from being silent
    // — preflight, which counts both kinds across the whole corpus, is the
    // other half.
    if (contextFailures > 0) {
      confirmation += chat.allowed
        ? `\n\nNote: ${contextFailures} of ${chunks} search chunks were embedded without ` +
          `their situating context — the call failed, or returned a blurb too long to be one. ` +
          // A capture-only key's re-capture writes no windows (080, SMD-2539),
          // and it is not told whether the text was new.
          // The endpoint to a reader only (SMD-2888 review pass 2).
          (reader ? `They are stored and searchable; re-capture to regenerate, or check the model at ${chat.base}.` : `A new thought stores them so, searchable; text already captured gets none of them. The operator can check the chat model.`)
        // The blurbs are chat calls, and the gate refused the chat endpoint
        // (SMD-1903): not a model to check, and the reason is the one the
        // tagging note below carries.
        : `\n\nNote: the ${chunks} search chunks were embedded without their situating context — ` +
          `the blurb calls were not made: ${chat.reason}. ${reader ? "They are stored and searchable." : "A new thought stores them so, searchable; text already captured gets none of them."}`;
    }
    confirmation += explainHeadWindow(v.headWindow, reader);

    // Migration 035 (SMD-1453): a re-capture writes no provenance. The text
    // was already a thought, so the derived_from / supersedes named here
    // were not written; say so and name the edit that records it, since
    // otherwise nothing would — the trace would show nothing and no
    // error would say why.
    if (v.recapture) {
      const { derivedNamed, current } = v.recapture;
      const named = [derivedNamed ? "`derived_from`" : null, v.recapture.given !== undefined ? "`supersedes`" : null].filter(Boolean);
      // Postgres hands ids back lower-case; the shape check admits either
      // case, so compare — and print — the caller's in lower case (third
      // review pass: an upper-case self-pointer slipped past to an edit
      // update_thought refuses). What stands is the row's pointer the store
      // returned beside `existed` (035), not the caller's inputs alone (second
      // review pass).
      const given = v.recapture.given?.toLowerCase();
      const advice = given === undefined ? ""
        : given === v.id ? ` The \`supersedes\` given names the thought itself; a thought cannot supersede itself.`
        : current === given ? ` It already supersedes ${given}; there is nothing to record.`
        : current !== null ? ` It currently supersedes ${current}; to replace that pointer with ${given}, call update_thought with id ${v.id} and \`supersedes\` ${given}; it records the pointer if that thought exists and closes no loop.`
        : ` To record that it supersedes ${given}, call update_thought with id ${v.id} and \`supersedes\` ${given}; it records the pointer if that thought exists and closes no loop.`;
      confirmation +=
        `\n\nNote: this text was already captured as ${v.id}, so the ${named.join(" and ")} given here ${named.length > 1 ? "were" : "was"} not written — ` +
        `a re-capture leaves an existing thought's provenance as it is.` + advice +
        (derivedNamed ? ` \`derived_from\` cannot be set on an existing thought through these tools.` : "");
    }

    // Tell the user when tags are placeholders rather than real extraction,
    // so a broken credential does not look like a successful capture. The
    // remedy names the endpoint the tagging call dialled — the chat one,
    // which since SMD-1902 need not be where the embedding went.
    if (meta.metadata_extraction_failed === "egress_denied") {
      // Not a failure to check the endpoint for: the call was not made.
      // The reason is the decision made here; providerCall's own refusal
      // (the belt) reaching this branch would mean the two disagreed,
      // which the shared function makes impossible — but say so rather
      // than print an "allowed" sentence under a refusal.
      const why = chat.allowed ? "the egress gate refused the tagging call" : chat.reason;
      confirmation += existed === true
        ? `\n\nNote: the tagging call for this capture was not made — ${why}. The existing thought keeps its tags; its metadata now carries the refusal marker.`
        : existed === false
          ? `\n\nNote: no topics, people or type were extracted — ${why}.`
          // `existed` unsaid: a key that cannot read, whose re-capture merges
          // nothing (080, SMD-2539), or a database before 035, which merges.
          : `\n\nNote: the tagging call for this capture was not made — ${why}. A new thought has no topics or type; text already captured keeps its tags${reader ? ", with the refusal marker merged in" : ""}.`;
    } else if (typeof meta.metadata_extraction_failed === "string" && meta.topics === undefined && meta.type === undefined) {
      // The marker alone: the chat provider did not answer (metadataUnavailable,
      // SMD-2888), so no tags were made — none, not placeholders, so a
      // re-capture during the outage leaves an existing thought's tags as they
      // were. The endpoint to a reader only, as the vector's note.
      const word = metaText(meta.metadata_extraction_failed, TYPE_MAX);
      const why = reader ? `the chat provider at ${chat.base} was unavailable (${word})` : `the chat provider was unavailable (${word})`;
      confirmation += existed === true
        ? `\n\nNote: no tags were extracted for this capture — ${why}. The existing thought keeps its tags; its metadata now carries the marker.`
        : existed === false
          ? `\n\nNote: no topics, people or type were extracted — ${why}.`
          : `\n\nNote: no tags were extracted for this capture — ${why}. A new thought has no topics or type; text already captured keeps its tags${reader ? ", with the marker merged in" : ""}.`;
    } else if (typeof meta.metadata_extraction_failed === "string") {
      confirmation +=
        // A key that cannot read is not told whether the text was new, and
        // its re-capture saves nothing onto an existing thought (080,
        // SMD-2539), so its note says the capture's tagging failed, not that
        // a thought was saved (review pass 3).
        `\n\nNote: ${reader ? "the thought was saved, but automatic tagging failed" : "automatic tagging failed for this capture"} ` +
        // The marker is the server's reason code (extractMetadata keeps a
        // model's own out of the tags), on the one line all the same (SMD-2510).
        `(${metaText(meta.metadata_extraction_failed, TYPE_MAX)}) — ${reader ? "topics and people are placeholders" : "a new thought's topics and people are placeholders; text already captured keeps its tags"}. ` +
        // The endpoint to a reader only: a key that cannot read is not told
        // the provider's address (rest/app.ts capturedFor; SMD-2888 review pass 1).
        (reader ? `Check the chat endpoint (${chat.base}), its credential, and the server logs.` : `The operator can check the chat endpoint, its credential, and the server logs.`);
    }
    const supported = supportLine(v.support, "capture");
    // The grounding (SMD-1733), its own line: the override's is loud on purpose.
    if (v.grounding) confirmation += `\n${v.grounding.ungrounded ? "Note: " : ""}${groundingClause(v.grounding).replace(/^d/, "D")}.`;
    if (v.window) confirmation += `\n${capturedWindowLine(v.window)}`;
    const upstreamed = upstreamsLine(v.upstreams, "capture");
    return [confirmation, supported, upstreamed].filter((x) => x !== "").join("\n\n");
  }, captureRefusal, safeCapture);
}

/**
 * Turn an edit's or a delete's refusal into something the caller can act on.
 * A stale read is not a fault — it is a race the caller can resolve by
 * refetching — so the message says what to do rather than only what went wrong.
 */
function mutationRefusalText(r: Refusal): string {
  const grounding = groundingRefusal(r, "edit");
  if (grounding !== null) return grounding;
  const window = windowRefusal(r);
  if (window !== null) return window;
  switch (r.code) {
    case "REFUSED_INPUT": return inputRefusal(r);
    case "REFUSED_UPSTREAMS_SCOPE": return `Refused: an \`upstreams\` entry of kind \`${r.kind}\` needs a key that can read — a capture-only key may name a url, a document, a dataset or an instrument, not ${r.kind === "thought" ? "a thought (whether one exists is a reader's to learn)" : "an import (the brain's own source row)"}. Nothing was written. Send it without that entry.`;
    case "REFUSED_NOTHING_TO_UPDATE": return "Provide `content`, `metadata_patch`, `supersedes`, `support`, `upstreams`, `stance`, `acquisition`, `cites`, `valid_from` or `valid_until`, or any of them — an update with none would do nothing.";
    // The patch's text and plugin-key refusals name its own argument (SMD-2534, SMD-5384); the others keep the words their rows hold.
    case "REFUSED_METADATA_SHAPE": return metadataShape(r, r.problem === "bad_text" || r.problem === "plugin_key" ? "metadata_patch" : "metadata");
    case "REFUSED_SOURCE_RESERVED": return r.plugin !== undefined
      ? `Refused: \`metadata_patch.source: "${r.source}"\` is the ${r.plugin} plugin's own label, which only that plugin writes. Patch without it.`
      : `Refused: \`metadata_patch.source: "${r.source}"\` is the board's own label, which only its importers write. Patch without it.`;
    case "REFUSED_SUPERSEDES_SHAPE": return supersedesShape(r.value, r.orNull);
    case "EMBEDDING_PROVIDER_ERROR": return providerErrorText(r, "the edit (its new text needs its vector)");
    case "FORGOTTEN": return forgottenTextRefusal(r, "edit");
    case "NOT_FOUND":
      return `No thought with id ${r.id}. It may already have been deleted — check the audit trail, which keeps the previous content unless the thought was forgotten (forget_thought).`;
    case "REFUSED_STALE_READ":
      return `Refused: ${r.id} changed after the if_unchanged_since you passed${
        r.currentUpdatedAt ? ` (it is now ${r.currentUpdatedAt})` : ""
      }. Re-read the thought and retry, so you amend the current text rather than overwrite someone else's edit.`;
    case "REFUSED_DUPLICATE_CONTENT":
      return `Refused: that text already exists as another thought, and two identical thoughts would break deduplication. Edit one of them, or delete the other first.`;
    // Migration 032: the provenance envelope.
    case "REFUSED_SUPERSEDES_UNKNOWN":
      return `Refused: no thought with the id given as supersedes. Pass the id of an existing thought — the ID: line of a search result — or null to clear the pointer.`;
    case "REFUSED_WOULD_CYCLE":
      return `Refused: that supersedes pointer would close a loop — the thought named already supersedes ${r.id}, directly or through a chain (or is ${r.id} itself). A version chain runs one way; point the newer thought at the older, or clear the older's pointer first.`;
    // Migration 042: statements in other thoughts rest on this one. The rows
    // are the function's sample (ten, newest first); the count is the whole.
    case "REFUSED_CITED": {
      const id = r.id;
      const rows = (r.citations ?? []).map((c) => `  - ${c.thoughtId} (${c.stance}): ${snipText(c.text, 120)}`);
      const total = r.citedBy ?? rows.length;
      const more = total - rows.length;
      // One subject, one way through, three shapes: the number and its grammar
      // spelled once (seventh review pass).
      const one = total === 1;
      const subject = `${total} citation${one ? "" : "s"} on other thoughts rest${one ? "s" : ""} on ${id} as ${one ? "its" : "their"} source`;
      const forget = r.op === "forget";
      const through = `To ${forget ? "forget" : "delete"} anyway, pass detach_citations: true`;
      const reread = `re-read the thought (fetch takes the id) before deciding. ${through}.`;
      // The count and rows come from the guard's own refusal (042 carries them
      // in the error), so a CITED envelope with neither is one the function did
      // not write — a proxy, a truncated body. Say so rather than "0 citations".
      if (total <= 0) return `Refused: other thoughts cite ${id} as their source, but the reply carried no count and no citing rows — ${reread}`;
      // A count with no rows (a proxy that dropped the array): no list, no
      // dangling colon, the same advice.
      if (rows.length === 0) return `Refused: ${subject}, but the citing rows were not returned — ${reread}`;
      const after = forget
        ? `the citation${one ? " is" : "s are"} deleted with it, since ${one ? "it" : "each"} may restate its text; the thoughts that made them stay.`
        : `each citation keeps its text and stance, loses its source, and records ${id} and the time as the deleted source.`;
      return `Refused: ${subject} — ${forget ? "forgetting" : "deleting"} it would leave ${one ? "that statement" : "those statements"} resting on nothing:\n${rows.join("\n")}${more > 0 ? `\n  …and ${more} more` : ""}\nRead the citing thoughts first (fetch takes the id). ${through} — ${after}`;
    }
    case "REFUSED": return `Refused: ${r.error}`;
    default: return unknownRefusal(r);
  }
}

/**
 * The two things migration 018 reports on a successful edit that the caller
 * should hear about: the edit's unchanged text is also another thought's, or
 * another thought's stale fingerprint blocks this one's. Neither says which
 * row is older — a capture merged around a legacy row produces the same pair —
 * so neither tells the caller which to delete.
 */
function explainPair(r: { duplicateOf?: string; fingerprintHeldBy?: string }): string {
  if (r.duplicateOf) {
    return `\nNote: this thought holds the same text as ${r.duplicateOf}. Deduplication could not see this one because it had no fingerprint, so the edit was kept and no fingerprint was written. Read both before deciding whether they should be one thought; delete_thought keeps the removed text in the audit trail.`;
  }
  if (r.fingerprintHeldBy) {
    return `\nNote: ${r.fingerprintHeldBy} carries a stale fingerprint for this text under different content, so this thought could not take its own. Re-saving that thought's text corrects it.`;
  }
  return "";
}

/** update_thought's value: what moved, and the pointers and pair it reports — ids, flags and counts. */
const safeUpdate: Safe<Updated> = (v) => ({
  id: v.id, ...(v.byClientKey ? { byClientKey: v.byClientKey } : {}), updatedAt: v.updatedAt ?? null, contentChange: v.contentChange, metadataMerged: v.metadataMerged,
  // The keys alone: the values are the row's, a name not a token.
  ...(v.kept?.length ? { kept: v.kept.map((k) => k.key) } : {}),
  ...(v.supersedes !== undefined ? { supersedes: v.supersedes } : {}),
  contextFailures: v.contextFailures,
  ...(v.duplicateOf ? { duplicateOf: v.duplicateOf } : {}),
  ...(v.fingerprintHeldBy ? { fingerprintHeldBy: v.fingerprintHeldBy } : {}),
  support: safeSupport(v.support),
  ...(v.supportOnly ? { supportOnly: true } : {}),
  upstreams: safeUpstreams(v.upstreams),
  ...(v.upstreamsOnly ? { upstreamsOnly: true } : {}),
  ...(v.grounding ? { grounding: v.grounding } : {}),
  ...(v.window !== undefined ? { window: v.window } : {}),
});

/**
 * The stamp keys a patch named and the row kept (SMD-2744): which, at what,
 * and why — so a `trust` patch on an unchanged text no longer reads as merged
 * — and the ways the label does move. The values are the row's, which a raw
 * writer may plant: the kind and the trust held to their word lists, the
 * name through snipText.
 */
function explainKept(v: Updated): string {
  if (!v.kept?.length) return "";
  const shown = (k: KeptKey): string => {
    if (!k.present) return `${k.key} is unset`;
    const val = k.key === "actor_kind" ? oneOf(SAID_BY, k.value) : k.key === "trust" ? oneOf(TRUST, k.value) : k.value === null ? null : snipText(k.value, 80);
    return `${k.key} is ${val || "not a recognised value"}`;
  };
  const trustKept = v.kept.some((k) => k.key === "trust");
  return `\n\nNote: not taken from the patch — ${v.kept.map(shown).join("; ")}. A thought's actor_kind and actor_name are those of the key that wrote its current text (or re-captured it over a capture-only key's), set by the server, and its trust the one that write declared, else the key's kind: at most the key's kind (a key with no kind supports only ingested; the operator classifies keys with set_agent_kind). An edit that leaves the text — letter case and runs of whitespace aside — keeps all three.`
    // How a trust is set, to the caller as it stands (review passes 2-7):
    // one who sent no text is told the way; one whose text counts as the
    // same (088's verdict) that it does; one whose text changed why the word
    // it sent was not taken — no stamp, no kind, above the kind, no word.
    + (!trustKept ? ""
      : v.contentChange === null ? " To set the trust — no higher than your key's kind — send it with a change of the text; your key then becomes the thought's writer, its actor_kind and actor_name."
      : v.sameText !== false ? " The text you sent counts as the same — letter case and runs of whitespace aside — so the thought keeps its trust: change the text to set one, no higher than your key's kind."
      : v.stampGap === "not_object" ? " The thought's metadata is not an object (a raw writer's), so the change of text wrote no stamp."
      : v.stampGap === "no_kind" ? " Your key has no kind: it supports only a declared ingested, so the thought keeps no trust (the operator classifies keys with set_agent_kind)."
      : oneOf(TRUST, v.trustSent) !== null ? " A trust above your key's kind is held to it."
      : typeof v.trustSent === "string" ? ` "${snipText(v.trustSent, 40)}" is not a trust (ingested, agent or operator), so the change of text took your key's own.`
      : " A null or a non-string trust declares nothing, so the change of text took your key's own.")
    // A change of text makes the caller the writer: no capture's label left
    // to reset (review pass 7).
    + (v.sameText === false ? "" : " If a capture-only key captured this text and another key's re-capture settled or moved its label, an operator key's reset_capture_stamp puts it back.");
}

/** The keys a patch named that a NULL metadata dropped, and how they merge. */
function droppedText(v: Updated): string {
  const others = Boolean(v.kept?.length || v.metadataMerged);
  return `${v.metadataMerged ? "trust taken; " : ""}${others ? "the patch's other keys" : "the patch"} not merged: the thought's metadata was SQL NULL, a raw writer's — ${
    v.sameText === false ? `the change of text gave it metadata, so send ${others ? "those keys" : "the patch"} again` : "a change of the text gives it metadata, after which the patch merges"}`;
}

export function renderUpdate(o: Outcome<Updated>): Reply {
  return render(o, (v) => {
    // A support record alone (SMD-3896 PR 2): the thought was not written, so no updated_at is said.
    // Upstream entries alone, or beside a record alone (SMD-3895 PR 2): the thought was not written either.
    if (v.supportOnly || v.upstreamsOnly) {
      return [`Thought ${v.id}${v.byClientKey ? `, named by its client_key ${v.byClientKey}` : ""}: its text and metadata untouched.${v.supportOnly ? ` ${supportLine(v.support, v.upstreams ? "beside" : "alone")}` : ""}`,
        upstreamsLine(v.upstreams, v.supportOnly ? "beside" : "alone")].filter((x) => x !== "").join("\n\n");
    }
    const supported = supportLine(v.support, "edit");
    const what = [
      v.contentChange === "reembedded" ? "content re-embedded" : v.contentChange === "no_vector" ? "content saved without a vector" : null,
      // Of the patch, not the row: a change of text restamps the row even
      // when the patch's stamp keys were not taken (review pass 1 of PR 2).
      v.patchDropped ? null : v.metadataMerged ? "metadata merged" : v.metadataEcho ? "metadata unchanged: it already held what the patch named" : null,
      v.kept?.length ? `${v.kept.map((k) => k.key).join(", ")} not taken` : null,
      // A row whose metadata was SQL NULL (a raw writer's) merges no patch; a
      // change of text writes the stamp over it, a trust the patch declared
      // taken (review pass 6), after which the same keys merge — said last,
      // its clause its own (review pass 7: "cannot merge into" read as never).
      v.patchDropped ? droppedText(v) : null,
      v.supersedes === null ? "supersedes cleared" : v.supersedes !== undefined ? `now supersedes ${v.supersedes}` : null,
      // An edit replaces every chunk, so a failure here leaves the SAME
      // half-contextualized state a capture can, and is worth the same
      // sentence rather than a silent partial rewrite.
      v.contextFailures ? `${v.contextFailures} chunks without context` : null,
      // The grounding (SMD-1733) the edit declared: beside a change, or the restatement alone.
      v.grounding ? groundingClause(v.grounding) : null,
      v.window !== undefined ? editedWindowClause(v.window) : null,
    ].filter(Boolean).join(", ");
    return `Updated ${v.id}${v.byClientKey ? `, named by its client_key ${v.byClientKey}` : ""} (${what}).\nupdated_at: ${v.updatedAt}\nPass that value as if_unchanged_since on your next edit.${explainPair(v)}${explainHeadWindow(v.headWindow)}${explainKept(v)}${
      v.noVectorReason !== undefined
        ? `\n\nNote: saved WITHOUT a vector — ${v.noVectorReason}. It is findable by exact text, and joins semantic search once the egress policy allows the call (a changed policy takes effect when the server restarts): the server then embeds it by itself (SMD-2889).`
        : ""}${supported ? `\n\n${supported}` : ""}${v.upstreams ? `\n\n${upstreamsLine(v.upstreams, "edit")}` : ""}`;
  }, mutationRefusalText, safeUpdate);
}

/**
 * What a successful delete did to the citations that named the thought
 * (migration 042): the active ones it detached — only when asked — and the
 * expired or superseded ones it marked in either mode. Silent when neither.
 */
function explainDetached(r: Deleted): string {
  const parts: string[] = [];
  if (r.detached) parts.push(`${r.detached} citation${r.detached === 1 ? "" : "s"} on other thoughts rested on it and ${r.detached === 1 ? "was" : "were"} detached: each keeps its text and stance and records ${r.id} as its deleted source.`);
  if (r.inactive) parts.push(`${r.inactive} expired or superseded citation${r.inactive === 1 ? "" : "s"} that named it ${r.inactive === 1 ? "was" : "were"} marked with the deletion.`);
  return parts.length ? ` ${parts.join(" ")}` : "";
}

export function renderDelete(o: Outcome<Deleted>): Reply {
  return render(o, (v) => `Deleted ${v.id}${v.byClientKey ? `, named by its client_key ${v.byClientKey}` : ""}. Its previous content is preserved in the audit trail.${explainDetached(v)}`,
    mutationRefusalText, (v) => ({ id: v.id, ...(v.byClientKey ? { byClientKey: v.byClientKey } : {}), detached: v.detached ?? 0, inactive: v.inactive ?? 0 }));
}

/** forget_thought's refusals (139, 144; SMD-1723 PR 2 and 3). CITED is delete_thought's, its way through the forget's. */
function forgetRefusal(r: Refusal): string {
  switch (r.code) {
    case "REFUSED_CONFIRM":
      return `Refused: \`confirm\` must be the \`id\` again, exactly as passed (${r.id}). Forgetting cannot be undone: read the thought first (fetch takes the id), then repeat the call with confirm set to the same id.`;
    case "NOT_FOUND":
      return `No thought with id ${r.id} was ever in the brain's log, nor deleted keeping it as its client_key — or one was, and was forgotten since, which leaves it no key — so there is nothing to forget.`;
    case "FORGOTTEN":
      return `Refused: ${r.id ?? "this thought"} was forgotten already${r.forgottenAt ? ` on ${r.forgottenAt}` : ""}, and nothing of it is left to remove.`;
    case "REPLAYING":
      return `Error: a replay is rebuilding the brain's derived rows, and the forget, which rebuilds them for ${r.id}, did nothing. Retry once the replay is done.`;
    default: return mutationRefusalText(r);
  }
}

/** A count of what one store gave up, in words: the store's key from 139's evidence, with a space for each underscore. */
const removedText = (removed: Record<string, number>): string => {
  const parts = Object.entries(removed).filter(([, n]) => n > 0).map(([k, n]) => `${k.replace(/_/g, " ")} ${n}`);
  return parts.length ? parts.join(", ") : "nothing beyond the row";
};

/**
 * forget_thought's reply (139, 144; SMD-1723 PR 2 and 3): what each store gave up, the other thoughts under the name
 * it could not forget and those it forgot with it, then what the forget could not do mechanically and a person
 * reviews — the thoughts derived from it, the pages, the twins that keep the text, and the copies outside the brain.
 * The values are the database's: ids, counts, and the ingested record's hashed identity.
 */
export function renderForget(o: Outcome<Forgotten, ForgetCode>): Reply {
  return render(o, (v) => {
    const lines = [
      `Forgot ${v.id}${v.byClientKey ? `, named by its client_key ${v.byClientKey}` : v.clientKey ? `, its client_key ${v.clientKey}` : ""} at ${v.forgottenAt}${v.gone ? " (deleted earlier: what it left behind is removed)" : ""}. Its audit events keep who acted and when, without its text; the ledger records the forgetting${v.twins.length ? "" : ", and the same text is refused if captured again"}.`,
      `Removed or redacted, by store: ${removedText(v.removed)}${v.orphanEntities ? `; ${v.orphanEntities} entit${v.orphanEntities === 1 ? "y" : "ies"} left with no mention` : ""}.`,
    ];
    if (v.notForgotten?.length) lines.push(`Not forgotten — the same thought under that name, still holding its text here: ${v.notForgotten.map((m) => `${m.id} (${m.code}${m.errno ? ` ${m.errno}` : ""})`).join(", ")}. Call forget_thought with the same id again${v.notForgotten.some((m) => m.code === "REPLAYING") ? " once the replay is done" : ""}${v.notForgotten.some((m) => m.code === "CITED") ? ", with detach_citations true for one CITED (another thought cites it)" : ""}: what is forgotten is not repeated.`);
    if (v.alsoForgotten?.length) lines.push(`Also forgotten here, the same thought under that name (a copy deleted before, or one keeping it as its client_key): ${v.alsoForgotten.join(", ")}.`);
    if (v.source) lines.push(`The record it was ingested as (${snipText(v.source.system, 40)}) is left out of every sync, until an operator reinstates it.`);
    if (v.irreproducible.length) lines.push(`Derived from it, for you to review — their prose may have absorbed its text: ${v.irreproducible.join(", ")}.`);
    if (v.supportDependents.length) lines.push(`Resting on it by a support record, for you to review — each record still names it, read as forgotten, so any set it was in no longer stands: ${v.supportDependents.join(", ")}.`);
    if (v.pages.length) lines.push(`Pages to review — an earlier render may hold its text: ${v.pages.join(", ")}.`);
    if (v.twins.length) lines.push(`Standing thoughts that keep the same text (not forgotten), so a capture of it lands on them rather than being refused: ${v.twins.join(", ")}.`);
    if (v.outside.length) lines.push(`Outside the brain's reach: ${v.outside.join("; ")}.`);
    return lines.join("\n");
  }, forgetRefusal, (v) => ({
    id: v.id, ...(v.byClientKey ? { byClientKey: v.byClientKey } : {}), ...(v.clientKey ? { clientKey: v.clientKey } : {}), forgottenAt: v.forgottenAt, gone: v.gone, orphanEntities: v.orphanEntities,
    ...(v.alsoForgotten?.length ? { alsoForgottenIds: v.alsoForgotten } : {}),
    ...(v.notForgotten?.length ? { notForgotten: v.notForgotten.map((m) => ({ id: m.id, code: m.code })) } : {}),
    // REST's arrays renamed, the guard holding a key ending in Ids to uuids.
    removed: v.removed, irreproducibleIds: v.irreproducible, supportDependentIds: v.supportDependents, pageIds: v.pages, twinIds: v.twins, itemIds: v.itemIds, proposalIds: v.proposalIds,
    ...(v.source ? { source: { system: v.source.system, identitySha256: v.source.identitySha256 } } : {}),
  }));
}

/**
 * A row's three stamp keys as one phrase: name, kind and trust, a key it
 * lacks said so. The row's metadata is a raw writer's to plant, so the kind
 * and the trust are held to their word lists, as every reply holds them
 * (review pass 1), and the name goes through snipText.
 */
const stampText = (s: ActorStamp): string =>
  `${s.actorName !== null ? snipText(s.actorName, 80) : "no key"} — kind ${oneOf(SAID_BY, s.actorKind) ?? "not classified"}, trust ${oneOf(TRUST, s.trust) ?? "none"}`;

/**
 * reset_capture_stamp's reply (086, SMD-2744): what the reset cleared and the
 * label it left, then the step it exists for — the caller's re-capture, which
 * the next key to land would otherwise be weighed in place of. Both outcomes
 * of that re-capture are named, and the text it must carry: fetch shows an
 * outside text under the notice line, and a re-capture of that line and the
 * text is a new thought, not this one (walkthrough, review pass 1).
 */
export function renderResetCaptureStamp(o: Outcome<StampReset, StampResetCode>): Reply {
  return render(o, (v) => {
    if (!v.reset) return `Nothing to reset on ${v.id}: no re-capture has settled or moved its label since its capture or its last reset (a re-capture is weighed only while the text is the one captured). Its label: ${stampText(v.stamp)}.`;
    // The caller's own move or keep said so (review pass 3: a client cannot
    // tell its own key's name from another's).
    const mine = (n: string) => n.trim() === v.caller.trim();
    const whose = (n: string) => (mine(n) ? `yours (${snipText(n, 80)})` : snipText(n, 80));
    const mover = v.movedBy === null ? "a" : mine(v.movedBy) ? `your key's (${snipText(v.movedBy, 80)})` : `${snipText(v.movedBy, 80)}'s`;
    const what = [
      v.restored ? `the label ${mover} re-capture moved is back to the capture-only key's` : null,
      v.declines ? `${v.declines} decline${v.declines === 1 ? "" : "s"}${v.declinedBy.length ? ` (by ${v.declinedBy.map(whose).join(", ")})` : ""} no longer count${v.declines === 1 ? "s" : ""}` : null,
    ].filter(Boolean).join(", and ");
    const keptByCaller = v.declinedBy.some(mine);
    // The ways on, by the trust the row is left at: 085 moves the label only
    // to a classified re-capture whose trust ranks strictly above it, and
    // records any other as a decline that settles the row against every
    // other key — the same key's own later re-capture is still weighed
    // (review passes 2 and 3: one wording for every label was false at the
    // ends of the ladder, and "settled" overclaimed for the operator's own).
    const trust = oneOf(TRUST, v.stamp.trust);
    const head = `Reset ${v.id}: ${what}. Its label: ${stampText(v.stamp)}.`;
    if (trust === "operator")
      return `${head}\nNo re-capture can move this label: no key's trust outranks operator. A text edit (update_thought) is what stamps the thought as yours.`;
    const ways = trust === null
      ? ["- the label has no trust, so a re-capture by any classified key moves it: plainly, to your key at trust operator;",
         "- with trust \"ingested\": to your key at trust ingested, kept outside text. Either settles the row."]
      : [`- plainly: the label moves to your key at trust operator${trust === "ingested" ? " — the outside-text notice goes, and min_trust searches include it" : ""}.`,
         trust === "ingested"
           ? "- with trust \"ingested\": the label stays as it is, outside text, and the row is settled against every other key — the way to keep outside text another key lifted labelled as outside text (your own key's later plain re-capture still moves it)."
           : `- with trust "ingested": the label stays at ${trust} and the row is settled against every other key (it does not mark the text as outside text; your own key's later plain re-capture still moves it).`];
    // fetch shows an ingested row under the outside-text notice, which is not
    // the stored text; other rows it shows as stored.
    const asStored = trust === "ingested"
      ? "exactly as stored — fetch shows this outside text under a notice line that is not part of it (REST GET /v1/thoughts/{id} gives the content alone)"
      : "exactly as stored (fetch's text)";
    return `${head}\n`
      + (keptByCaller ? "This undid your own key's keep: re-capture with trust \"ingested\" to keep it again.\n" : "")
      + `Re-capture the text with your key now, ${asStored}:\n${ways.join("\n")}\n`
      + "Until you do, the next classified key that can read to re-capture it is the one weighed. fetch's label, or thought_changes, shows which way it went.";
  }, (r) => {
    switch (r.code) {
      case "REFUSED_NOT_OPERATOR": return notOperatorText(r, "Refused: only a key the operator classified `operator` may reset a label, and not a capture-only key.");
      case "REFUSED_NOT_CAPTURE_STAMP": return `Refused: ${r.id}'s label is not one a reset can put back — a capture-only key did not capture it (or captured it before the server marked such captures), or its text was changed since. Its label is its writer's: a text edit restamps it.`;
      default: return mutationRefusalText(r);
    }
  }, (v) => ({ id: v.id, reset: v.reset, restored: v.restored, declines: v.declines, actorKind: oneOf(SAID_BY, v.stamp.actorKind), trust: oneOf(TRUST, v.stamp.trust) }));
}

/**
 * An operator-only call refused (086's reset, 132's weights): what the key is, and the fix that fits it (review pass
 * 2): an unclassified key may be the operator's, and its line is given; a key classified otherwise is someone else's,
 * and classifying it operator would raise the trust of everything it writes.
 */
function notOperatorText(r: Extract<Refusal, { code: "REFUSED_NOT_OPERATOR" }>, lead: string): string {
  const key = snipText(r.key, 80);
  if (r.kind === "capture-only") return `${lead} This key, ${key}, is capture-only.`;
  // The line only for a name set_agent_kind takes as written — no
  // control character, nothing it trims — or the line would classify
  // another label (review pass 3: a mangled name created an operator row).
  const exact = /^[^\u0000-\u001f\u007f\s](?:[^\u0000-\u001f\u007f]*[^\u0000-\u001f\u007f\s])?$/.test(r.key);
  if (r.kind === null) return `${lead} This key, ${key}, is unclassified. If it is the operator's own, classify it${exact ? `: SELECT set_agent_kind('${r.key.replace(/'/g, "''")}', 'operator')` : " with set_agent_kind and the key's exact name"} (db/README.md).`;
  return `${lead} This key, ${key}, is classified ${oneOf(SAID_BY, r.kind) ?? "otherwise"}: use the operator's own key — classifying this one operator would raise the trust of everything it writes.`;
}

/**
 * The operator's priority weights (SMD-4193 PR 2, migration 132): what every read now takes as its defaults, and what
 * it replaced. A call's own weights still override them by name.
 */
export function renderSetPriorityWeights(o: Outcome<WeightsSet, WeightsSetCode>): Reply {
  return render(o, (v) => {
    const now = v.weights ? `${weightsText(v.weights)}, the rest built in` : "the built-in weights";
    if (!v.changed) return `Unchanged: every read already takes ${now} as its defaults${v.weights && v.setAt ? ` (set ${v.setAt}${v.setBy ? ` by ${snipText(v.setBy, 80)}` : ""})` : ""}. Nothing was written.`;
    const before = v.previous ? `${weightsText(v.previous)}, the rest built in` : "the built-in weights";
    return `${v.weights ? "Set" : "Cleared"} the operator's priority weights: every read now takes ${now} as its defaults, and a call's own weights still override them by name. Before: ${before}.`
      + (v.weights ? " A weight may make a term cross a level for every reader. brain_info shows the setting; {} clears it." : "");
  }, (r) => r.code === "REFUSED_NOT_OPERATOR" && r.unidentified
      ? `Refused: only a key the operator classified \`operator\` may set the priority weights, known by its agent id, and this call (${snipText(r.key, 80)}) reached the brain with none; call with the operator's own key.`
    : r.code === "REFUSED_NOT_OPERATOR" ? notOperatorText(r, "Refused: only a key the operator classified `operator` may set the priority weights.")
    : r.code === "PRIORITY_UNATTRIBUTED"
      ? `Refused: the operator's key is known by its agent id, which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
    : r.code === "REFUSED_WEIGHTS" ? weightsRefusal(r)
    : unknownRefusal(r),
  (v) => ({ changed: v.changed, weights: v.weights, previous: v.previous, setAt: v.setAt, setBy: v.setBy }));
}

// ── The claim rule's reference (SMD-5061) ────────────────────────────────────
// The claim rule's full text is docs/work-claims.md, a section for each reply code and for each case a reply calls
// for. A claim tool's refusal, and a reply that calls for one of those cases, names its section last, after all its
// own words, a reply that calls for two naming both together (okPointers): a session meets the handling where it meets
// the case. Last, so the session hook's patterns, which read a reply from its start, read it as before.

/** The pointer to the reference's section `section`: a reply code, or a case's heading. */
export const claimRulesPointer = (section: string) => ` (claim rules: docs/work-claims.md, "${section}")`;
/** A claim tool's refusal in its own words, then the pointer to its code's section. */
const claimRefusal = (words: (r: Refusal) => string) => (r: Refusal) => `${words(r)}${claimRulesPointer(r.code)}`;

// ── set_work_claim_cap (SMD-3606 PR 1b, migration 140) ───────────────────────
export function renderSetWorkClaimCap(o: Outcome<CapSet, CapSetCode>): Reply {
  return render(o, (v) => {
    const now = v.cap === null ? "the built-in cap (50)" : `${v.cap}`;
    if (!v.changed) return `Unchanged: the per-holder cap on live work claims is already ${now}${v.cap !== null && v.setAt ? ` (set ${v.setAt}${v.setBy ? ` by ${snipText(v.setBy, 80)}` : ""})` : ""}. Nothing was written.`;
    const before = v.previous === null ? "the built-in cap (50)" : `${v.previous}`;
    return `${v.cap === null ? "Cleared" : "Set"} the per-holder cap on live work claims to ${now}: a new claim past it is refused CLAIM_LIMIT, a renewal of the holder's own never. Before: ${before}. brain_info shows the setting; null clears it.`;
  }, claimRefusal((r) => r.code === "REFUSED_NOT_OPERATOR" && r.unidentified
      ? `Refused: only a key the operator classified \`operator\` may set the work-claim cap, known by its agent id, and this call (${snipText(r.key, 80)}) reached the brain with none; call with the operator's own key.`
    : r.code === "REFUSED_NOT_OPERATOR" ? notOperatorText(r, "Refused: only a key the operator classified `operator` may set the work-claim cap.")
    : r.code === "CLAIM_CAP_UNATTRIBUTED"
      ? `Refused: the operator's key is known by its agent id, which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
    : unknownRefusal(r)),
  (v) => ({ changed: v.changed, cap: v.cap, previous: v.previous, setAt: v.setAt, setBy: v.setBy }));
}

/** set_work_claim_cap's fault: a database before 140 has no such function, or the server's role lacks the grant. */
export const setCapHint = (msg: string): string =>
  /set_work_claim_cap/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 140 (db/migrations/140_work_claim_cap.sql) is not applied"
    : /permission denied for table work_claim_cap_settings/i.test(msg)
    ? " — the server's role needs the claims group's grants on work_claim_cap_settings (migration 140; db/README.md, Grants for a capturing role; migrate.ts --grant issues them)"
    : "";

// ── release_holder_claims (SMD-3606 PR 3, migration 145) ─────────────────────
export function renderReleaseHolderClaims(o: Outcome<HolderRelease, HolderReleaseCode>): Reply {
  return render(o, (v) => {
    const who = snipText(v.holder, 80);
    if (v.released === 0) return `No live claims held by ${who}; nothing was released.`;
    const tickets = new Set(v.claims.map((c) => c.issue)).size;
    return `Released ${v.released} live claim${v.released === 1 ? "" : "s"} held by ${who}${tickets > 1 ? ` across ${tickets} tickets` : ""}, ${v.released === 1 ? "with the reason" : "each with the reason"}. The rows stay as history; list_claims and the per-holder cap no longer count them.`;
  }, claimRefusal((r) => r.code === "REFUSED_NOT_OPERATOR" && r.unidentified
      ? `Refused: only a key the operator classified \`operator\` may release a holder's claims, known by its agent id, and this call (${snipText(r.key, 80)}) reached the brain with none; call with the operator's own key.`
    : r.code === "REFUSED_NOT_OPERATOR" ? notOperatorText(r, "Refused: only a key the operator classified `operator` may release a holder's claims.")
    : r.code === "RELEASE_HOLDER_UNATTRIBUTED"
      ? `Refused: the operator's key is known by its agent id, which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
    : unknownRefusal(r)),
  (v) => ({ holder: v.holder, released: v.released, claims: v.claims }));
}

// ── set_subject_repo (SMD-3887 PR 3b-2, migrations 153 and 155) ──────────────
export function renderSetSubjectRepo(o: Outcome<SubjectRepoSet, SubjectRepoSetCode>): Reply {
  return render(o, (v) => {
    // A value 153's rule refuses (a raw write's) is quoted, cut, as brain_info's row quotes it (review pass 1 of 3b-2).
    const repoText = (r: string) => (subjectRepoValid(r) ? r : JSON.stringify(snipText(r, 160)));
    const name = (r: string | null) => (r === null ? "none (keys stay bare)" : repoText(r));
    // remap_previous moves the keys scoped to the repository a setting replaces (155): the one standing replaces none,
    // nor does a first setting or one after a clear, and a refused value has no key scoped to it. None of the three
    // moves a key scoped to an earlier repository, though bare keys may have moved (review passes 2 and 3 of 3b-2).
    const noRemap = !v.remapSkipped ? ""
      : ` remap_previous moved no key scoped to an earlier repository: ${v.remapSkipped === "standing" ? "the repository given is the one standing, so it replaced none" : v.remapSkipped === "none_before" ? "no repository stood before this one, after a clear or before any setting" : "the value it replaced is one 153's rule refuses, so no key was scoped to it"}. Keys scoped to an earlier repository move when that one is set again and then replaced with remap_previous.`;
    if (!v.changed && v.mapped + v.closedAlone + v.unscopable + v.remapped === 0) {
      return `Unchanged: the subject-key repository is already ${name(v.repo)}${v.repo !== null && v.setAt ? ` (set ${v.setAt}${v.setBy ? ` by ${snipText(v.setBy, 80)}` : ""})` : ""}, and no key needed moving. Nothing was written.${noRemap}`;
    }
    // 155's counts: `mapped` every key moved to a twin written for it and `closedAlone` every one closed beside a twin
    // that stood, a remap's among both; `remapped` how many of those were scoped to the previous repository.
    // The remap's share and the keys and thoughts follow the keys that moved; the ones left bare stand apart (review
    // pass 3 of 3b-2: after them, the counts read as theirs).
    const moved = [
      v.mapped ? `${v.mapped} key${v.mapped === 1 ? "" : "s"} moved to ${v.mapped === 1 ? "its" : "their"} scoped twin${v.mapped === 1 ? "" : "s"}` : "",
      v.closedAlone ? `${v.closedAlone} closed beside a scoped twin that stood already` : "",
    ].filter(Boolean);
    const from = v.remapped ? `, ${v.remapped} of those moved from ${v.previous === null ? "the previous repository" : repoText(v.previous)}'s scope` : "";
    const among = ` (${v.keys} key${v.keys === 1 ? "" : "s"} on ${v.thoughts} thought${v.thoughts === 1 ? "" : "s"})`;
    const bare = v.unscopable ? `${v.unscopable} too long once scoped, left bare` : "";
    const parts = [moved.length ? `${moved.join("; ")}${from}${among}` : "", bare].filter(Boolean);
    const what = parts.length ? `: ${parts.join("; ")}` : "; no key needed moving";
    const head = !v.changed ? `The subject-key repository stays ${name(v.repo)}`
      : v.repo === null ? `Cleared the subject-key repository (it was ${name(v.previous)}): keys written from now stay bare, and those scoped stay as they are`
      : `Set the subject-key repository to ${repoText(v.repo)} (before: ${name(v.previous)})`;
    return `${head}${what}.${v.repo === null ? "" : " A pull request's key takes the repository its own GitHub link names first."} brain_info shows the setting; null clears it.${noRemap}`;
  }, (r) => r.code === "REFUSED_NOT_OPERATOR" && r.unidentified
      ? `Refused: only a key the operator classified \`operator\` may set the subject-key repository, known by its agent id, and this call (${snipText(r.key, 80)}) reached the brain with none; call with the operator's own key.`
    : r.code === "REFUSED_NOT_OPERATOR" ? notOperatorText(r, "Refused: only a key the operator classified `operator` may set the subject-key repository.")
    : r.code === "SUBJECT_REPO_UNATTRIBUTED"
      ? `Refused: the operator's key is known by its agent id, which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
    : r.code === "SUBJECT_REPO_TOO_MANY_KEYS"
      // 155's two bounds (review pass 1 of 3b-2): the keys alone against the cap, or the keys and their targets, a
      // thread lock apiece, against twice it.
      ? (r.targets === null
        ? `Refused: the mapping would move at least ${r.keys} distinct pr: and version: keys in one transaction, past the ${r.max} keys one mapping takes; nothing is set. Mapping in batches is SMD-4559.`
        : `Refused: the mapping would move ${r.keys} distinct pr: and version: keys to ${r.targets} targets in one transaction, ${r.keys + r.targets} thread locks held to its commit, past the ${2 * r.max} (two for each of ${r.max} keys) one mapping takes; nothing is set. Mapping in batches is SMD-4559.`)
    : r.code === "REFUSED_SUBJECT_REPO_INPUT"
      ? "Refused: remap_previous moves the keys scoped to the previous repository to the new one, so it needs a repository; a clear leaves scoped keys as they are."
    : unknownRefusal(r),
  (v) => ({ changed: v.changed, repo: v.repo, previous: v.previous, setAt: v.setAt, setBy: v.setBy, mapped: v.mapped, closedAlone: v.closedAlone,
            unscopable: v.unscopable, remapped: v.remapped, keys: v.keys, thoughts: v.thoughts, ...(v.remapSkipped ? { remapSkipped: v.remapSkipped } : {}) }));
}

/** set_subject_repo's fault: a database before 153 has no such function, one before 155 no link rule, or the server's role lacks the grant. */
export const setSubjectRepoHint = (msg: string): string =>
  /set_subject_repo/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migrations 153 and 155 (db/migrations/153_subject_repo_scope.sql, 155_subject_key_links.sql) are not applied"
    : /ob1_subject_linked_key is not applied/.test(msg)
    ? " — apply db/migrations/155_subject_key_links.sql"
    : /permission denied for (table|function) /i.test(msg)
    ? " — the server's role needs the structure group's grants (subject_repo_settings, thought_facets and the lineage a mapping writes; db/README.md, Grants for a capturing role; migrate.ts --grant issues them)"
    : "";

// ── end_listen_streams (SMD-4493 PRs 3a and 3b, migration 160) ───────────────
export function renderEndListenStreams(o: Outcome<ListenEndOrdered, ListenEndCode>): Reply {
  return render(o, (v) =>
    // The name whole and as JSON writes it: in quotes, with a quote, a backslash and the C0 control characters
    // escaped. White space and case count in it, and a snip would hide a space typed by mistake (512 characters at
    // most, by the schema). A zero-width character is not escaped, and stays unseen here.
    `Ordered (order ${v.order.id}): the listen streams held under ${JSON.stringify(v.order.name)} that were opened before this order. The MCP server ends those streams at its next pass, within about a minute. The order was made; what it ends is the MCP server's to say, in its log, a \`listen_end\` line whose \`end\` is \`ordered\` for each stream. A name that holds no stream ends none, and an order the server cannot read waits for the pass that reads it. Each live client of that caller opens its stream again, and one that reopens five times in an hour may wait about six hours for a new list of tools, so the next order on this name is refused until ${v.againAt}.`,
  (r) => r.code === "REFUSED_NOT_OPERATOR" && r.unidentified
      ? `Refused: only a key the operator classified \`operator\` may order a caller's listen streams ended, known by its agent id, and this call (${snipText(r.key, 80)}) reached the brain with none; call with the operator's own key.`
    : r.code === "REFUSED_NOT_OPERATOR" ? notOperatorText(r, "Refused: only a key the operator classified `operator` may order a caller's listen streams ended.")
    : r.code === "LISTEN_ORDER_UNATTRIBUTED"
      ? `Refused: the operator's key is known by its agent id, which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}. Until it does, the lever is restarting the MCP server.`
    : r.code === "LISTEN_ORDER_TOO_SOON"
      ? `Refused: an order on this name (${r.orderId}) was made at ${r.orderedAt}, and the least time between two is ${r.leastSeconds} seconds, since each order has every live client of the caller open its stream again. The next may be made after ${r.againAt}.`
    : unknownRefusal(r),
  // The order's id, its caller and its maker by name, and its time: the reason is its maker's own sentence, and stays out of the value.
  (v) => ({ order: { id: v.order.id, caller: v.order.name, orderedBy: v.order.orderedBy, orderedAt: v.order.orderedAt }, leastSeconds: v.leastSeconds, againAt: v.againAt }));
}

/** end_listen_streams' fault: a database before 160 has neither the function nor its table, and a role without the server group's grant cannot write the order. */
export const endListenStreamsHint = (msg: string): string =>
  /order_listen_streams_end|listen_stream_orders/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 160 (db/migrations/160_listen_stream_orders.sql) is not applied"
    : /permission denied for (table listen_stream_orders|function order_listen_streams_end)/i.test(msg)
    ? " — the server's role needs the server group's grant on listen_stream_orders (db/README.md, Grants for a capturing role; migrate.ts --grant issues it)"
    : "";

/** release_holder_claims' fault: a database before 145 has no such function. */
export const releaseHolderHint = (msg: string): string =>
  /release_holder_claims/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 145 (db/migrations/145_release_holder_claims.sql) is not applied"
    : "";

/** set_priority_weights' fault: a database before 132 has no such function. */
export const setWeightsHint = (msg: string): string =>
  /set_priority_weights/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 132 (db/migrations/132_priority_weight_setting.sql) is not applied"
    : /permission denied for table priority_weight_settings/i.test(msg)
    ? " — the server's role needs the priority group's grants on priority_weight_settings (migration 132; db/README.md, Grants for a capturing role; migrate.ts --grant issues them)"
    : "";

/**
 * The fault every ranked priority read gives while the operator's stored weights are refused (migration 132): a later
 * migration narrowed a range under them, or a raw write. The read fails rather than order by weights the operator did
 * not choose; this says how to mend it.
 */
export const weightSettingHint = (msg: string): string =>
  /the operator's priority weights \(set .*\) are refused/.test(msg)
    ? " — an operator key sets them again, or clears them with {}, through set_priority_weights (REST POST /v1/priority-weights); brain_info shows the setting"
    : /permission denied for table priority_weight_settings/i.test(msg)
    ? " — every effective priority takes the operator's weights from priority_weight_settings (migration 132), and the server's role needs the priority group's grants on it (db/README.md, Grants for a capturing role; migrate.ts --grant issues them)"
    : "";

/** reset_capture_stamp's fault: a database before 086 has no such function. */
export const resetHint = (msg: string): string =>
  /ob1_reset_capture_stamp/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 086 (db/migrations/086_capture_stamp_reset.sql) is not applied"
    : "";

/**
 * forget_thought's fault (SMD-1723 PR 2): a role without EXECUTE on the function (144 revoked it from PUBLIC), or a
 * brain before 139, named with the step that mends it.
 */
export const forgetHint = (msg: string): string =>
  /permission denied for function forget_thought/i.test(msg)
    ? " — the server's database role needs EXECUTE on forget_thought (migration 144), the server group's: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups server"
    : /forget_thought/.test(msg) && /does not exist|could not find/i.test(msg)
      ? " — migration 139 (db/migrations/139_forget_thought.sql) is not applied"
      : /permission denied for (table|relation|sequence)/i.test(msg)
        ? " — forget_thought ran as the server's database role, which holds no privilege on that store: apply migration 144 (db/migrations/144_forget_thought_definer.sql), which makes it run as its owner"
        : "";

// ── append_thought_evidence (SMD-2690 PR 3b) ─────────────────────────────────

/**
 * append_thought_evidence's reply: the entry added, or found there already,
 * and the list's length — the thought by its id, lower-case as the brain
 * writes it, and the client_key that named it. A refusal names what holds the
 * list and what to do; a busy thought is other writers' edits in the way of
 * each of the append's reads, never the caller's old read, and retryable.
 */
export function renderAppendThoughtEvidence(o: Outcome<EvidenceAppended, EvidenceCode>): Reply {
  return render(o, (v) => {
    const named = v.byClientKey ? `${v.id} (client_key ${v.byClientKey})` : v.id;
    const count = `${v.evidenceCount} evidence entr${v.evidenceCount === 1 ? "y" : "ies"}`;
    return v.action === "appended"
      ? `Appended the evidence to ${named}: it holds ${count}.`
      : `${named} already holds that evidence (the same source label and excerpt): nothing written. It holds ${count}.`;
  }, (r) => {
    switch (r.code) {
      case "THOUGHT_EVIDENCE_BUSY":
        return `Not yet: ${r.id} was edited by another write each of the ${EVIDENCE_LIMITS.tries} times the append read it. Retry in a moment: an entry already added is not added twice.`;
      case "REFUSED_THOUGHT_EVIDENCE":
        switch (r.problem) {
          case "full": return `Refused: ${r.id} already holds ${r.count ?? EVIDENCE_LIMITS.entries} evidence entries, the most a thought keeps (${EVIDENCE_LIMITS.entries}). Its text is supported already; a write key may prune metadata.evidence with update_thought.`;
          case "not_list": return `Refused: ${r.id}'s metadata.evidence is not a list, so no entry can join it. Another writer set it; update_thought's metadata_patch can set it to a list (or null) first.`;
          case "metadata_not_object": return `Refused: ${r.id}'s metadata is not an object (a raw writer's), so it holds no evidence list.`;
          case "unstamped": return `Refused: ${r.id} has neither an updated_at nor a created_at (a raw writer's row), so an append could not be checked against another at the same moment. An update_thought that changes it stamps it; then append again.`;
        }
      // falls through: a problem this server does not know is said as an edit's refusal
      default: return mutationRefusalText(r);
    }
  }, (v) => ({ id: v.id, ...(v.byClientKey ? { byClientKey: v.byClientKey } : {}), action: v.action, evidenceCount: v.evidenceCount, ...(v.updatedAt ? { updatedAt: v.updatedAt } : {}) }));
}

// ── record_thought_mentions (SMD-3339 PR 2, migration 162) ───────────────────

/**
 * record_thought_mentions' reply: what the statement moved under its source's key, and what stands there after; the
 * entity gate's share, another source's rows that stand, the entities created and pruned, the re-extraction a
 * withdrawal asks for, and the audit event. The thought by its id, and the client_key that named it.
 */
export function renderRecordThoughtMentions(o: Outcome<MentionsRecorded, MentionsCode>): Reply {
  return render(o, (v) => {
    const named = v.byClientKey ? `${v.id} (client_key ${v.byClientKey})` : v.id;
    const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
    const standing = `${n(v.mentions, "mention stands", "mentions stand")} under ${v.key}`;
    const held = v.heldElsewhere ? ` ${n(v.heldElsewhere, "entity it names is held by another source's mention, which stands", "entities it names are held by other sources' mentions, which stand")}.` : "";
    const gate = v.refused || v.retyped
      ? ` The entity gate ${[v.refused ? `refused ${n(v.refused, "name", "names")} (not recorded)` : "", v.retyped ? `retyped ${n(v.retyped, "name", "names")}` : ""].filter(Boolean).join(" and ")}.`
      : "";
    // No event: nothing under the key moved — a repeat, or a first statement whose names all stand elsewhere, were
    // refused by the gate, or were none (review pass 1: "already holds that statement" was false for those).
    if (v.event === null) return `Unchanged: the call added, withdrew and re-stated no mention of ${named} under ${v.key}, where ${n(v.mentions, "mention stands", "mentions stand")}. Nothing was written.${held}${gate}`;
    const moved = [
      v.added ? `${v.added} added${v.tookOver ? ` (${v.tookOver} taking over the extraction's ${v.tookOver === 1 ? "mention" : "mentions"})` : ""}` : "",
      v.removed ? `${v.removed} withdrawn` : "",
      v.changed ? `${v.changed} re-stated with another role or confidence` : "",
    ].filter(Boolean).join(", ");
    const created = v.newEntities ? ` ${n(v.newEntities, "entity was", "entities were")} new to the brain.` : "";
    const pruned = v.prunedEntities ? ` ${n(v.prunedEntities, "entity", "entities")} no thought mentions any longer ${v.prunedEntities === 1 ? "was" : "were"} removed.` : "";
    const back = v.requeued ? " The thought went back for re-extraction, since the extraction may have named what was withdrawn." : "";
    return `Recorded ${v.source}'s mentions of ${named}: ${moved}; ${standing}.${held}${gate}${created}${pruned}${back} The audit trail holds the change as event ${v.event} (thought_changes lists it).`;
  }, (r) => {
    switch (r.code) {
      case "REFUSED_MENTION":
        return `Refused: mention ${r.index} (counting from 0) has a name the brain's entity rule reduces to nothing (spaces, and the punctuation it ignores, such as -- or ...), which names no entity. Nothing was written: drop that mention, or give it a name with more than spaces and punctuation.`;
      case "THOUGHT_MENTIONS_BUSY":
        return `Not yet: another write held ${r.id}, an entity the statement names, or the brain's supersession lock (a forget, delete or acceptance anywhere on the brain, or another statement of mentions) past the statement's wait, or it deadlocked with another write, so nothing was written. Retry in a moment: the same statement records once.`;
      default: return mutationRefusalText(r);
    }
  }, (v) => ({
    id: v.id, ...(v.byClientKey ? { byClientKey: v.byClientKey } : {}), source: v.source, added: v.added, removed: v.removed, changed: v.changed,
    mentions: v.mentions, heldElsewhere: v.heldElsewhere, tookOver: v.tookOver, newEntities: v.newEntities, refused: v.refused, retyped: v.retyped,
    prunedEntities: v.prunedEntities, requeued: v.requeued, eventId: v.event,
  }));
}

/** record_thought_mentions' fault: a database before 162 has no such function, or the server's role lacks the grants it writes with. */
export const recordMentionsHint = (msg: string): string =>
  /record_thought_mentions/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 162 (db/migrations/162_thought_mentions.sql) is not applied"
    // A withdrawal's re-queue on a role holding the claims' UPDATE without their SELECT: 162's guard asks for the
    // UPDATE alone (SMD-5196), so the hint names the SELECT, not a group (review pass 4).
    : /permission denied for table thought_work_claims/i.test(msg)
    ? " — a withdrawal's re-queue reads the claim, and the server's role holds UPDATE on thought_work_claims without SELECT, which 162's guard does not ask for (SMD-5196): GRANT SELECT ON thought_work_claims TO <role>;"
    : /permission denied for (table|relation|sequence|function) /i.test(msg)
    ? " — the function runs as the server's database role, which needs the capture and extraction groups' grants (the thought, its audit and the entity tables): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture,extraction"
    : "";

// ── review_supersession_proposal (SMD-3338) ──────────────────────────────────

/** What a decided row that names nobody says, in every listing and reply. The proposals' listing adds a second cause to it. */
const NO_ACTOR = "not recorded — no actor named the decision";
/**
 * Why a proposal's listed decision names a key with no agent (reviewerText), and the CLI's decision of a part
 * (db/consolidate.ts --accept-part, whose row says no more): the one sentence of it, the replies' (SMD-4825: the CLI
 * held its own, "run with no key, or a key that did not resolve").
 */
export const NO_AGENT_CAUSE = "run with no key — the CLI's or a worker's — or a key that did not resolve";
/** The listing's word for a brain short of 114: its decided rows record no reviewer (SMD-2608). */
export const REVIEWERS_UNREAD = "Who decided each row is not shown: this brain is short of migration 114 (cd db && bun migrate.ts --url <url>).";

/**
 * A recorded name as a line prints it: on one line and cut at 80 characters, or "" for a name that shows nothing,
 * which names nobody: white space, controls, zero-width characters or direction marks alone. The question is
 * one-line.ts's visibleIn, asked of the name as the row holds it, so every reader of who decided answers alike:
 * the listing's row (part-listing.ts's normalisePart), the proposals' value (proposal-review.ts's listedReviewer,
 * which store-sql.ts and db/consolidate.ts --list read), the sentence below, which --list prints since SMD-4825 in
 * place of a sentence of its own (SMD-4446 PR 3a-1, review pass 6: after pass 5 these were three rules, the
 * sentence below asking whether the cleaned name was empty and the proposals' value whether the raw one was), and
 * the validity read's review line (reviewRecordLine; review pass 7: a fifth reader, which asked the raw name).
 * The name is asked whole and not what is kept of it: a name whose first 80 characters show nothing and a later
 * one something is somebody's to the row, and prints as its cut.
 */
export const nameShown = (name: string | null | undefined): string => (name && visibleIn(name) ? snipText(name, 80) : "");

/**
 * Who the row records as deciding it (114, SMD-2608): the key's name and its
 * kind — the kind it had when it decided, else the registry's now, said so —
 * a decision with no agent id said so, none recorded said so. The name
 * through the replies' cleaner, on one line; yours said so.
 */
export function reviewerText(r: Reviewer | ListedReviewer | null, caller?: string, of: "proposal" | "part" = "proposal"): string {
  // Two readers (PR 2 review pass 2): the decision's reply, which passes its caller — a decision through this server,
  // always under a key's name — and the listing, which reaches rows the CLI and the workers decided and rows from
  // before 114, and passes none. Each says what can be true of its own rows. And a third since the settled parts'
  // listing (`of`): no part predates 114, and no worker decides one (the CLI does since SMD-4446 PR 3b-3, under the
  // run's name or its key's).
  const decision = caller !== undefined;
  // The listing's reviewer says whether an agent was recorded, not which (review pass 3).
  const id = r && "agentId" in r ? r.agentId : null;
  const agent = r ? ("agentRecorded" in r ? r.agentRecorded : id !== null) : false;
  // The name as it is printed, and none where it shows nothing (nameShown). It is asked whole, as the row holds it:
  // PR 3a-1's review pass 6, which gave every reader of who decided the one question. This cut's passes had each
  // moved this line's own: the cleaned name (review pass 3: the raw name was tested, so a row of white space with no
  // agent read "an agent with no name", where the GUI's settled parts page says no actor was recorded); a name
  // nobody can see (review pass 4: a zero-width space or a soft hyphen alone was a name of nothing here); and what
  // is kept of it after the cut (review pass 5: a name of 81 or more unseen characters was printed as a name of
  // "…"). That last parted this line from the row for a name whose first 80 characters show nothing and a later
  // one something: the row called it a reviewer and the line nobody. Whole, it is somebody's to both, and prints
  // as its cut.
  const said = nameShown(r?.name);
  // What a row that names nobody can be is the row's to say, not the listing's (review pass 5: one flag for the
  // listing chose the sentence; PR 3a-1's review pass 6 took the sentence down to its own cut). Nothing recorded:
  // in the proposals' listing the row may be from before 114 and have written no pointer. A name recorded that shows
  // nothing, with no agent: the row carries a name, so that cause cannot hold, and the sentence said it might. Two
  // things write the column. 114's trigger does at a decision; and 114's backfill gives a row decided before 114 the
  // name its decision's audit row carries, reading only rows whose decision wrote a pointer. So a row that carries a
  // name can be from before 114, and cannot be one that wrote no pointer (review pass 6: the reason given here was
  // that 114's own trigger wrote the row, so it is not from before 114). (The store gives no reviewer for such a row
  // since PR 3a-1's review pass 6, so its page says both causes; a value from a core built before that still carries
  // one, and is answered here.) A part's row is never from before 114.
  const listed = !decision && of === "proposal";
  if (!r) return listed ? `${NO_ACTOR} (a raw call), or it was made before migration 114 and wrote no pointer` : NO_ACTOR;
  if (!said && !agent) return listed ? `${NO_ACTOR} (a raw call)` : NO_ACTOR;
  const kind = r.kind ?? (r.kindNow ? `${r.kindNow} — classified after it decided` : "a key the registry has not classified");
  const name = said ? `${said}${caller !== undefined && (r.name ?? "").trim() === caller.trim() ? " (your key)" : ""}` : null;
  // A name with no agent: why, where the listing can say. No worker decides a part, and until SMD-4446 PR 3b-3 no
  // CLI did (review pass 5: a part's line named both), so a part's says no more than the row does. The CLI's own
  // decision of a part says this cause on its own line (db/consolidate.ts), and of a proposal prints this sentence
  // in the listing's form (SMD-4825).
  const noAgent = decision ? " (the key did not resolve in the registry)" : of === "part" ? "" : ` (${NO_AGENT_CAUSE})`;
  return name && agent ? `${name}, ${kind}` : name ? `${name}, no agent id recorded${noAgent}` : id ? `agent ${id}, ${kind}, no name` : `an agent with no name, ${kind}`;
}

/**
 * review_supersession_proposal's reply (SMD-3338): what the decision wrote or
 * cleared, a second write the caller did not ask for — a capture-only
 * pointer the accept's lapse cleared (082) — each named, and who the row
 * records as deciding it. A refusal names its check, what waives it, and the
 * decision expected instead, in the CLI's words with the tool's arguments.
 */
export function renderReviewProposal(o: Outcome<ProposalReview, ProposalReviewCode>): Reply {
  return render(o, (v) => {
    // A reject says what it undid of an accept, and what it did not — the
    // pointer the accept found there, one changed since, a capture-only
    // pointer its lapse cleared — and that it replaced an earlier reject
    // (review pass 2: each read "Rejected proposal X." alone).
    const pair = `${v.supersedingId} no longer supersedes ${v.supersededId}`;
    const head = v.decision === "accept"
      ? `Accepted proposal ${v.id}: ${v.supersedingId} now supersedes ${v.supersededId}${v.written ? "" : " (the pointer already held that value, and a reject will leave it)"}.`
      : v.previousStatus === "accepted"
        ? v.cleared
          ? `Rejected proposal ${v.id}, which was accepted: the supersedes pointer its accept wrote is cleared (${pair}). A capture-only pointer that accept cleared stays cleared.`
          : v.previousPointerWritten === false
            ? `Rejected proposal ${v.id}, which was accepted: ${v.supersedingId}'s pointer onto ${v.supersededId} was there before the accept, so it stays — update_thought's supersedes: null clears it if it is wrong.`
            : `Rejected proposal ${v.id}, which was accepted: ${v.supersedingId}'s pointer was changed since, so there was nothing of the accept's to clear.`
        : v.previousStatus === "rejected"
          ? `Rejected proposal ${v.id} again: this decision, its note and its reviewer replace the earlier reject's.`
          : `Rejected proposal ${v.id}.`;
    const lapsed = v.lapsed.map((l) => `Lapsed: ${l.id} no longer supersedes ${l.onto} — its capturer's capture-only pointer, cleared by this accept; a reject of this proposal does not restore it.`);
    const unread = v.writersUnread ? ["The WRITER check did not run: this brain is short of migration 094 (cd db && bun migrate.ts --url <url>)."] : [];
    const by = v.reviewerRecorded ? `Decided by: ${reviewerText(v.reviewer, v.caller)}.` : "The row records no reviewer: this brain is short of migration 114 (cd db && bun migrate.ts --url <url>); the audit trail names the key of an accept's write.";
    return [head, ...lapsed, ...unread, by].join("\n");
  }, (r) => {
    const force = "pass force: true if the accept still holds";
    switch (r.code) {
      // The id quoted, bounded, on one line: a non-uuid one is the caller's own text (review pass 1).
      case "NOT_FOUND": return `No proposal with id ${JSON.stringify(snipText(r.id, 80))}, or a thought it names is gone — list_supersession_proposals gives the proposal ids (not the thoughts').`;
      case "REFUSED_EDITED_SINCE":
        return `Refused: the ${r.olderEdited && r.newerEdited ? "older and newer thoughts have" : r.olderEdited ? "older thought has" : "newer thought has"} been edited since the pair was judged (as a stale proposal's most often has), so the verdict is about a text that is gone. Read both (fetch takes their ids) and ${force}, or reject it.`;
      // Force is no remedy here, only a choice to write the harm (review pass 2): said so.
      case "REFUSED_LINEAGE_PAIR":
        return `Refused: one side's derived_from names the other — a derivation and its input, a pair the pass never proposes since 066; accepting archives the input while the derivation still names it. ${r.status === "rejected" ? "Left as it is, it stays rejected, the expected decision" : "Rejecting it is the expected decision"}. force: true writes the pointer anyway, and the derivation then names an input search treats as superseded — only if that is what you mean (with a direction on an undirected verdict)${r.flags.length ? `; it also accepts over its WRITER flag: ${r.flags.map(standingFlagText).join("; ")}` : ""}.`;
      case "REFUSED_WRITER": {
        const lapses = { older: { lapses: Array(r.lapses.older) }, newer: { lapses: Array(r.lapses.newer) } };
        return `Refused: ${writerFlagsText(r.flags, lapses).replaceAll("--direction", "direction")}. Read both writers (list_supersession_proposals with status ${r.status}) and ${force}${r.edited ? " (force also accepts over a text edited since judged)" : ""}${r.status === "rejected" ? "; left as it is, it stays rejected" : ", or reject it"}.`;
      }
      case "REFUSED_REVIEW_ARGUMENT":
        return r.problem === "direction_on_reject" ? "Refused: direction goes with an accept — it picks the side that stands; a reject takes none."
          : r.problem === "force_on_reject" ? "Refused: force goes with an accept — it waives an accept's checks; a reject has none to waive."
          : `Refused: a note may not begin with "${PASS_SETTLED_PREFIX}" — that marker is the consolidation pass's own (migration 067), and a rejection carrying it is read as the pass's and set stale again when a text moves.`;
      case "REFUSED_DIRECTION_REQUIRED": return `Refused: the judge did not say which is current (${r.verdict}); pass direction: "newer" or "older".`;
      case "REFUSED_ALREADY_ACCEPTED": return `Refused: proposal ${r.id} is already accepted (its pointer is ${r.supersedingId}'s). A reject first clears that pointer if it still holds this proposal's value — not one that was there before the accept, nor a capture-only pointer the accept cleared — and the proposal can then be accepted again.`;
      case "REFUSED_ALREADY_SUPERSEDES": return `Refused: ${r.supersedingId} already supersedes a third thought, ${r.currentId}; the column holds one predecessor, so decide which — edit that thought (update_thought's supersedes), or reject this proposal.`;
      case "REFUSED_PROPOSAL_WOULD_CYCLE": return r.chainTooLong
        ? `Refused: the supersedes chain below ${r.supersededId} is longer than update_thought walks (1000 thoughts), so whether ${r.supersedingId}'s pointer would close a loop cannot be told. Reject this proposal, or shorten the chain first.`
        : `Refused: writing ${r.supersedingId}'s pointer onto ${r.supersededId} would close a loop — ${r.supersededId} already supersedes it, directly or through a chain. Reject this proposal, or clear the other pointer first.`;
      case "REFUSED_SUPERSEDED_GONE": return `Refused: ${r.supersededId} no longer exists, so there is nothing to supersede; reject this proposal.`;
      default: return mutationRefusalText(r);
    }
  }, (v) => ({
    id: v.id, decision: v.decision, status: v.status, previousStatus: v.previousStatus, previousPointerWritten: v.previousPointerWritten, forced: v.forced, supersedingId: v.supersedingId, supersededId: v.supersededId,
    written: v.written, cleared: v.cleared, lapsed: v.lapsed,
    reviewer: v.reviewer ? { agentId: v.reviewer.agentId, kind: oneOf(SAID_BY, v.reviewer.kind), kindNow: oneOf(SAID_BY, v.reviewer.kindNow) } : null,
    reviewerRecorded: v.reviewerRecorded, writersUnread: v.writersUnread,
  }));
}

/** 029's function and its table, each by its whole name: no longer name that begins or ends as one of them. */
const NAMES_OF_029 = /(?<![A-Za-z0-9_])(?:review_supersession_proposal|supersession_proposals)(?![A-Za-z0-9_])/;

/**
 * review_supersession_proposal's fault: the review function runs as the
 * caller (029, SECURITY INVOKER), so a server role without UPDATE on
 * supersession_proposals — the server group's since SMD-3338 — is refused the
 * decision; a database before 029 has no queue.
 *
 * Each arm reads a name whole (SMD-4446 PR 3a-2, review pass 7). The denial is read by brain-info.ts's deniedObject,
 * as partsHint reads one: the table Postgres names, to the last letter, digit or underscore of its name, in the
 * words PostgreSQL 16 prints whichever grant the role lacks ("permission denied for table supersession_proposals":
 * run on 16.15). Review pass 6 gave this arm a pattern of its own for the name's end (a longer name that begins the
 * same, `supersession_proposals_old`, took the hint, the fault review pass 2 mended in the parts' hints). That made
 * a second reader of one message: it took "relation" for "table" too, which 16 does not print for a table, and read
 * the words in one case where deniedObject reads them in any, so a message got a hint from the parts' reader and
 * none from this one. The second arm stood as it was before this change: it took any name that holds one of 029's
 * two, so a table named supersession_proposals_old that is not there was answered with 029 not applied, on a brain
 * that holds it.
 */
export const reviewHint = (msg: string): string => {
  const denied = deniedObject(msg);
  if (denied?.kind === "table" && denied.name === "supersession_proposals")
    return ` — this server's database role may not decide a proposal: ${grantGroup("server")}, which holds UPDATE on supersession_proposals since SMD-3338`;
  return NAMES_OF_029.test(msg) && /does not exist|could not find/i.test(msg) ? " — migration 029 (db/migrations/029_supersession_proposals.sql) is not applied" : "";
};

// ── review_settled_part (SMD-4446 PR 3b-2) ───────────────────────────────────

/** A decision's time as the store gives one (store.ts's isoTimestamp, of a finite time): what a part's block prints and review_settled_part's was_at takes back. */
const DECIDED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** How a reply names the read a later decision of the part passes: its status and, decided, the time of that decision. */
const partRead = (status: string, at: string | null): string => `was: "${snipText(status, 20)}"${at ? `, was_at: "${at}"` : ""}`;

/**
 * review_settled_part's reply: what the decision left and what it replaced, that no thought was written, what the
 * part's read is now (a later decision passes it back), and who the row records as deciding it. A refusal names its
 * check and what the caller does next. One for a part that is no longer as read gives its status and not the
 * time of its decision: the caller reads the part again before deciding over another reviewer.
 */
/** Why a part is flagged WRITER, in words: one wording for the refusal, the reply of a forced accept and the CLI's lines (PR 3b-5). */
export const partWriterWhy = (w: { captureOnly: boolean; lowerTrust: boolean }): string =>
  [w.captureOnly && "its text is a capture-only key's", w.lowerTrust && "its trust is below that of the thought that holds the statement"].filter(Boolean).join(" and ");

export function renderReviewPart(o: Outcome<PartReview, PartReviewCode>): Reply {
  return render(o, (v) => {
    const head = v.decision === "accept"
      ? `Accepted part ${v.id}${v.previousStatus === "rejected" ? ", which was rejected" : v.previousStatus === "stale" ? ", which was stale" : ""}: fetch shows it on the thought that holds its statement, while that text says it, and the search and list pages mark that thought. No thought was written: no supersedes pointer is set and nothing is demoted.${v.forced ? " The accept was forced over a text edited since the part was judged, and the part records that, with each text's fingerprint as accepted." : ""}${v.decision === "accept" && v.writerForced ? ` The accept was forced over who wrote the ${v.writerForced.shownBy} thought, whose words show the part settled (${partWriterWhy(v.writerForced)}); the part's row does not record that.` : ""}`
      : v.previousStatus === "accepted"
        ? `Rejected part ${v.id}, which was accepted: it is no longer shown on its thought, and what its accept recorded is cleared. No thought was written.`
        : `Rejected part ${v.id}${v.previousStatus === "stale" ? ", which was stale" : ""}: the statement stands, and the pass does not propose it for this pair again.`;
    return [head, `To decide it again, pass ${partRead(v.status, v.reviewedAt)}.`, `Decided by: ${reviewerText(v.reviewer, v.caller)}.`].join("\n");
  }, (r) => {
    const listing = (status: string): string => `list_settled_parts with status ${PART_STATUSES.includes(status as PartStatus) ? status : "all"}`;
    // Said after each refusal that sends its reader to the listing (review pass 2: a part under review is the one
    // judged last, so on a brain with more parts of that status than a page holds it is not on the first page, and
    // no read takes a part's id).
    const PAGED = " The listing is oldest judged first, a page at a time: a part judged lately can be pages on, each page giving the `after` that lists the next.";
    switch (r.code) {
      // Where a part's id is, first: the block's two `ID:` lines are its thoughts', and that is the id most often
      // given for it (review pass 1: the text led with two causes that hold only for a part's id). The id quoted,
      // bounded, on one line: one that is no uuid is the caller's own text.
      case "NOT_FOUND": return UUID.test(r.id)
        ? `No settled part with id ${JSON.stringify(snipText(r.id, 80))}. A part's id is on its block's \`part <id> — judged by …\` line in list_settled_parts: the two \`ID:\` lines there are its thoughts', and a proposal's id is another list's. If this was a part's id, a thought it names is gone, or the pass judged its statement again at a text that moved, which is another part with another id.`
        : `${JSON.stringify(snipText(r.id, 80))} is no id: a settled part's id is the uuid on its block's \`part <id> — judged by …\` line in list_settled_parts.`;
      // What is known, and no cause that is not (review pass 1: a time given to the second was answered "a reviewer
      // decided it since"). The part's decision's time is not given: the caller reads the part again, and that read
      // shows who decided it and with what note beside the time a decision on it passes.
      case "REFUSED_PART_STALE_READ": {
        const status = snipText(r.status, 20);
        const decided = r.status === "accepted" || r.status === "rejected";
        if (r.sameStatus) {
          return `Refused: part ${r.id} is ${status}, as you read it, but its decision is not the one you gave: it was decided again since your read, or was_at is not its \`decided at:\` time to the millisecond. Read it again (${listing(r.status)}): its block says who decided it, when and with what note. A decision made on that read passes that \`decided at:\` time as was_at.${PAGED}`;
        }
        // No cause for a part found pending (review pass 2: "it is undecided again", said of a stale part too, which was undecided).
        const cause = decided ? " (a reviewer decided it since your read)" : r.status === "stale" ? " (a rebuild set it stale since your read)" : r.status === "pending" ? "" : " (its status is one this server does not know)";
        const next = decided ? `its block says who decided it, when and with what note. A decision made on that read passes was: "${status}" and that \`decided at:\` time as was_at`
          : r.status === "stale" ? `a stale part is decided with was: "stale", and an accept of it takes force where a text has moved`
          : r.status === "pending" ? `it is decided with was: "pending"` : "its block says what it is";
        return `Refused: part ${r.id} is not as you read it: it is ${status} now${cause}. Read it again (${listing(r.status)}) before deciding: ${next}.${PAGED}`;
      }
      case "REFUSED_PART_ALREADY_DECIDED":
        return r.sinceRead
          ? `Refused: part ${r.id} is already ${r.status}: a reviewer made that decision since your read, so there is nothing to do. ${listing(r.status)} shows who decided it and with what note.${PAGED}`
          : `Refused: part ${r.id} is already ${r.status}; the decision would change nothing. ${r.status === "accepted" ? "A reject takes it off its thought" : "An accept puts it on the thought that holds its statement"}.`;
      // Review pass 3: the listing is named with the status read, and said to be paged, as the other refusals that
      // send their reader there say it (named bare, it lists the pending, where a rejected or a stale part is not).
      // Review pass 2: the reject is not offered for a part rejected already (it was, and was then refused as a
      // repeat; the refusal does not carry the status read, so the sentence says the condition), and the third
      // choice promises no run, as the listing's own sentence does not (PARTS_WAIT_KEY).
      // Three choices, the third the listing's own (review pass 1: the refusal said force or reject, while the
      // listing marks such a part WAITS and says the pass takes it up). And what is known of the quotes: the text
      // moved, which is not to say they are gone from it.
      case "REFUSED_EDITED_SINCE":
        return `Refused: the ${r.olderEdited && r.newerEdited ? "older and newer thoughts have" : r.olderEdited ? "older thought has" : "newer thought has"} been edited since the part was judged, so it was judged at a text that has since changed. list_settled_parts, with the status you read, shows each quote in its thought's text as the text stands, and says where one is no longer there (fetch takes the thoughts' ids). Then: accept it with force: true if the part still holds; reject it if it does not and it is not rejected already; or leave an undecided part as it is, which the listing marks WAITS: a decide-mode run of the pass takes a waiting part up where it can.${PAGED}`;
      // SMD-4446 PR 3b-5: the proposals' WRITER rule read for a part. The thought an accept believes is the one whose
      // words show the part settled; the listing shows both thoughts, an outside one under its notice, and fetch
      // names who wrote each. Force waives it, and a moved text with it where there is one.
      case "REFUSED_PART_WRITER":
        return `Refused: an accept would settle this statement on the word of the ${r.shownBy} thought, and ${partWriterWhy(r)}. Read both thoughts (${listing(r.status)} shows them, outside text under its notice; fetch names who wrote each on its \`By:\` line), then accept it with force: true if the part still holds${r.edited ? " (force also accepts over a text edited since the part was judged)" : ""}${r.status === "rejected" ? "; left as it is, it stays rejected" : ", or reject it"}.${PAGED}`;
      case "REFUSED_REVIEW_ARGUMENT":
        return r.problem === "force_on_reject" ? "Refused: force goes with an accept — it waives an accept's check; a reject has none to waive."
          : r.problem === "was_at_missing" ? "Refused: a `was` of accepted or rejected comes with `was_at`, the time on the part's `decided at:` line in list_settled_parts (`reviewedAt` in its value) — the time of the decision you are deciding over."
          : r.problem === "was_at_without_decision" ? "Refused: `was_at` goes with a `was` of accepted or rejected; a pending or stale part has no decision, so leave it out."
          : mutationRefusalText(r);
      default: return mutationRefusalText(r);
    }
  }, (v) => ({
    id: v.id, decision: v.decision, status: v.status, previousStatus: oneOf(PART_STATUSES, v.previousStatus), previousReviewedAt: v.previousReviewedAt, reviewedAt: v.reviewedAt, forced: v.forced,
    // PR 3b-5: the WRITER flag force waived, or null: two words and two booleans.
    writerForced: v.writerForced ? { shownBy: v.writerForced.shownBy, captureOnly: v.writerForced.captureOnly, lowerTrust: v.writerForced.lowerTrust } : null,
    reviewer: v.reviewer ? { agentId: v.reviewer.agentId, kind: oneOf(SAID_BY, v.reviewer.kind), kindNow: oneOf(SAID_BY, v.reviewer.kindNow) } : null,
  }));
}

/** 171's function and the parts' table, each by its whole name. */
const NAMES_OF_PART_REVIEW = /(?<![A-Za-z0-9_])(?:review_settled_part|settled_parts)(?![A-Za-z0-9_])/;

/**
 * review_settled_part's fault. The function runs as the caller (SECURITY INVOKER), so a server role without UPDATE
 * on settled_parts, the server group's since 151, is refused the decision, and one that may not read thoughts is
 * refused an accept, which reads the two texts. A brain short of 171 holds no seven-argument form, which is the one
 * this server calls: the hint names the file. A brain before 151 has no parts.
 */
export const partReviewHint = (msg: string): string => {
  if (PART_REVIEW_MISSING.test(msg)) return " — this brain is short of migration 171 (db/migrations/171_part_decisions.sql), whose form of review_settled_part this server calls: cd db && bun migrate.ts --url <the owner's connection string>";
  const denied = deniedObject(msg);
  if (denied?.kind === "table" && denied.name === "settled_parts")
    return ` — this server's database role may not decide a settled part: ${grantGroup("server")}, which holds UPDATE on settled_parts`;
  if (denied?.kind === "table" && denied.name === "thoughts")
    return ` — this server's database role may not read thoughts, where an accept reads the part's two texts: ${grantGroup("capture")}`;
  return NAMES_OF_PART_REVIEW.test(msg) && /does not exist|could not find/i.test(msg) ? " — migration 151 (db/migrations/151_settled_parts.sql) is not applied, or the files after it" : "";
};

// ── The worker actions (SMD-2283 PR 3) ───────────────────────────────────────
// Each answers its result as JSON, the value itself beside it; a refusal its
// sentence, the code and `retryable` beside it, as it always did. Each table
// words every code its action refuses with (core/workers.ts), and no other.

/** A worker action's reply: its JSON, the value beside it; a refusal in the table's words, which take their codes from the outcome's own. */
const renderWorker = <T extends object, C extends RefusalCode>(o: Outcome<T, C>, words: Record<NoInfer<C>, string>): Reply =>
  render(o, (v) => JSON.stringify(v), (r) => words[r.code as C] ?? unknownRefusal(r), AS_JSON);

export const renderRetryFailed = (o: Outcome<RetryFailedResult, RetryFailedCode>): Reply => renderWorker(o, {
  REFUSED_EMPTY_WORK_TYPE: "Refused: work_type is required — pass the exact `workType` worker_status reports for the pool to retry.",
});

export const renderReleaseStaleLeases = (o: Outcome<ReleaseLeasesResult, ReleaseLeasesCode>): Reply => renderWorker(o, {
  REFUSED_EMPTY_WORK_TYPE: "Refused: work_type was given but blank — omit it to reap across all pools, or pass a real `workType`.",
  REFUSED_LIVE_LEASE_NEEDS_WORKER: "Refused: include_live releases a lease that has not lapsed, which risks the holder double-processing — name the worker_id whose live lease to release (worker_status reports the holder).",
});

export const renderRunWorker = (o: Outcome<DryRunClaimResult, RunWorkerCode>): Reply => renderWorker(o, {
  REFUSED_EMPTY_WORK_TYPE: "Refused: work_type is required — pass the exact `workType` worker_status reports for the pool to drain.",
  RUN_WORKER_DRAIN_NOT_AVAILABLE: "Refused: the executing drain is not yet available — the server does not run the bulk LLM passes, and the drain will land on a callable worker core (SMD-2304). Call with dry_run: true to preview what a pass would claim.",
});

// ── Work claims (SMD-3598, migration 115) ────────────────────────────────────
// Each reply's value is its JSON (AS_JSON): claim_work's carries the token, which the guard would null as a
// non-token string, and the caller who claimed must get it. The token is in claim_work's `claimed` text alone; no
// refusal carries one. Another key's piece and holder are its own words: bounded to one line here, never a sentence
// of ours.

const workText = (issue: string, piece: string | null) => `${issue}${piece ? ` ${oneLine(snipText(piece, 100))}` : ""}`;
const holderText = (holder: string, ownKey: boolean) => ownKey ? `your own key (${oneLine(snipText(holder, 80))})` : oneLine(snipText(holder, 80));
/**
 * What a session of the caller's own key does about a claim its key holds: this session's own claim on overlapping
 * work (its id in the worktree's token files — a whole-ticket claim while it claims a piece), another session of
 * the key, or this one without its token (SMD-3654: the words gave the lost-token way to a session holding both).
 */
const ownKey = (mine: string) => `A claim by your own key is this session's own (its id is in your worktree's .work-claims/: ${mine}), another session of yours, or this one without its token: list_claims shows each claim's label and place (worktree, branch, session). If this session lost its token, claim the work again once the claim lapses, or ask an operator to release it with force and a reason.`;
const OWN_KEY = ownKey("work under it, or release it and claim the piece");
/** On a renewal the caller's claim lapsed and another covers its work: one of this session's own makes the lapsed one spare (review pass 1). */
const OWN_KEY_RENEWING = ownKey("work under it, and release the claim you were renewing and delete its token file");
/** Another claim's work and holder, its piece quoted (another key's words): the start of heldLine and sinceLine. */
const heldWho = (c: HeldClaim) => `${c.issue}${c.piece ? ` piece ${JSON.stringify(oneLine(snipText(c.piece, 100)))}` : ""} by ${holderText(c.holder, c.ownKey)}`;
const heldLine = (c: HeldClaim) => `${heldWho(c)} since ${c.claimedAt}, until ${c.expiresAt} (claim ${c.id})`;
/** A claims read that failed, said once per reply (SMD-3599, review pass 1: it read as nothing held). */
const CLAIMS_UNREAD_WHY = "The work claims on the tickets named here could not be read (for instance, a brain before migration 115, or a server role without the claims grant): a result";
const CLAIMS_UNREAD_CHECK = "may still be claimed — check the brain's list_claims before starting work.";
const CLAIMS_UNREAD = `⚠ ${CLAIMS_UNREAD_WHY} without a \`⚠ Claimed\` line ${CLAIMS_UNREAD_CHECK}`;
/** The compat pair's note: their claims ride the title, not a line (review pass 3). */
const CLAIMS_UNREAD_COMPAT = `${CLAIMS_UNREAD_WHY} whose title has no \`[claimed: …]\` ${CLAIMS_UNREAD_CHECK}`;
/** The compat pair's (search, fetch): a title marker on each result, as `[exact match …]` is, and the words in a top-level note (review pass 2: a failed read was invisible in a title). */
const CLAIMS_UNREAD_TITLE = "[claims not read] ";
/** How many claims a title names: the rest counted, the field keeping all (review pass 1: ten made a title of 2 KB). */
const CLAIMED_IN_TITLE = 2;
/**
 * A result's claims in words (SMD-3599), each as heldLine says a claim in the way — a lapsed one never released said
 * so — with its label quoted and cut, the holder's words, as its piece is. A title's (`title`) say only who holds
 * what since when, or that it lapsed: the first two, no label, which every ChatGPT surface hands the model as the
 * result's own words. The text's state facts only; CLAIMED_KEY, once per reply, says how to read them (review pass 4).
 * The rest past the shown counted; the tickets not read counted, with no claim shown too (review pass 1). Null when
 * there is nothing to say.
 */
/** The three states in the words every reply uses (SMD-4596). */
const WAITING_WORDS = { work: "in work", maintainer: "waiting on the maintainer", parked: "parked" } as const;
/** A live claim's state on the claimed label, when known: the state, and whether a stamp says it or the lease is read so. A few words; nothing of the stamper's. */
const waitingLabel = (w: ClaimedOn["waiting"]) => (w ? `, ${WAITING_WORDS[w.state]} (${w.source === "lease" ? "from its lease, not a stamp" : "by a stamp"})` : "");
function claimedWords(claimed: readonly ClaimedOn[] | null | undefined, more = 0, notRead = 0, title = false): string | null {
  const all = claimed ?? [];
  const shown = title ? all.slice(0, CLAIMED_IN_TITLE) : all;
  const rest = all.length - shown.length + more;
  const unread = notRead > 0 ? `${notRead} more ticket${notRead === 1 ? "" : "s"} it names not checked: list_claims shows them` : "";
  if (!shown.length) return title || !unread ? null : `none on the tickets read; ${unread}.`;
  const one = (c: ClaimedOn) => {
    // A title names no piece: the holder's words, as its label is, and a title reaches the model as the result's own (review pass 2).
    if (title) return `${c.ticket}${c.piece ? " (a piece)" : ""} by ${holderText(c.holder, c.ownKey)}, ${c.state === "lapsed" ? `lapsed at ${c.expiresAt}` : `since ${c.claimedAt}`}${waitingLabel(c.waiting)}`;
    const who = heldWho({ id: c.id, issue: c.ticket, piece: c.piece, holder: c.holder, holderKind: null, claimedAt: c.claimedAt, expiresAt: c.expiresAt, ownKey: c.ownKey });
    const when = c.state === "lapsed" ? `lapsed at ${c.expiresAt}, never released` : `until ${c.expiresAt}`;
    return `${who} since ${c.claimedAt}, ${when}${waitingLabel(c.waiting)} (claim ${c.id}${c.label ? `, label ${JSON.stringify(oneLine(snipText(c.label, 100)))}` : ""})`;
  };
  const words = `${shown.map(one).join("; ")}${rest > 0 ? `; and ${rest} more, which ${title ? "the brain's " : ""}list_claims shows` : ""}${unread ? ` (+${unread})` : ""}`;
  return title ? words : `${words}.`;
}
/**
 * How to read a `⚠ Claimed` line, once per reply that shows one (review pass 4, the maintainer's call): the same text
 * every time, its rulings keyed on facts the line states — the claim id, its holder, live or lapsed — so no reading
 * depends on which claims a page happens to hold. Passes 1 to 3 built per-result sentences from the kinds present, and
 * each combination left a case unsaid or misread (an own key's lapsed claim, another key's live one, a subagent's
 * caller's). The claim rule's step 1 (docs/work-claims.md), in words a client without it can follow.
 */
const CLAIMED_KEY = "How to read a `⚠ Claimed` line: a claim whose id is in your worktree's .work-claims/, or that your task names, is yours — renew a lapsed one with the token file's lease and read the renewal's reply, unless a .ended.json or .blocked.json sits beside its token file (a subagent tells its caller instead). Any other live claim holds its work, another session's of your own key included, or this one's if it lost its token: leave that work alone and tell the user its label or claim id. Any other lapsed claim, never released, may be work paused elsewhere unless its PR merged or closed (the branch in its label; with none, ask): ask the user before starting that work. A result without the line says nothing either way: check the brain's list_claims and the ticket's branches and PRs before starting work.";
/**
 * fetch's title where the settled parts were not read, and the note beside it (SMD-4446 PR 3c), as the claims' and
 * the priorities' are said. The note names the two usual lasting causes and where the cause of this read is: the
 * value carries none, and a lock's timeout or a lost connection gets the same note (review pass 4: it named the two
 * alone). Usual, since others last as long on a brain past the migration, each a change made by hand: the function
 * dropped, EXECUTE taken from it or from a helper under it, a helper gone, a function of its name with other
 * arguments in its place (review pass 7: the note said "the two lasting causes").
 */
const SETTLED_UNREAD_TITLE = "[settled parts not read] ";
const SETTLED_UNREAD_COMPAT = `Whether a statement of this thought is settled could not be read: it may hold one. ${SETTLED_UNREAD_WHY}`;
/**
 * …and the note where the core sent the parts and this server could not read them, as a page's is said (PR 3c-2's
 * review pass 5): no read failed, and no log has a line (PR 3c-3, review pass 5: such a value got the note above).
 */
const SETTLED_UNFIT_COMPAT = "The settled parts of this thought were sent in a form this server does not read: it may hold a settled statement. That is a REST core and an MCP server of different builds; no log has a line for it.";
/** Another thought's title marked where it is outside text: a related thought's (SMD-2726), the thought that shows a settled part and a work thread's neighbour (SMD-4151) alike (review pass 3: one mark, where each had its own). */
const otherMarked = <O extends { trust: string | null; title?: string }>(o: O): O => (o.trust === "ingested" && o.title !== undefined ? { ...o, title: `[ingested] ${o.title}` } : o);
/** fetch's thought marked as search's result is: `[ingested]`, then who holds a ticket it names (SMD-3599), before its title; an ingested row's notice before its text. */
const fetchedMarked = (v: FetchedThought): FetchedThought => {
  const ingested = ingestedNotice(v.metadata);
  const held = claimedWords(v.claimed, v.claimedMore ?? 0, 0, true);
  // SMD-3668 PR 2: what matters among the items it names, after the claimed prefix, as search's title says it.
  // …and its settled parts with their count, which the value takes from the one reading below and never as they came
  // (PR 3c-3's review pass 7).
  const { priority, priorityMore, priorityNotRead, unreviewedUnchecked, settled: sent, settledMore: sentMore, ...rest } = v;
  const prio = priorityWords(priority, priorityMore ?? 0, 0, true);
  // SMD-2726: a related thought of outside text has its title marked as this one's is (review pass 1).
  const relations = Array.isArray(v.relations) ? { relations: v.relations.map((r) => ({ ...r, other: otherMarked(r.other) })) } : {};
  // SMD-4151: so is the member a work thread says it continues or is continued by: a thread's neighbour may be outside
  // text filed under the ticket, and one fetch quoted it unmarked here while marking it under `relations`.
  const threads = Array.isArray(v.threads) ? { threads: v.threads.map((t) => ({ ...t, continues: t.continues && otherMarked(t.continues), continuedBy: t.continuedBy && otherMarked(t.continuedBy) })) } : {};
  // SMD-4446 PR 3c: the accepted parts standing on it, counted before its title, the last of the marks; the thought
  // that shows each has its title marked where it is outside text, as a related thought's is, and its words, which
  // are that thought's own characters, carry the notice before them, as an ingested thought's text does here and as
  // the parts' listing prints them (review pass 1: they came with no word on or before them that said so).
  // One reading for the title, the note and the value (settledShownRead, review pass 5). Not read, where the core
  // did not read them (null) or sent them in a form this server does not read: said in the title, by the note
  // for whichever it was, and the value carries no part and no count of any (review pass 6: the count was taken
  // out for a form not read alone, so `settled: null` beside a count, from a core of another build, kept the count
  // as it came, a text or a number below none among them, under this sentence).
  // Review pass 7: both fields of the value are made from the reading, and neither is carried through. The count was
  // carried through and taken out again where the reading was null; but the reading answers "the core sent no
  // field" before it reads a count, so one that came beside no `settled` key rode into the value as it came, under
  // a bare title and with no note. The count of the rest is given where more stand, as this build's core gives it.
  const read = settledShownRead({ settled: sent, settledMore: sentMore });
  const parts = read ? read.parts.length + read.more : 0, unfit = read === null && sent !== null;
  // Whether a part's words are outside text is the helper's to say, as for every other notice in this file (PR
  // 3c-1's review pass 6: this line compared the trust for itself; the two agree today, and would part if the
  // helper's rule widened).
  const settled = read ? { settled: read.parts.map((p) => { const notice = ingestedNotice({ trust: p.by.trust }); return notice ? { ...p, shownBy: `${notice}\n\n${p.shownBy}`, by: otherMarked(p.by) } : p; }), ...(read.more > 0 ? { settledMore: read.more } : {}) } : read === null ? { settled: null } : {};
  // SMD-3900 PR 2: the version by the pages' reading (versionRead): null where it is of no version's shape.
  // SMD-2011 PR 2a: the valid window by the pages' reading, and a closed one said in the title, the last of the marks
  // (`[window not read]` where it was not read).
  // SMD-5664: a superseded thought says so before its settled mark, which speaks of a statement and not of the whole.
  return { ...rest, ...versionField(v), ...windowField(v), ...relations, ...threads, ...settled, title: `${ingested ? "[ingested] " : ""}${held ? `[claimed: ${held}] ` : v.claimed === null ? CLAIMS_UNREAD_TITLE : ""}${prio ? `[priority: ${prio}] ` : priority === null ? PRIORITY_UNREAD_TITLE : ""}${supersededInTitle(v)}${parts ? `[settled in part: ${parts}] ` : read === null ? SETTLED_UNREAD_TITLE : ""}${windowInTitle(v)}${v.title}`, ...(ingested ? { text: `${INGESTED_NOTICE}\n\n${v.text}` } : {}), ...(v.claimed === null ? { claimsNote: CLAIMS_UNREAD_COMPAT } : {}), ...priorityCompat(priority, priorityMore, priorityNotRead, unreviewedUnchecked), ...(priority === null ? { priorityNote: PRIORITY_UNREAD_COMPAT } : {}), ...unreviewedCompat([v]), ...(read === null ? { settledNote: unfit ? SETTLED_UNFIT_COMPAT : SETTLED_UNREAD_COMPAT } : {}) } as FetchedThought;
};
const inTheWay = (r: Extract<Refusal, { code: "WORK_CLAIMED" }>, own = OWN_KEY) =>
  `Refused: ${workText(r.ticket, r.piece)} is covered by ${r.heldBy.length === 1 ? "a live claim" : `${r.heldBy.length} live claims`}: ${r.heldBy.map(heldLine).join("; ")}. A whole ticket and any of its pieces are the same work. ${r.heldBy.some((c) => c.ownKey) ? own : "Leave it to its holder, or claim other work."}`;
/** A renewal refused WORK_CLAIMED: renew_claim's, and claim_work's where its token names the caller's own claim on this work (SMD-5097). */
const renewalInTheWay = (r: Extract<Refusal, { code: "WORK_CLAIMED" }>) => `${inTheWay(r, OWN_KEY_RENEWING)} Your claim lapsed before another covered its work.`;
/**
 * claim_work's WORK_CLAIMED (SMD-5097): a renewal's words where its token proved the caller's own unreleased claim on
 * exactly this work, a renewal to 115, so that the reference's "On a renewal" is read, not a new claim's bullets; the
 * condition said where that could not be read; a new claim's words otherwise.
 */
const claimInTheWay = (r: Extract<Refusal, { code: "WORK_CLAIMED" }>) =>
  r.renewal === true ? renewalInTheWay(r)
  : r.renewal === "unread" ? `${inTheWay(r)} Whether the token given names your own claim on exactly this work could not be read: if it does, this call was a renewal, and your claim lapsed before another covered its work.`
  : inTheWay(r);
/** The holder is at (or over) the operator's per-holder cap on live claims (SMD-3606): what holds, and the two ways out. */
const capText = (r: Extract<Refusal, { code: "CLAIM_LIMIT" }>) =>
  `Refused: you hold ${r.held} live claim${r.held === 1 ? "" : "s"}, ${r.held > r.cap ? "over" : "at"} the cap of ${r.cap}, so ${workText(r.ticket, r.piece)} is not claimed. Release one you have finished (list_claims shows yours), or ask an operator to raise the cap with set_work_claim_cap.`;
/** What to do once board-sync has ended a claim because its ticket closed (SMD-3600). */
const CLOSED_DONE = "its ticket is closed. If your work under it merged, the release is done: delete the token file and any marker beside it. If not, the ticket closed under you: stop and tell the user, who reopens it or files the rest as a ticket of its own.";
/** A claim that ended, as a renewal meets it: taken over — stop — or released, by whom and why; released because its ticket closed — done if the work merged, else tell the user. */
const endedText = (r: Extract<Refusal, { code: "CLAIM_RELEASED" }>) => r.ticketClosed
  ? `Refused: claim ${r.id} was released${r.releasedBy ? ` by ${oneLine(snipText(r.releasedBy, 80))}` : ""}${r.releasedAt ? ` at ${r.releasedAt}` : ""}${r.reason ? ` (${JSON.stringify(oneLine(snipText(r.reason, 200)))})` : ""}: ${CLOSED_DONE}`
  : r.takenOver
  ? `Refused: claim ${r.id} lapsed and was taken over${r.releasedBy ? ` by ${oneLine(snipText(r.releasedBy, 80))}` : ""}${r.releasedAt ? ` at ${r.releasedAt}` : ""}: stop work on it; list_claims shows the claim that holds the work now.`
  : `Refused: claim ${r.id} was released${r.releasedBy ? ` by ${oneLine(snipText(r.releasedBy, 80))}` : ""}${r.releasedAt ? ` at ${r.releasedAt}` : ""}${r.reason ? ` (${JSON.stringify(oneLine(snipText(r.reason, 200)))})` : ""}; if the work is still yours to do, ask the user before claiming it again: a release may be an operator's, made on purpose.`;
/**
 * A renewal that revived a lapsed claim (SMD-3654): when it lapsed, and what was claimed or renewed on its work
 * meanwhile — each claim by its work (a piece quoted, as heldLine does: another key's piece is its words, not ours),
 * holder, times and state, never its label, the first SINCE_MAX and a count of the rest. None: said so. Unread, or
 * whether it had lapsed unread: said so, with one check to make and what each answer means (review pass 1). The
 * check's bound when the lease is unread is the claim's own claimedAt: no overlapping claim is made or renewed while
 * it is live, so one after it came in a lapse (review pass 2: "your previous lease ran out" was a time nothing kept).
 */
const sinceLine = (c: NonNullable<ClaimLapse["claimedSince"]>[number]) =>
  `${heldWho(c)}, claimed at ${c.claimedAt}${c.renewedAt ? `, renewed at ${c.renewedAt}` : ""} (${c.state}, claim ${c.id})`;
const lapseCheck = (after: string, id: string) =>
  `list the ticket's claims with list_claims and include_ended: a claim other than this one (claim ${id}) on its work, claimed or renewed after ${after}, means another agent may have built part of it, so stop, and tell the user; with none, carry on.`;
const lapseText = (l: ClaimLapse | undefined, claim: WorkClaim) => {
  if (!l) return "";
  if (l.at === null) return ` Whether it had lapsed could not be read: ${lapseCheck(`${claim.claimedAt}, when this claim was made`, claim.id)}`;
  if (l.claimedSince === null) return ` It had lapsed at ${l.at}, and the claims made or renewed on its work since could not be read: ${lapseCheck(l.at, claim.id)}`;
  if (!l.claimedSince.length) return ` It had lapsed at ${l.at}; no other claim was made or renewed on its work meanwhile.`;
  const n = l.claimedSince.length + (l.moreSince ?? 0);
  return ` It had lapsed at ${l.at}, and since then ${n === 1 ? "another claim was" : `${n} claims were`} made or renewed on its work: ${l.claimedSince.map(sinceLine).join("; ")}${l.moreSince ? `; and ${l.moreSince} more, which list_claims with include_ended shows` : ""}. Another agent may have built part of the work: stop, and tell the user before carrying on.`;
};
// 115's words can quote the caller's argument (a ticket key it could not read, cut at 80 characters): a token passed
// in the wrong one is masked, a cut one too.
const claimInput = (r: Extract<Refusal, { code: "REFUSED_CLAIM_INPUT" }>) => `Refused: ${oneLine(snipText(r.message.replace(/wc_[0-9a-f]{8,}/gi, "[a work-claim token]"), 300))}`;
/** A claim id the caller gave that is no uuid names no claim, and is not echoed: an agent that swapped id and token would see its token. */
const noClaim = (r: Extract<Refusal, { code: "CLAIM_NOT_FOUND" }>) =>
  UUID.test(r.id) ? `Refused: no claim ${r.id}.` : "Refused: no claim has that id — a claim id is a uuid, from claim_work's reply or list_claims.";
const unattributedText = (r: Extract<Refusal, { code: "CLAIM_UNATTRIBUTED" }>) => {
  const why = r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)";
  // Its own claim lapsed (SMD-3705): another claim may cover its work by now. Waiting on an operator, it can't be
  // renewed at all, so the user is told whatever the list shows (review pass 3).
  const lapsed = !r.lapsedAt ? ""
    : ` It had lapsed at ${r.lapsedAt}, and stays lapsed until a renewal lands, so a claim on exactly its work can take it over meanwhile: ${lapseCheck(r.lapsedAt, r.id)}`
      + (r.cause === "registry_away" ? "" : " Either way, tell the user: it can't be renewed until an operator acts.");
  return r.forced
    ? `Refused: a forced release of claim ${r.id} needs this key's agent id, which classifies an operator, and which ${why}.`
    : `Refused: claim ${r.id} was made under this key's agent id, which ${why}. The token given is this claim's: keep it.${lapsed}`;
};
const notYours = (r: Extract<Refusal, { code: "CLAIM_NOT_YOURS" }>) =>
  r.forced
    ? `Refused: only an operator key, classified operator by its agent id, may release another holder's claim; claim ${r.id} is held by ${oneLine(snipText(r.holder, 80))}.`
    : r.ownKey
      ? `Refused: claim ${r.id} is held by your own key (${oneLine(snipText(r.holder, 80))}) under a token this call did not give — another session of yours, or this one having lost its token. If this session lost it, claim the work again once the claim lapses${r.expiresAt ? ` at ${r.expiresAt}` : ""}, or ask an operator to release it with force and a reason.`
      : `Refused: claim ${r.id} is held by ${oneLine(snipText(r.holder, 80))}, not by this key with this token.`;

/** A claim on a ticket the brain records as closed (SMD-3600): board-sync ends it at its next pass. */
const closedText = (v: { claim: WorkClaim; ticketClosed?: ClosedTicket }) => v.ticketClosed
  ? ` ${v.claim.issue} is closed (${oneLine(snipText(v.ticketClosed.status ?? "", 60)) || v.ticketClosed.statusType}): board-sync releases every claim on a closed ticket at its next pass, this one included. If your work under it merged, that is its end; if not, the ticket closed under you: tell the user, who reopens it or files the rest as a ticket of its own.`
  : "";
// Each field's bound, as 167 holds it.
const PLACE_BOUND = { worktree: 200, branch: 255, session: 100 } as const;
type PlaceWhy = Partial<Record<keyof typeof PLACE_BOUND, "past_bound" | "empty">>;
/**
 * Which fields the fill did not record and why (review pass 3), each with what mends it: the cause is the caller's
 * value, so the same value would fail again, and the advice never sends it back unchanged.
 */
const placeFieldsText = (f: PlaceWhy) => {
  const named = (Object.keys(PLACE_BOUND) as (keyof typeof PLACE_BOUND)[]).filter((k) => f[k]).map((k) =>
    f[k] === "past_bound" ? `${k} (longer than its ${PLACE_BOUND[k]} characters)` : `${k} (nothing left once control and invisible characters are taken out)`);
  return ` Its ${named.join(" and ")} ${named.length === 1 ? "was" : "were"} not recorded; any other field given was. The claim stands; pass ${named.length === 1 ? "that field" : "those fields"} shorter or plain at your next renewal, or leave ${named.length === 1 ? "it" : "them"} out.`;
};
/**
 * A place given and not recorded (migration 167, SMD-5193), said in the text as well as the value: an agent reads the
 * text (review pass 1: the value alone left it believing the place was there). Each cause with a remedy that can work
 * (review pass 4: "renew again" was said where a renewal fails the same way).
 */
const placeText = (v: { placeUnrecorded?: "before_167" | "fill_missing" | "claim_changed" | "not_filled"; placeFields?: PlaceWhy }) =>
  v.placeUnrecorded === "before_167" ? " Its place (worktree, branch, session) was not recorded: this brain is before migration 167. The claim stands."
  : v.placeUnrecorded === "fill_missing" ? " Its place (worktree, branch, session) was not recorded: this brain has migration 167's columns but not its fill_work_claim_place, which an operator applies again (preflight's claim place row names it). The claim stands."
  : v.placeUnrecorded === "claim_changed" ? " Its place (worktree, branch, session) was not recorded: the claim ended or changed hands between this call and the place's. list_claims shows it now."
  : v.placeUnrecorded === "not_filled" && v.placeFields && Object.keys(v.placeFields).length ? placeFieldsText(v.placeFields)
  : v.placeUnrecorded === "not_filled" ? " Its place (worktree, branch, session) was not recorded: recording it failed after the claim landed. The claim stands; your next renew_claim with the place tries again."
  : "";
/**
 * A claim or renewal's pointers to the reference, together after all its words (review pass 2: the lapse's, said
 * after its own sentence, sat mid-reply, where the session hook's marker cut counted it and cut it away).
 */
const okPointers = (v: { lapsed?: ClaimLapse; ticketClosed?: ClosedTicket }) =>
  `${v.lapsed ? claimRulesPointer("A lapse and its revival") : ""}${v.ticketClosed ? claimRulesPointer("ticketClosed") : ""}`;
export const renderClaimWork = (o: Outcome<ClaimWorkResult, ClaimWorkCode>): Reply => render(o, (v) =>
  v.outcome === "claimed"
    ? `Claimed ${workText(v.claim.issue, v.claim.piece)} for ${oneLine(snipText(v.claim.holder, 80))} until ${v.claim.expiresAt} (claim ${v.claim.id}). Token: ${v.token} — keep it where only you read it, pass it to renew_claim and release_claim, and never write it into a thought, a commit, a PR, a ticket or a log.${placeText(v)}${closedText(v)}${okPointers(v)}`
    : `Renewed your claim on ${workText(v.claim.issue, v.claim.piece)} until ${v.claim.expiresAt} (claim ${v.claim.id}).${lapseText(v.lapsed, v.claim)}${placeText(v)}${closedText(v)}${okPointers(v)}`,
claimRefusal((r) => r.code === "WORK_CLAIMED" ? claimInTheWay(r) : r.code === "CLAIM_LIMIT" ? capText(r) : r.code === "REFUSED_CLAIM_INPUT" ? claimInput(r)
  // Its own ended claim's token, refused before 115 made a new claim of it (review pass 3), in renew_claim's words.
  : r.code === "CLAIM_RELEASED" ? endedText(r)
  : r.code === "CLAIM_UNATTRIBUTED" ? unattributedText(r)
  : r.code === "REFUSED_CLAIM_KEY" ? `Refused: ${oneLine(snipText(r.key, 80))} is an ingested (importer's) key, which cannot claim work.` : unknownRefusal(r)), AS_JSON);

export const renderRenewClaim = (o: Outcome<RenewClaimResult, RenewClaimCode>): Reply => render(o,
  (v) => `Renewed your claim on ${workText(v.claim.issue, v.claim.piece)} until ${v.claim.expiresAt} (claim ${v.claim.id}).${lapseText(v.lapsed, v.claim)}${placeText(v)}${closedText(v)}${okPointers(v)}`,
  claimRefusal((r) => r.code === "CLAIM_NOT_FOUND" ? noClaim(r)
    : r.code === "CLAIM_NOT_YOURS" ? notYours(r)
    : r.code === "CLAIM_UNATTRIBUTED" ? unattributedText(r)
    : r.code === "CLAIM_RELEASED" ? endedText(r)
    : r.code === "WORK_CLAIMED" ? renewalInTheWay(r)
    : r.code === "REFUSED_CLAIM_INPUT" ? claimInput(r) : unknownRefusal(r)), AS_JSON);

/** Who ended a claim already ended, and why (review pass 1): taken over; released because its ticket closed — done if the work merged, else tell the user; or released, by whom and for what. */
const endedBy = (c: WorkClaim) => {
  const by = c.releasedBy ? ` by ${oneLine(snipText(c.releasedBy, 80))}` : "";
  if (c.releaseReason === TAKEN_OVER) return `: it lapsed and was taken over${by}.`;
  const why = c.releaseReason ? ` (${JSON.stringify(oneLine(snipText(c.releaseReason, 200)))})` : "";
  if (closedBySync(c.issue, c.releaseReason, c.releasedByKind)) return `: released${by}${why}; ${CLOSED_DONE}`;
  return by || why ? `: released${by}${why}.` : ".";
};
export const renderReleaseClaim = (o: Outcome<ReleaseClaimResult, ReleaseClaimCode>): Reply => render(o,
  (v) => v.outcome === "released"
    ? `Released claim ${v.claim.id} on ${workText(v.claim.issue, v.claim.piece)}${v.claim.releaseReason ? ` (${oneLine(snipText(v.claim.releaseReason, 200))})` : ""}.`
    : `Claim ${v.claim.id} on ${workText(v.claim.issue, v.claim.piece)} had already ended${v.claim.releasedAt ? ` at ${v.claim.releasedAt}` : ""}${endedBy(v.claim)}${claimRulesPointer("already_released")}`,
  claimRefusal((r) => r.code === "CLAIM_NOT_FOUND" ? noClaim(r)
    : r.code === "CLAIM_NOT_YOURS" ? notYours(r)
    : r.code === "CLAIM_UNATTRIBUTED" ? unattributedText(r)
    : r.code === "REFUSED_CLAIM_INPUT" ? claimInput(r) : unknownRefusal(r)), AS_JSON);

// ── set_claim_waiting (SMD-4596, migration 158) ──────────────────────────────
// A stamp's note, the piece it waits behind and its key's name are another key's words: each quoted or cut to one
// line, never a sentence of ours. The source is always said, so a lease reading never passes for a stamp.

/** What a claim waits behind: the ticket (158 holds it to a key's shape), and its piece quoted. */
const behindText = (b: ClaimBehind | null) => (b ? `, behind ${oneLine(snipText(b.ticket, 40))}${b.piece ? ` piece ${quoted(b.piece, 100)}` : ""}` : "");
const noteText = (note: string | null) => (note ? `, note ${quoted(note, 500)}` : "");
const stampedBy = (by: string | null) => (by ? ` (${oneLine(snipText(by, 80))})` : "");
/** A holder's stamp beneath a park or a lease reading. */
const holderStampText = (s: ClaimStamp) => `${WAITING_WORDS[s.state]}${s.since ? ` since ${s.since}` : ""}${behindText(s.behind)}${noteText(s.note)}`;
/** A claim's state in words: the state, where it came from, since when, what it waits behind, and the note, quoted. */
export function waitingText(w: ClaimWaiting | null | undefined): string {
  if (!w) return "its state could not be read";
  if (w.source === "unknown" || w.state === null) return "its state is unknown: it has no stamp, and no week's lease to read one from";
  if (w.source === "lease") {
    return `${WAITING_WORDS.maintainer}, read from its week's lease, not a stamp${w.under ? `; its last stamp, ${holderStampText(w.under)}, is more than a day old` : ""}`;
  }
  if (w.state === "parked") {
    return `${WAITING_WORDS.parked}, by an operator's stamp${stampedBy(w.by)}${w.since ? `, since ${w.since}` : ""}${noteText(w.note)}${w.under ? `; beneath the park, its holder's stamp: ${holderStampText(w.under)}` : ""}`;
  }
  return `${WAITING_WORDS[w.state]}, by its holder's stamp${stampedBy(w.by)}${w.since ? `, since ${w.since}` : ""}${behindText(w.behind)}${noteText(w.note)}`;
}
export const renderSetClaimWaiting = (o: Outcome<SetClaimWaitingResult, SetClaimWaitingCode>): Reply => render(o,
  (v) => {
    const work = `claim ${v.claim.id} on ${workText(v.claim.issue, v.claim.piece)}`;
    const now = waitingText(v.claim.waiting);
    return v.outcome === "stamped"
      ? `Stamped ${work}. It now reads: ${now}. A stamp is not a renewal: no lease moved.`
      : `Unchanged: your last stamp on ${work} said the same, so nothing was written. It reads: ${now}.`;
  },
  claimRefusal((r) => r.code === "CLAIM_NOT_FOUND" ? noClaim(r)
    : r.code === "CLAIM_NOT_YOURS" ? `${notYours(r)} Only a claim's holder says it is in work or waiting on the maintainer.`
    : r.code === "CLAIM_UNATTRIBUTED"
      ? (r.forced
        ? `Refused: parking claim ${r.id} or lifting its park needs this key's agent id, which classifies an operator, and which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
        : unattributedText(r))
    // Board-sync's release because the ticket closed is said as a renewal says it, done if the work merged: the stamp a
    // merged PR's hand-back makes meets it most (SMD-5061 review pass 1: the bare "ended" hid what the reference
    // branches on).
    : r.code === "CLAIM_RELEASED" && r.ticketClosed ? `${endedText(r)} An ended claim takes no stamp.`
    : r.code === "CLAIM_RELEASED" ? `Refused: claim ${r.id} ended${r.releasedAt ? ` at ${r.releasedAt}` : ""}${r.takenOver ? " (it lapsed and was taken over)" : ""}${r.releasedBy ? `, by ${oneLine(snipText(r.releasedBy, 80))}` : ""}; an ended claim takes no stamp.`
    : r.code === "REFUSED_NOT_OPERATOR" && r.unidentified
      ? `Refused: only a key the operator classified \`operator\` may park a claim or lift a park, known by its agent id, and this call (${snipText(r.key, 80)}) reached the brain with none; call with the operator's own key.`
    : r.code === "REFUSED_NOT_OPERATOR" ? notOperatorText(r, "Refused: only a key the operator classified `operator` may park a claim or lift a park.")
    : r.code === "REFUSED_CLAIM_INPUT" ? claimInput(r) : unknownRefusal(r)), AS_JSON);

/** set_claim_waiting's fault: a database before 158 has no such function, or the server's role lacks the grant. */
export const setClaimWaitingHint = (msg: string): string =>
  /set_work_claim_waiting/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 158 (db/migrations/158_claim_waiting.sql) is not applied"
    : /permission denied for table work_claim_waits/i.test(msg)
    ? " — the server's role needs the claims group's grants on work_claim_waits (migration 158; db/README.md, Grants for a capturing role; migrate.ts --grant issues them)"
    : "";

export const renderListClaims = (o: Outcome<ListClaimsResult>): Reply =>
  render(o, (v) => JSON.stringify(v), claimRefusal((r) => (r.code === "REFUSED_CURSOR"
    ? (r.reason === "filters"
        ? "Error: `after` was made with other filters — page with the same `ticket`, `holder` and `include_ended` it was made for."
        : "Error: `after` is not a list_claims cursor — pass the previous page's `cursor`, as it was given.")
    : unknownRefusal(r))), AS_JSON);

// ── Priority assertions (SMD-3664, migration 116) ────────────────────────────
// Each reply's value is its JSON (AS_JSON): a statement's reason and its maker's name are data, which the guard would
// null, and a reader of the value needs them. In the text another key's reason is its words, quoted on one line.

const itemText = (i: PriorityItem) => `${i.kind === "item" ? "open item" : i.kind} ${i.key}`;
const levelText = (level: number) => `${LEVEL_WORDS[level] ?? "level"} (${level})`;
/** One statement: its level and times, its maker and tier, its reason quoted, its id and when it was made. */
const statementText = (a: PriorityAssertion) =>
  `${levelText(a.level)}${a.dueAt ? `, due ${dueText(a.dueAt)}` : ""}${a.notBefore ? `, not before ${a.notBefore}` : ""}${a.dueRef ? `, due when ${itemText(a.dueRef)} is` : ""}`
  + ` by ${oneLine(snipText(a.maker.name, 80))} at the ${a.tierName} tier${a.inferred ? " (inferred)" : ""}`
  + `${a.reason ? `: ${JSON.stringify(oneLine(snipText(a.reason, 200)))}` : ""} (assertion ${a.id}, ${a.assertedAt})`;
/**
 * Where a statement stands, when that is not the item asked about: a ticket and its own rows are one item (migration
 * 133), so a ticket's statements and its rows' answer for either, each on its own item.
 */
const onOther = (a: PriorityAssertion, asked: PriorityItem | null) =>
  asked && a.item.kind === asked.kind && a.item.key === asked.key ? "" : ` on ${itemText(a.item)}`;
/**
 * One statement in a history: the statement, where it stands if not on the item asked, and how its window ended — open,
 * replaced (by which), cleared, or closed when its item was deleted (migration 136).
 */
const historyLine = (a: PriorityAssertion, asked: PriorityItem) =>
  `- ${statementText(a)}${onOther(a, asked)}; ${a.closedAt === null ? "open"
    : a.closeReason === "replaced" ? `replaced at ${a.closedAt}${a.closedBy ? ` by assertion ${a.closedBy}` : ""}`
    : a.closeReason === "deleted" ? `closed at ${a.closedAt}, when its item was deleted`
    : `cleared at ${a.closedAt}`}`;
/** The item's winner after a write, to a key shown it: its own statement, another's (and where it stands), or none standing. */
const winnerText = (v: { winner: PriorityAssertion | null; winnerShown: boolean }, mine: string | null, asked: PriorityItem | null) =>
  !v.winnerShown ? ""
  : !v.winner ? " No statement on it stands now: its priority is unknown."
  : v.winner.id === mine ? " Yours is the item's winner."
  : ` The item's winner is ${statementText(v.winner)}${onOther(v.winner, asked)}.`;
/**
 * What the write's override step did (migration 172, SMD-5390), in words: an agent's level here outvoted by the
 * source's opens a finding an operator decides, one no longer holding goes moot. Nothing when there was nothing to say,
 * or the key is never shown it (a capture-only key, as the winner).
 */
const overrideText = (f: OverrideFinding | null | undefined) =>
  !f ? ""
  : f.step === "moot" ? ` Override finding ${f.id} no longer holds (no agent's level is outvoted by the source's now), so it is moot.`
  : f.step === "suppressed"
    ? ` An agent's level here differs from the source's, which wins; an operator decided override finding ${f.id} (${f.status}) at these same levels, so it is not raised again until a level changes.`
  : ` An agent's level here differs from the source's, which wins: override finding ${f.id} ${f.step === "found" ? "is open" : f.step === "reopened" ? "is open again" : "stays pending"}, and an operator can accept it with review_priority_finding (stating the level), or reject it.`;
/**
 * The statements a write closed, newest first: each its level, where it stood if not on the item named (a ticket and
 * its own rows are one item, migration 133), and its id. Every one, not the newest alone (SMD-4238). Its callers set
 * two or more between dashes, so the list's end is plain (review pass 2: "…; low (1) (assertion …); they stay" read
 * as one more item).
 */
const closedList = (closed: PriorityAssertion[], asked: PriorityItem | null) =>
  closed.map((a) => `${levelText(a.level)}${onOther(a, asked)} (assertion ${a.id})`).join("; ");
const priorityRefusal = (r: Refusal) =>
  r.code === "ITEM_NOT_FOUND"
    ? r.which === "due_ref" ? `Refused: the due reference names no ${itemText(r.item)} in this brain.` : `Refused: the brain holds no ${itemText(r.item)}.`
  : r.code === "ITEM_NOT_YOURS"
    ? `Refused: a capture-only key may state a priority only on a thought it captured or an open item it opened, while nobody else has taken it${r.dueRef ? ", and take a due time only from another such item" : ""}.`
  : r.code === "REFUSED_PRIORITY_INPUT" ? `Refused: ${oneLine(snipText(r.message, 300))}`
  : r.code === "READ_ONLY_KEY" ? `Refused: ${oneLine(snipText(r.key, 80))} is a read-only key, which may not state or clear a priority.`
  : r.code === "PRIORITY_UNATTRIBUTED"
    ? `Refused: a capture-only key's own thoughts are known by its agent id, which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
  : unknownRefusal(r);

export const renderSetPriority = (o: Outcome<SetPriorityResult, SetPriorityCode>): Reply => render(o, (v) =>
  v.outcome === "unchanged"
    ? `Your statement on ${itemText(v.item)} already says this — ${statementText(v.assertion)} — so nothing was written.${winnerText(v, v.assertion.id, v.item)}${overrideText(v.overrideFinding)}`
    : `Set ${itemText(v.item)} to ${statementText(v.assertion)}.${
      v.closed.length === 1 ? ` It replaces your earlier statement, ${closedList(v.closed, v.item)}, which stays in the history.`
      : v.closed.length > 1 ? ` It replaces your ${v.closed.length} earlier statements — ${closedList(v.closed, v.item)} — which stay in the history.`
      : ""}${winnerText(v, v.assertion.id, v.item)}${overrideText(v.overrideFinding)}`,
  priorityRefusal, AS_JSON);

export const renderClearPriority = (o: Outcome<ClearPriorityResult, ClearPriorityCode>): Reply => render(o, (v) =>
  v.closed.length === 1
    ? `Cleared your statement on ${itemText(v.item)}, ${closedList(v.closed, v.item)}; it stays in the history.${winnerText(v, null, v.item)}${overrideText(v.overrideFinding)}`
    : v.closed.length > 1
    ? `Cleared your ${v.closed.length} statements on ${itemText(v.item)} — ${closedList(v.closed, v.item)} — which stay in the history.${winnerText(v, null, v.item)}${overrideText(v.overrideFinding)}`
    : `You have no statement open on ${itemText(v.item)}: nothing to clear.${winnerText(v, null, v.item)}`,
  priorityRefusal, AS_JSON);

export const renderPriorityHistory = (o: Outcome<PriorityHistoryResult, PriorityHistoryCode>): Reply => render(o, (v) =>
  [
    `${itemText(v.item)}${v.exists ? "" : " (no longer in this brain; its statements are kept)"}: ${v.winner ? `${levelText(v.winner.level)}, the winner ${statementText(v.winner)}${onOther(v.winner, v.item)}.` : "no statement stands — its priority is unknown."}`,
    v.history.length ? `Every statement, oldest first (${v.history.length}):` : "Nobody has stated a priority on it.",
    ...v.history.map((a) => historyLine(a, v.item)),
  ].join("\n"),
  priorityRefusal, AS_JSON);

// ── The priority review's findings (SMD-3671 PR 2, migration 142) ───────────
// Each reply's value is its JSON (AS_JSON), as the priority replies': a finding's evidence, its makers' names and the
// operator's note are data a reader of the value needs. In the text they are words a key gave, cut to one line.

/** A statement a finding is about: its level, maker, when it was made and its id. */
const findingStatementText = (s: FindingStatement) =>
  `${s.level === null ? "a level" : levelText(s.level)}${s.maker ? ` by ${oneLine(snipText(s.maker, 80))}` : ""}${s.assertedAt ? ` (stated ${s.assertedAt})` : ""} (assertion ${s.id})`;
/** What a finding found, from its evidence, in its kind's words. */
function findingWhat(f: PriorityFinding): string {
  const e = f.evidence;
  const said = f.statements.map(findingStatementText).join("; ");
  if (f.kind === "stale") {
    const last = typeof e.last_activity === "string" ? `its last activity ${e.last_activity}` : "no activity known on it";
    return `${said || "a statement"}, stated over ${f.windowDays} days ago, ${last}`;
  }
  if (f.kind === "overdue") {
    const level = typeof e.level === "number" ? `, at ${levelText(e.level)}` : "";
    return `past its due time ${typeof e.due_at === "string" ? dueText(e.due_at) : "(not read)"}${level}${e.due_from === "due_ref" ? " (taken through a due reference to another item)" : ""}`;
  }
  if (f.kind === "disagree") {
    const op = f.statements.find((s) => s.role === "operator"), src = f.statements.find((s) => s.role === "source");
    return op && src ? `the operator's ${findingStatementText(op)} against the source's ${findingStatementText(src)}`
      : said || "the operator's level and the source's, two or more levels apart (neither statement read)";
  }
  if (f.kind === "settled") return `${said || "a statement"} left on it, though it has settled`;
  if (f.kind === "override") {
    const agents = f.statements.filter((s) => s.role === "agent"), src = f.statements.find((s) => s.role === "source");
    // An agent entry the evidence holds but this server could not read is counted, not dropped from the words: the
    // evidence keeps `agents` as written whenever one was not read.
    const unread = Array.isArray(e.agents) ? Math.max(0, e.agents.length - agents.length) : 0;
    const more = unread ? `, and ${unread} more agent statement${unread === 1 ? "" : "s"} this server could not read,` : "";
    return agents.length && src
      ? `the agent${agents.length === 1 && !unread ? "'s" : "s'"} ${agents.map(findingStatementText).join("; ")}${more} outvoted by the source's ${findingStatementText(src)}, which wins`
      : said || "an agent's level outvoted by the source's (the statements not read)";
  }
  return `a ${oneLine(snipText(f.kind, 40))} finding, a kind this server does not know${said ? `, about ${said}` : ""}`;
}
/** What a decided finding's writer wrote, as the list says it: a level stated or re-confirmed, a clear, or its answer unread. */
const findingOutcome = (f: PriorityFinding) =>
  f.outcomeUnread ? "; what its writer answered is stored in a shape this server does not read"
  : f.outcome?.outcome === "asserted" && f.outcome.assertion ? `; stated ${levelText(f.outcome.assertion.level)}`
  : f.outcome?.outcome === "unchanged" && f.outcome.assertion ? `; re-confirmed ${levelText(f.outcome.assertion.level)}`
  : f.outcome?.outcome === "cleared" ? "; cleared the operator's statement"
  : "";
/** Where a finding's decision stands: pending, moot since when, or decided by whom, when, with what note, holding it back how long. */
const findingState = (f: PriorityFinding) =>
  f.status === "pending" ? `pending since ${f.foundAt}`
  : f.status === "moot" ? `moot since ${f.mootAt ?? "?"} (its condition no longer holds)`
  : f.statusUnread ? `${oneLine(snipText(f.status, 40))}, a status this server does not know`
  : `${f.status} by ${oneLine(snipText(f.decidedBy ?? "?", 80))} at ${f.decidedAt ?? "?"}${f.note ? `: ${quoted(f.note)}` : ""}${findingOutcome(f)}${f.suppressedUntil ? `; held back until ${f.suppressedUntil}` : ""}`;
/** A finding's item in words: as the priority replies name one, or one whose kind this server does not read, as written. */
const findingItemText = (item: FindingItem | null, unread: boolean | undefined) =>
  !unread && item ? itemText(item as PriorityItem)
  : item ? `an item this server does not read (${oneLine(snipText(item.kind, 40))} ${oneLine(snipText(item.key, 80))})` : "an item this server does not read";
const findingLine = (f: PriorityFinding) => {
  const state = findingState(f);
  return `- ${oneLine(snipText(f.kind, 40))} finding ${f.id} on ${findingItemText(f.item, f.itemUnread)}: ${findingWhat(f)}. ${state[0].toUpperCase()}${state.slice(1)}.`;
};

/** The selection a refused findings cursor was made under, in words: its status and its kind. */
const madeUnder = (m: Extract<Refusal, { code: "REFUSED_CURSOR" }>["made"]) =>
  m?.list === "findings" ? `status ${m.status} and ${m.kind === null ? "every kind" : `kind ${m.kind}`}` : "another status or kind";
export const renderPriorityFindings = (o: Outcome<FindingsListed>): Reply => render(o, (v) => {
  const which = `${v.status === "all" ? "" : `${v.status} `}priority finding`;
  const of = v.kind ? ` of kind ${v.kind}` : "";
  if (v.total === 0) return `No ${which}s${of}.`;
  const total = `${v.total} ${which}${v.total === 1 ? "" : "s"}${of}`;
  if (v.findings.length === 0) return `${total}; none after the cursor given.`;
  // A page that is not every finding names its place in the listing as it stands, and the cursor while more follow.
  const page = v.findings.length < v.total ? `; findings ${v.before + 1}–${v.before + v.findings.length} of ${v.total}${v.cursor ? `; pass after: ${v.cursor} for more` : ""}` : "";
  return [
    `${total}${page}:`,
    ...v.findings.map(findingLine),
    ...(v.findings.some((f) => f.status === "pending")
      ? ["An operator key decides each with review_priority_finding: accept with a level (or clear), or reject. Nothing changes a priority until then."] : []),
  ].join("\n");
}, (r) => r.code === "REFUSED_CURSOR"
  ? r.reason === "filters"
    ? `Refused: \`after\` was made under ${madeUnder(r.made)} — pass it with the status and kind it came with, or leave it out to start from the first page.`
    : "Refused: `after` is not a list_priority_findings cursor — pass the `cursor` a previous page ended with, as it was given, or leave it out to start from the first page."
  : unknownRefusal(r), AS_JSON);

export function renderReviewPriorityFinding(o: Outcome<FindingReviewed, FindingReviewCode>): Reply {
  return render(o, (v) => {
    const lead = `${v.status === "accepted" ? "Accepted" : "Rejected"} the ${oneLine(snipText(v.kind, 40))} finding ${v.id}${v.kindUnread ? " (a kind this server does not know)" : ""} on ${findingItemText(v.item, v.itemUnread)}`;
    // The item the statements are measured against: none when it was not read, so each statement names its own.
    const asked = v.itemUnread || !v.item ? null : (v.item as PriorityItem);
    const held = v.suppressedUntil ? ` The same finding is held back until ${v.suppressedUntil} while its statements stand.` : "";
    if (v.status === "rejected") return `${lead}: no priority was changed.${held}`;
    if (v.answerUnread) return `${lead}: the decision is recorded, but what its writer answered is in a shape this server does not read — priority_history shows the item's statements.${held}`;
    const winner = winnerText({ winner: v.winner, winnerShown: true }, v.outcome === "cleared" ? null : v.assertion?.id ?? null, asked);
    if (v.outcome === "cleared") {
      return `${lead}: cleared your statement${v.closed.length > 1 ? `s — ${closedList(v.closed, asked)} —` : v.closed.length ? `, ${closedList(v.closed, asked)},` : ""} which stay${v.closed.length > 1 ? "" : "s"} in the history.${winner}${held}`;
    }
    const said = v.assertion ? statementText(v.assertion) : "?";
    return v.outcome === "unchanged"
      ? `${lead}: your statement already says this — ${said} — so it stands re-confirmed and nothing was written to it.${winner}${held}`
      : `${lead}: stated ${said}.${v.closed.length ? ` It replaces your earlier statement${v.closed.length === 1 ? "" : "s"}, ${closedList(v.closed, asked)}, which stay${v.closed.length === 1 ? "s" : ""} in the history.` : ""}${winner}${held}`;
  }, (r) => r.code === "REFUSED_NOT_OPERATOR" && r.unidentified
      ? `Refused: only a key the operator classified \`operator\` may decide a priority finding, known by its agent id, and this call (${snipText(r.key, 80)}) reached the brain with none; call with the operator's own key.`
    : r.code === "REFUSED_NOT_OPERATOR" ? notOperatorText(r, "Refused: only a key the operator classified `operator` may decide a priority finding.")
    : r.code === "PRIORITY_UNATTRIBUTED"
      ? `Refused: the operator's key is known by its agent id, which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
    : r.code === "WRITE_SCOPE_REQUIRED" ? `Refused: ${oneLine(snipText(r.key, 80))} has no write scope; a priority finding is decided by the operator's write key.`
    : r.code === "NOT_FOUND" ? `Refused: the brain holds no priority finding ${r.id}; list_priority_findings gives each one's id.`
    : r.code === "REFUSED_FINDING_INPUT" || r.code === "REFUSED_PRIORITY_INPUT" ? `Refused: ${oneLine(snipText(r.message, 300)).replace(/\.?$/, ".")}`
    : r.code === "REFUSED_FINDING_DECISION"
      ? r.problem === "NOT_PENDING"
        ? r.statusUnread
          ? `Refused: finding ${r.id} is not pending: its status, ${oneLine(snipText(r.status ?? "?", 40))}, is one this server does not know; list_priority_findings with status all shows it.`
          : `Refused: finding ${r.id} is ${r.status ?? "decided"} already, not pending${r.status === "moot" ? " (its condition no longer holds)" : ""}; list_priority_findings with status ${r.status ?? "all"} shows it.`
        : r.problem === "NOTHING_TO_CLEAR"
        ? `Refused: you hold no statement on the item to clear, so nothing was decided and finding ${r.id} stays pending. State a level instead (0 for none) to outrank another maker's.`
        : `Refused: the writer refused the outcome${r.writerCode ? ` (${r.writerCode})` : ""}, so nothing was decided and finding ${r.id} stays pending.`
    : unknownRefusal(r),
  AS_JSON);
}

/** The findings' fault: a database before 142 holds neither the table nor the function, or the server's role lacks the grant. */
export const findingsHint = (msg: string): string =>
  // The table or the decision's function missing is a brain before 142; a missing column is a drifted brain, not that.
  /(?<!of )relation "(?:public\.)?priority_findings" does not exist|function (?:public\.)?review_priority_finding\([^)]*\) does not exist/i.test(msg)
    ? " — migration 142 (db/migrations/142_priority_findings.sql) is not applied"
    : /permission denied for (?:table priority_findings|function review_priority_finding)/i.test(msg)
    ? " — the server's role needs the priority group's grants on priority_findings (migration 142; db/README.md, Grants for a capturing role; migrate.ts --grant issues them)"
    : "";


// ── Open items (SMD-3665 PR 2, migration 117) ────────────────────────────────
// Each reply's value is its JSON (AS_JSON), as the priority replies': an item's text, owner and reasons are data a
// reader of the value needs. In the text they are words a key gave, quoted on one line.

const quoted = (s: string, max = 200) => JSON.stringify(oneLine(snipText(s, max)));
/** One item: its status, id, text, owner and due time. */
const itemLine = (i: OpenItem) =>
  `${i.status} item ${i.id}: ${quoted(i.text)}${i.owner ? `, owner ${quoted(i.owner, 80)}` : ""}${i.dueAt ? `, due ${dueText(i.dueAt)}` : ""}${i.plugin ? `, for ${oneLine(snipText(i.plugin.name, 64))}'s row ${quoted(i.plugin.row, 80)}` : ""}`;
const proposalLine = (p: ItemProposal) =>
  `proposal ${p.id} to close it ${p.status}${p.label ? ` (${oneLine(snipText(p.label, 40))})` : ""}${p.evidenceThoughtId ? `, shown by thought ${p.evidenceThoughtId}` : ""} by ${oneLine(snipText(p.proposer.name, 80))}`
  + `${p.reason ? `: ${quoted(p.reason)}` : ""}; ${p.decision === null ? "pending" : p.decision === "moot" ? `moot since ${p.decidedAt}` : `${p.decision} by ${oneLine(snipText(p.decider?.name ?? "", 80))} at ${p.decidedAt}`}`;
const eventLine = (e: OpenItemEvent) =>
  `- ${e.at} ${e.event === "opened" ? "opened" : e.event === "updated" ? "changed" : `set ${e.status}`} by ${oneLine(snipText(e.maker.name, 80))}`
  + `${e.proposalId ? ` (accepting proposal ${e.proposalId})` : ""}${e.reason ? `: ${quoted(e.reason)}` : ""} — then ${quoted(e.text, 120)}${e.owner ? `, owner ${quoted(e.owner, 80)}` : ""}${e.dueAt ? `, due ${dueText(e.dueAt)}` : ""}`;
const itemRefusal = (r: Refusal) =>
  r.code === "ITEM_NOT_FOUND" ? `Refused: the brain holds no open item ${r.item.key}.`
  : r.code === "ITEM_NOT_YOURS"
    ? "Refused: a capture-only key may change only an open item it opened, while no other key has changed it (or one its plugin's row stands for, through that plugin), and name as an item's origin or a close's evidence only a thought it captured."
  : r.code === "REFUSED_ITEM_INPUT" ? `Refused: ${oneLine(snipText(r.message, 300))}`
  : r.code === "READ_ONLY_KEY" ? `Refused: ${oneLine(snipText(r.key, 80))} is a read-only key, which may not open or change an item.`
  : r.code === "ITEM_UNOWNABLE" ? "Refused: this caller carries no agent id, so an item it opened could never be shown to be its own; through a plugin, open the item for the plugin's row."
  : r.code === "ITEM_UNATTRIBUTED"
    ? `Refused: a capture-only key's own items are known by its agent id, which ${r.cause === "registry_away" ? "the agent registry did not give just now; retry shortly" : r.cause === "registry_unknown" ? "this server holds none for this key; ask the operator to check its registry row" : "the agent registry cannot give this server until an operator acts (the server's log says why)"}.`
  : r.code === "ORIGIN_NOT_FOUND" ? `Refused: the brain holds no thought ${r.thought} to read the item from.`
  : r.code === "EVIDENCE_NOT_FOUND" ? `Refused: the brain holds no thought ${r.thought} to cite as evidence.`
  : r.code === "ITEM_SETTLED" ? `Refused: open item ${r.item} is ${r.status} already; reopen it (set_item_status) before proposing its close.`
  : r.code === "PROPOSAL_NOT_FOUND" ? `Refused: the brain holds no proposed close ${r.proposal}.`
  : r.code === "PROPOSAL_DECIDED" ? `Refused: proposal ${r.proposal} is ${r.decision} already.`
  : r.code === "PROPOSAL_YOURS" ? `Refused: proposal ${r.proposal} is yours; another key accepts it. Withdraw it by rejecting it, or settle the item yourself.`
  : r.code === "CONFIRM_NOT_YOURS" ? `Refused: open item ${r.item} was proposed, not stated; a write key confirms it. A capture-only key may dismiss it (dropped).`
  : unknownRefusal(r);

export const renderOpenItem = (o: Outcome<OpenItemResult, OpenItemCode>): Reply => render(o, (v) =>
  v.outcome === "opened" && v.item ? `Opened ${itemLine(v.item)}.`
  : v.item ? `That item is already in this brain — ${itemLine(v.item)} — so nothing was written.${v.note ? ` ${oneLine(snipText(v.note, 200))}` : ""}`
  : "An item for this is already in this brain, and not yours to be shown; nothing was written.",
  itemRefusal, AS_JSON);

export const renderUpdateItem = (o: Outcome<UpdateItemResult, UpdateItemCode>): Reply => render(o, (v) =>
  v.outcome === "updated" ? `Changed it: ${itemLine(v.item)}.` : `It already says this — ${itemLine(v.item)} — so nothing was written.`,
  itemRefusal, AS_JSON);

export const renderSetItemStatus = (o: Outcome<SetItemStatusResult, SetItemStatusCode>): Reply => render(o, (v) =>
  v.outcome === "changed"
    ? `Set it ${v.item.status}: ${itemLine(v.item)}.${v.mooted ? ` ${v.mooted === 1 ? "One close proposed on it is" : `${v.mooted} closes proposed on it are`} moot now.` : ""}`
    : `It is ${v.item.status} already — ${itemLine(v.item)} — so nothing was written.`,
  itemRefusal, AS_JSON);

export const renderProposeItemClose = (o: Outcome<ProposeItemCloseResult, ProposeItemCloseCode>): Reply => render(o, (v) =>
  v.outcome === "proposed"
    ? `Proposed: ${proposalLine(v.proposal)}, on ${itemLine(v.item)}. Another key accepts or rejects it (decide_item_close).${v.replaced ? ` It withdraws your earlier proposal ${v.replaced.id}.` : ""}`
    : `Your proposal with that evidence is pending already — ${proposalLine(v.proposal)} — so nothing was written.`,
  itemRefusal, AS_JSON);

export const renderDecideItemClose = (o: Outcome<DecideItemCloseResult, DecideItemCloseCode>): Reply => render(o, (v) =>
  v.outcome === "accepted" ? `Accepted ${proposalLine(v.proposal)}. The item is ${v.item.status}: ${itemLine(v.item)}.` : `Rejected ${proposalLine(v.proposal)}. The item stands: ${itemLine(v.item)}.`,
  itemRefusal, AS_JSON);

export const renderItemHistory = (o: Outcome<ItemHistoryResult, ItemHistoryCode>): Reply => render(o, (v) =>
  [
    `${itemLine(v.item)}; first said ${v.item.notedAt}${v.item.originThoughtId ? ` in thought ${v.item.originThoughtId}` : ""}, opened by ${oneLine(snipText(v.item.openedBy.name, 80))}${v.item.closedAt ? `, settled ${v.item.closedAt}` : ""}.`,
    `Every change, oldest first (${v.events.length}):`,
    ...v.events.map(eventLine),
    ...(v.proposals.length ? [`Closes proposed (${v.proposals.length}):`, ...v.proposals.map((p) => `- ${proposalLine(p)}`)] : []),
  ].join("\n"),
  itemRefusal, AS_JSON);

/** The open item a thought's due time came from (migration 125), said after it. */
const fromItem = (d: Record<string, unknown>) => (d.due_from === "from_items" ? ` (open item ${d.item ?? "?"})` : "");
/** One of 122's terms behind an agenda item's place, in words. */
const agendaTerm = (t: PriorityTerm): string => {
  const d = t.detail;
  if (t.term === "level") return levelText(Number(d.level));
  // A thought's level read from an open item opened from it (migration 125, SMD-4149).
  // A stated None is a statement, not an unknown (SMD-3668 PR 2's review pass 3).
  if (t.term === "from_items") return `${Number(d.level) === 0 ? "stated " : ""}${levelText(Number(d.level))} from open item ${d.item ?? "?"}`;
  if (t.term === "inherited") {
    const f = d.from as { kind?: string; key?: string; level?: number; hops?: number } | undefined;
    return `inherited ${t.value} from ${f?.kind === "item" ? "open item" : f?.kind ?? "?"} ${f?.key ?? "?"} (${levelText(Number(f?.level))}, ${f?.hops} hop${f?.hops === 1 ? "" : "s"})`;
  }
  if (t.term === "unknown") return `no priority stated (read as ${t.value})`;
  if (t.term === "urgency") return `+${t.value} due ${typeof d.due_at === "string" ? dueText(d.due_at) : "soon"}${fromItem(d)}`;
  if (t.term === "overdue") return `+${t.value} overdue, due ${typeof d.due_at === "string" ? dueText(d.due_at) : "?"}${fromItem(d)}`;
  if (t.term === "unblocks") return `+${t.value} unblocks ${d.count}`;
  return `${t.term} ${t.value}`;
};

/** A priorities read that failed, said once per reply (SMD-3668 PR 2), as a failed claims read is. */
const PRIORITY_UNREAD_WHY = "The priorities of the items named here could not be read (for instance, a brain before migration 122, or a server role without its grants): a result";
const PRIORITY_UNREAD = `⚠ ${PRIORITY_UNREAD_WHY} without a \`Priority\` line may still name an item that matters.`;
const PRIORITY_UNREAD_COMPAT = `${PRIORITY_UNREAD_WHY} whose title has no \`[priority: …]\` may still name an item that matters.`;
const PRIORITY_UNREAD_TITLE = "[priority not read] ";
/** How many prioritised items a title names: the rest counted, the field keeping them all. */
const PRIORITY_IN_TITLE = 2;
/**
 * An unreviewed mark in words (SMD-3671 PR 3): the statement under review — its level and maker, when read (review
 * pass 1: it need not be the statement setting the level shown) — how long ago it was made, and that no operator has
 * decided sleep's finding on it. Null for none, and for a mark not read (said once a reply). A finding whose
 * statements' times were not read is said unreviewed alone.
 */
const markText = (u: UnreviewedMark | undefined): string | null => {
  if (!u) return null;
  // A key's name, another key's words: quoted and cut, as a holder's and a blocker's are (review pass 4), so a name like
  // `bot]; claimed by op` cannot forge a note in an agenda line's brackets.
  const who = u.level !== null && u.maker ? `${levelText(u.level)} by ${quoted(u.maker, 80)}` : null;
  const age = u.days === null ? null : `stated ${u.days === 0 ? "today" : `${u.days} day${u.days === 1 ? "" : "s"} ago`}`;
  return [who, age, "unreviewed"].filter(Boolean).join(", ");
};
/**
 * An override mark in words (SMD-5390 PR 2): the newest differing agent's maker (quoted and cut, a key's name, as the
 * unreviewed mark's is) and level, the rest and any not read counted, against the source's level, which wins until an
 * operator decides. The newest is the last the value lists, as 172 lists the agents oldest first (review pass 2: the
 * maintainer's choice, as the unreviewed mark names its newest statement; the session that just stated its level sees
 * itself named). When the newest was not read (`newestUnread`, review pass 3), the last read is an older agent, so
 * nobody is named and the agents are counted alone. One clause with no semicolon, so it sits in an agenda line's
 * bracketed notes. Null for none, and for a mark not read (said once a reply).
 */
const overrideMarkText = (o: OverrideMark | undefined): string | null => {
  if (!o) return null;
  const newest = o.newestUnread ? undefined : o.agents.at(-1);
  const all = o.agents.length + o.agentsUnread;
  const more = all - 1;
  const agent = newest
    ? `${newest.maker ? quoted(newest.maker, 80) : "an agent"} says ${newest.level === null ? "another level" : levelText(newest.level)}${more ? ` (and ${more} more agent${more === 1 ? "" : "s"})` : ""}`
    : all > 1 ? `${all} agents state other levels` : "an agent states another level";
  return `override pending: ${agent}, the source's ${o.source?.level == null ? "level" : levelText(o.source.level)} wins until an operator decides (review_priority_finding)`;
};
/** An item's marks in words, the unreviewed mark's then the override mark's (SMD-5390 PR 2). */
const marksText = (m: Marks | null | undefined): string[] =>
  m ? [markText(m.unreviewed), overrideMarkText(m.override)].filter((t): t is string => t !== null) : [];
/**
 * An item's marks after its priority, `, … unreviewed, override pending: …`; a level source's in brackets after it
 * (review pass 1), `, ` between two as after an item (review pass 3: `; ` read as a new term to anything splitting a
 * line's terms on it).
 */
const markWords = (m: Marks): string => marksText(m).map((t) => `, ${t}`).join("");
const sourceWords = (m: Marks | null | undefined): string => { const t = marksText(m); return t.length ? ` (${t.join(", ")})` : ""; };
/** What "unreviewed" means, said once a reply that marks an item (SMD-3671 PR 3), as the claimed line's key is. */
const UNREVIEWED_KEY = "Unreviewed: sleep's priority review found that statement stale (older than its window, with nothing done on the item since) and no operator has decided the finding yet (list_priority_findings, review_priority_finding). A mark, not a weight: it moves no order. It lags the review, which runs at most every 6 hours, and with sleep off nothing is marked.";
/** What "override pending" means, said once a reply that marks an item (SMD-5390 PR 2), as UNREVIEWED_KEY is. */
const OVERRIDE_KEY = "Override pending: an agent's stated level differs from the source's (a key declared a priority source, such as board-sync's copy of the board), which wins over an agent's, and no operator has decided the override finding yet (list_priority_findings lists it; review_priority_finding accepts it, stating the level, or rejects it). A mark, not a weight: it moves no order.";
/** The marks a failed read left, said once a reply (SMD-3671 PR 3), as a failed priorities read is; marks past the read's reach are named on their result instead (`unreviewedUnchecked`). */
const UNREVIEWED_UNREAD_WHY = "Whether these priorities are unreviewed or overridden could not be read (for instance, a brain before migration 142, or a server role without SELECT on priority_findings): one not marked may still be.";
const UNREVIEWED_UNREAD = `⚠ ${UNREVIEWED_UNREAD_WHY}`;
/** A result whose priorities may carry marks: its items', their sources', and the items no read reached. */
type MarkedResult = { priority?: readonly PriorityOn[] | null; unreviewedUnchecked?: readonly MarkItem[] };
type MarkFacts = { marked: boolean; overridden: boolean; failed: boolean };
/** Marks to weigh together, and the items among them past the read's reach. */
type MarkGroup = { marks: readonly Markable[]; unchecked?: readonly MarkItem[] };
/** Search's results as mark groups, one a result; an agenda's or a board's items, one an item. */
const hitGroups = (hits: readonly MarkedResult[]): MarkGroup[] => hits.map((h) => ({ marks: h.priority ?? [], unchecked: h.unreviewedUnchecked }));
const itemGroups = (items: readonly AgendaItem[]): MarkGroup[] => items.map((i) => ({ marks: [i], unchecked: i.unreviewedUnchecked }));
/**
 * Marks' facts (review passes 1 and 3), one rule for every surface: whether any is marked unreviewed, or overridden
 * (SMD-5390 PR 2), and whether a read failed — an item whose mark is null and is not among those past the read's
 * reach, which is no failure and no grant's fault.
 */
const markFacts = (groups: readonly MarkGroup[]): MarkFacts => ({
  marked: groups.some((g) => g.marks.flatMap(marksOn).some((m) => !!m.mark)),
  overridden: groups.some((g) => g.marks.flatMap(marksOn).some((m) => !!m.override)),
  failed: groups.some((g) => showsFailure(g.marks, g.unchecked)),
});
/** Items not checked, past the read's reach, in the words search's line and the agenda's use. */
const uncheckedWords = (n: number) => `unreviewed or overridden not checked on ${n} item${n === 1 ? "" : "s"}: past the read's reach`;
/** The marks' lines a reply says once: each mark's key where one is marked, the unread note, in its surface's words, where a read failed. */
const unreviewedNotes = (f: MarkFacts, unread = UNREVIEWED_UNREAD): string[] =>
  [f.marked ? UNREVIEWED_KEY : null, f.overridden ? OVERRIDE_KEY : null, f.failed ? unread : null].filter((x): x is string => x !== null);
/** The compat pair's (search, fetch) unreviewed lines, once a reply, as `priorityNote` is (review pass 1). */
const unreviewedCompat = (hits: readonly MarkedResult[]) => {
  const said = unreviewedNotes(markFacts(hitGroups(hits)), UNREVIEWED_UNREAD_WHY);
  return said.length ? { unreviewedNote: said.join(" ") } : {};
};
/** A term's words with the mark of the source it names (a level read from an open item, or inherited), as search's and the agenda's lines say it. */
const sourcedTerm = (s: Pick<Markable, "fromItem" | "inheritedFrom">, t: PriorityTerm, words: string) =>
  `${words}${t.term === "from_items" ? sourceWords(s.fromItem) : t.term === "inherited" ? sourceWords(s.inheritedFrom) : ""}`;
/** Who an item is to the result it labels: the result itself (a ticket's own row said as its ticket), or a ticket it names. */
const priorityWho = (p: PriorityOn) => (p.self ? (p.kind === "ticket" ? `this ticket's row (${p.key})` : "this thought") : `ticket ${p.key}`);
/**
 * A result's prioritised items in words (SMD-3668 PR 2): each one's effective priority and the terms behind it, as the
 * agenda says them (the level stated, read from an open item (SMD-4149) or inherited, the urgency or overdue its due
 * time adds, what it unblocks), and whether it is settled (a finished ticket keeps its level, its urgency and unblocks
 * dropped) or waiting. A title's say the level and whether it is due or overdue, for the first two. The rest counted, the tickets not read counted. Null
 * when there is nothing to say.
 */
function priorityWords(priority: readonly PriorityOn[] | null | undefined, more = 0, notRead = 0, title = false, marksCut = 0): string | null {
  const all = priority ?? [];
  const shown = title ? all.slice(0, PRIORITY_IN_TITLE) : all;
  const rest = all.length - shown.length + more;
  const unread = notRead > 0 ? `${notRead} more ticket${notRead === 1 ? "" : "s"} it names not read` : "";
  if (!shown.length) return title || !unread ? null : `none known on the items read; ${unread}.`;
  const state = (p: PriorityOn) => `${p.settled ? ", settled" : ""}${p.waiting && p.notBefore ? `, not before ${p.notBefore}` : ""}${markWords(p)}`;
  // A stated None is a statement, not an unknown (review pass 3: "none (0)" read as "no priority known").
  const stated = (level: number) => `${level === 0 ? "stated " : ""}${levelText(level)}`;
  const term = (t: PriorityTerm) => (t.term === "level" && Number(t.detail.level) === 0 ? `stated ${agendaTerm(t)}` : agendaTerm(t));
  // A level's source carries its own mark, said on the term that names it (SMD-3671 PR 3 review pass 1).
  const sourced = (p: PriorityOn) => (t: PriorityTerm) => sourcedTerm(p, t, term(t));
  const one = (p: PriorityOn) => {
    if (title) {
      const inherited = p.terms.find((t) => t.term === "inherited");
      // The inherited level after its hops, then the level it came from (review pass 1: "high (3) inherited from ticket SMD-1" read as SMD-1 High).
      const from = p.inheritedFrom;
      const level = p.level !== null ? stated(p.level)
        : p.fromItem ? `${stated(p.fromItem.level)} from open item ${p.fromItem.key}${sourceWords(p.fromItem)}`
        : `${levelText(Number(inherited?.value))}, inherited from ${from ? `${levelText(from.level)} ${from.kind === "item" ? "open item" : from.kind} ${from.key}${sourceWords(from)}` : "?"}`;
      // What it unblocks, which orders it too (review pass 3: a High before an Urgent, the reason unshown).
      return `${priorityWho(p)} ${level}${p.overdue ? `, overdue${p.dueAt ? ` (due ${dueText(p.dueAt)})` : ""}` : p.urgency > 0 && p.dueAt ? `, due ${dueText(p.dueAt)}` : ""}${p.unblocks > 0 ? `, unblocks ${p.unblocks}` : ""}${state(p)}`;
    }
    return `${priorityWho(p)} at ${p.effective} (${p.terms.map(sourced(p)).join("; ")})${state(p)}`;
  };
  const words = `${shown.map(one).join("; ")}${rest > 0 ? `; and ${rest} more` : ""}${unread ? ` (+${unread})` : ""}`;
  // Marks past the unreviewed read's reach: not checked, which is no read failing (review pass 1).
  const cut = marksCut > 0 ? ` (${uncheckedWords(marksCut)})` : "";
  return title ? words : `${words}${cut}.`;
}
/** Why an agenda row stands above a better score (SMD-4594): what it gates, its own due time, or both; none for a row nothing moved. */
function movedNotes(i: AgendaItem): string[] {
  const moved = i.movedBy ?? [];
  const byScore = i.scoreRank != null && i.rank < i.scoreRank ? ` (place ${i.scoreRank} by score)` : "";
  const g = i.gates;
  const gated = g && moved.includes("gates")
    ? `ahead because it ${g.hops === 1 ? "blocks" : "gates"} ${quoted(g.key, 80)}, ${levelText(g.level)}${g.dueAt ? `, due ${dueText(g.dueAt)}` : ""}${g.hops > 1 ? `, ${g.hops} links on` : ""}${byScore}`
    : null;
  const due = moved.includes("due") ? `ahead by its own due time, read before what it unblocks${gated ? "" : byScore}` : null;
  return [gated, due].filter((n): n is string => n !== null);
}
/**
 * The agenda's blocked items at or above its first row's level (SMD-4594, migration 157): a heading, then a line each,
 * naming the rows to start to free it. A key, a title and a blocker are other systems' words: quoted and cut.
 */
function blockedAboveLines(b: AgendaBlockedAbove | null | undefined, shown: number): string[] {
  if (!b || b.total === 0) return [];
  // A level that is no whole number (an inherited one under a call's own hop weight) has no word (review pass 1).
  const lv = (n: number) => (Number.isInteger(n) ? levelText(n) : String(n));
  const more = (n: number) => (n > 0 ? ` and ${n} more` : "");
  const head = `Blocked${b.floor === null ? ", with nothing to start in this scope" : `, at or above the first row's level (${lv(b.floor)})`}: ${b.total}${b.items.length < b.total ? `, the first ${b.items.length} named` : ""}.`;
  return [head, ...b.items.map((i) => {
    const what = i.kind === "ticket" ? `ticket ${quoted(i.key, 80)}${i.status ? ` (${quoted(i.status, 40)})` : ""}` : `open item ${quoted(i.key, 80)}`;
    const other = i.roots - i.startableTotal;
    const start = i.startable.length
      ? `start ${i.startable.map((s) => `${quoted(s.key, 80)} (place ${s.rank}${s.hops > 1 ? `, ${s.hops} links back` : ""}${s.rank > shown ? ", past this list" : ""})`).join(", ")}${more(i.startableTotal - i.startable.length)}`
      : "nothing to start";
    const held = other > 0 ? `; ${other} more blocker${other === 1 ? "" : "s"} behind it ${other === 1 ? "is" : "are"} not on this list (claimed, started, not yet startable or out of scope)`
      : "";
    // A blocker no order of work finishes (review pass 2): a root elsewhere does not free the item, so it is said
    // beside what to start. An item with no root at all has every blocker so, and says it the same way (review pass 3).
    const stuck = i.noWayOut.length ? `; no way through ${i.noWayOut.slice(0, 5).map((k) => quoted(k, 80)).join(", ")}${more(i.noWayOut.length - 5)}: blockers there block each other` : "";
    // The level compared with the floor, and whose it is when the item states none (review pass 1).
    const level = i.level !== null ? levelText(i.level) : i.inheritedFrom ? `${lv(i.counted)} inherited from ${quoted(i.inheritedFrom.key, 80)}` : `no priority stated (read as ${i.counted})`;
    // A live claim on it (review pass 1: read and never said, so the line said "start" for work someone holds).
    const claimed = i.claimed.length ? `; claimed by ${i.claimed.map((c) => quoted(c.holder, 80)).join(", ")}` : "";
    return `- ${what} ${quoted(i.title)} — ${i.effective}, ${level}${i.overdue ? ", OVERDUE" : i.dueAt ? `, due ${dueText(i.dueAt)}` : ""}: ${start}${held}${stuck} [blocked by ${i.blockers.slice(0, 10).map((k) => quoted(k, 80)).join(", ")}${more(i.blockers.length - 10)}${claimed}]`;
  })];
}
/** How one ticket stands to `b`, in words (SMD-4517 PR 2): the verb phrase after the ticket's key. */
const standsWords = (rel: NeighbourRelation, b: string): string => {
  switch (rel) {
    case "parent": return `is the parent of ${b}`;
    case "child": return `is a child of ${b}`;
    case "blocks": return `blocks ${b}`;
    case "blocked_by": return `is blocked by ${b}`;
    case "relates_to": return `relates to ${b}`;
    case "duplicate": return `duplicates ${b}`;
    case "original": return `is the original ${b} duplicates`;
  }
};
/**
 * Where a claim's holder last said it works (migration 167, SMD-5193 PR 3), its worktree and branch, quoted as the
 * other keys' words they are; "" where neither was recorded or the answer carries none (the agenda's notes). Neither
 * is cut: 167 bounds them at 200 and 255 characters (review pass 1). Quoting escapes a quote mark or a backslash,
 * folds white space and line breaks and drops invisible marks, so the value, not the line, is the name to copy
 * (review pass 2).
 * The session is in the value alone: an id says nothing in a line.
 */
const claimPlaceWords = (c: { worktree?: string | null; branch?: string | null }): string =>
  `${c.worktree ? ` in worktree ${quoted(c.worktree, 200)}` : ""}${c.branch ? ` on branch ${quoted(c.branch, 255)}` : ""}`;
/**
 * A claim on a neighbour in words: live until its lease ends, or lapsed and never released; its piece, its place where
 * the answer carries one, and its state when it waits on the maintainer or is parked. Its holder and piece are other
 * keys' words, quoted.
 */
const neighbourClaimWords = (c: NeighbourClaim): string => {
  // A piece names a PR of a ticket ("PR 2b-1"): 40 characters keep every one seen, and a board line short. The
  // claim's place follows it (claimPlaceWords).
  const piece = `${c.piece ? ` (piece ${quoted(c.piece, 40)})` : ""}${claimPlaceWords(c)}`;
  // Where the state comes from, as the claimed label says it (review pass 1: a week's lease, every open PR's, read as
  // waiting with no stamp behind it).
  const w = c.waiting;
  const waits = w?.state === "maintainer" || w?.state === "parked" ? `, ${WAITING_WORDS[w.state]}${w.source === "lease" ? " (from its lease, not a stamp)" : ""}` : "";
  return c.state === "lapsed"
    ? `a lapsed claim by ${quoted(c.holder, 80)}${piece}, never released`
    : `claimed by ${quoted(c.holder, 80)}${piece} until ${c.expiresAt}${waits}`;
};
/** At most this many claims said for one neighbour, and this many neighbours for one row, the rest counted. */
const NEIGHBOUR_CLAIMS_SAID = 2;
const NEIGHBOURS_SAID = 3;
/**
 * The lines a list of rows takes when its claimed neighbours' notes were not read (SMD-4517 PR 2): out of time or
 * failed, every row's note is null (none where claims could not be read, which the claims line says); or read without
 * their claims' waiting state, said only where a row says a live claim (saidClaims).
 */
function neighbourNotes(unread: NeighboursUnread | null | undefined, waitingUnread: WaitingUnread | null | undefined, rows: readonly { claimedNeighbours?: readonly AgendaNeighbour[] | null }[]): string[] {
  // Claims not readable: the claims line says it, and that no neighbour is noted.
  if (unread === "claims_unread") return [];
  if (unread) {
    return [`Claimed neighbours were not read (${unread === "deadline" ? "out of the read's time" : "the read failed; the server's log says why"}): no row says whether a ticket near it is under a claim.`];
  }
  // Only where a row says a live claim (review passes 2 and 3): a lapsed claim's state is never said, nor a claim's
  // past the first few, so with no live claim said no waiting state was missed.
  if (waitingUnread && rows.some((r) => saidClaims(r.claimedNeighbours).some((c) => c.state === "live"))) {
    return [`The claimed neighbours' waiting states could not be read (${waitingUnread === "before_158" ? "this brain predates migration 158" : "the server's database role may not read work_claim_waits"}): a claim waiting on the maintainer, or parked, is said as any live claim.`];
  }
  return [];
}
/** The claims a row's note says: the first NEIGHBOUR_CLAIMS_SAID of each of its first NEIGHBOURS_SAID neighbours. */
const saidClaims = (ns: readonly AgendaNeighbour[] | null | undefined): NeighbourClaim[] =>
  (ns ?? []).slice(0, NEIGHBOURS_SAID).flatMap((n) => n.claims.slice(0, NEIGHBOUR_CLAIMS_SAID));
/**
 * A row's claimed neighbours as one note (SMD-4517 PR 2): each neighbour, how it stands to this ticket (at two links,
 * through the settled ticket between, for a value that holds one: since SMD-5415 the read leaves those out of the note,
 * core/neighbours.ts neighboursOf), and its first NEIGHBOUR_CLAIMS_SAID claims, the rest counted; the first
 * NEIGHBOURS_SAID neighbours said and the rest counted, with `more` the ones a reply's budget already left out and
 * `moreLapsed` how many of those hold a lapsed claim. Those counted say how many hold a lapsed claim (the maintainer's
 * call, review pass 3), and any lapsed claim, said or counted, brings the paused-work hint. Keys are ticket keys (the
 * read holds them to the shape), not quoted.
 */
function neighbourNote(ns: readonly AgendaNeighbour[] | null | undefined, more = 0, moreLapsed = 0): string | null {
  if (!ns?.length) return null;
  const one = (n: AgendaNeighbour) => {
    const how = n.via ? `${standsWords(n.relation, n.via.key)} (settled), which ${standsWords(n.via.relation, "this ticket")}` : standsWords(n.relation, "this ticket");
    const claims = n.claims.slice(0, NEIGHBOUR_CLAIMS_SAID).map(neighbourClaimWords).join(" and ");
    // Past those said, and those a reply's budget already left out (its `claimsMore`).
    const rest = Math.max(0, n.claims.length - NEIGHBOUR_CLAIMS_SAID) + (n.claimsMore ?? 0);
    return `${n.key}, which ${how}, ${claims}${rest > 0 ? ` and ${rest} more claim${rest === 1 ? "" : "s"}` : ""}`;
  };
  const left = Math.max(0, ns.length - NEIGHBOURS_SAID) + more;
  const leftLapsed = ns.slice(NEIGHBOURS_SAID).filter((n) => n.claims.some((c) => c.state === "lapsed")).length + moreLapsed;
  const counted = left === 0 ? "" : `; and ${left} more${leftLapsed === 0 ? "" : leftLapsed === left ? `, ${left === 1 ? "with" : "each with"} a lapsed claim` : `, ${leftLapsed} with a lapsed claim`}`;
  // The paused-work hint wherever a lapsed claim is said, or counted (review passes 1 and 3).
  const lapsed = leftLapsed > 0 || saidClaims(ns).some((c) => c.state === "lapsed");
  return `claimed neighbour${ns.length + more === 1 ? "" : "s"}: ${ns.slice(0, NEIGHBOURS_SAID).map(one).join("; ")}${counted}: ${lapsed ? "check before starting, a lapsed claim may be work paused elsewhere" : "check before starting"}`;
}

/**
 * claimed_neighbours (SMD-5137): one ticket's claimed neighbours in the agenda note's words, every one and every claim
 * said (a read of one ticket needs no budget), the nearest first; none said as none for a ticket the brain holds, and
 * as not known for one it does not. The waiting state not read is a line where a live claim is said. The value is the
 * JSON. A ticket that is no ticket key, which the op refuses before any read, is still quoted on one line (a guard).
 */
export const renderClaimedNeighbours = (o: Outcome<ClaimedNeighboursResult, ClaimedNeighboursCode>): Reply => render(o, (v) => {
  const t = /^[A-Z][A-Z0-9]*-[0-9]+$/.test(v.ticket) ? v.ticket : quoted(v.ticket, 80);
  // What the brain's links show, as synced from the board (review pass 1: the words had said it as a fact of the board).
  // SMD-5137 PR 2: a ticket the brain holds no row of its own for is said apart from none, never as none. Neighbours
  // other links reach are still listed, under a line saying there may be more (review pass 1: they were left out).
  // `known` absent is an answer from a server before PR 2, which said nothing of it either.
  const why = "(for example, board-sync has not taken it in, it is no ticket of this board, or its row was deleted or forgotten)";
  if (v.known === false && v.neighbours.length === 0) return `The brain holds no row of its own for ${t} ${why}, so whether a ticket near it is claimed is not known here.`;
  const unknownLine = `The brain holds no row of its own for ${t} ${why}, so a ticket near it may be claimed beyond those below.`;
  if (v.neighbours.length === 0) return `The brain's links show no ticket near ${t} holding an unreleased claim (one link away, or two through a Done, Canceled or Duplicate ticket).`;
  const lines = [...(v.known === false ? [unknownLine] : []), `${t} has ${v.neighbours.length} claimed neighbour${v.neighbours.length === 1 ? "" : "s"}, the nearest first:`,
    ...v.neighbours.map((n) => {
      const how = n.via ? `${standsWords(n.relation, n.via.key)} (settled), which ${standsWords(n.via.relation, "this ticket")}` : standsWords(n.relation, "this ticket");
      return `- ${n.key}, which ${how}: ${n.claims.map(neighbourClaimWords).join("; ")}`;
    })];
  const claims = v.neighbours.flatMap((n) => n.claims);
  lines.push(claims.some((c) => c.state === "lapsed") ? "Check each before starting: a lapsed claim, never released, may be work paused elsewhere." : "Check each before starting.");
  if (v.waitingUnread && claims.some((c) => c.state === "live")) {
    lines.push(`Their waiting states could not be read (${v.waitingUnread === "before_158" ? "this brain predates migration 158" : "the server's database role may not read work_claim_waits"}): a claim waiting on the maintainer, or parked, is said as any live claim.`);
  }
  return lines.join("\n");
}, (r) => r.code === "CLAIMS_UNREADABLE"
  ? "Refused: this server's database role cannot read claims (the claims group), so a ticket's claimed neighbours are not known here"
  : r.code === "REFUSED_CLAIM_INPUT" ? `Refused: ${oneLine(snipText(r.message, 240))}`
  : unknownRefusal(r), AS_JSON);

/** One agenda item's line: its place, what it is (a ticket's status quoted), its score, the terms behind it, and notes. Shared with plan_context's board (SMD-2684). */
function agendaLine(i: AgendaItem, more: { blockers: number; claimed: number; lapsedClaim: number; neighbours?: number; neighboursLapsed?: number } = { blockers: 0, claimed: 0, lapsedClaim: 0 }, now = new Date().toISOString()): string {
  // `more`: what plan_context's budget left out of this line (SMD-4191), said as "and N more"; the agenda's own lines pass none.
  const and = (n: number) => (n > 0 ? ` and ${n} more` : "");
  // A ticket's status is its board's word (124): quoted and cut, as a title is.
  const what = i.kind === "ticket" ? `ticket ${i.key}${i.status ? ` (${quoted(i.status, 40)})` : ""}` : `${i.status === "proposed" ? "proposed " : ""}open item ${i.key}`;
  const notes = [
    i.overdue ? "OVERDUE" : null,
    // A due time no urgency term states (past the week, or a level 0): said, so the due order's lead is seen (SMD-4192 review pass 1);
    // a level 0's past date said past, as 122 never calls it overdue (review pass 3).
    i.dueAt && !i.overdue && i.urgency === 0 ? `${Date.parse(i.dueAt) <= Date.parse(now) ? "was due" : "due"} ${dueText(i.dueAt)}` : null,
    // SMD-4594: the list does not follow its scores (docs/priority.md, D6), so a row above a better score says what put
    // it there (the database's `moved_by`, row against row: review passes 1 and 2): what it gates, its own due time, or
    // both. A gated item's key is a link's target, another system's free text (053): quoted and cut.
    ...movedNotes(i),
    i.claimed.length ? `claimed by ${i.claimed.map((c) => quoted(c.holder, 80)).join(", ")}${and(more.claimed)}` : null,
    i.lapsedClaim.length ? `lapsed claim by ${i.lapsedClaim.map((c) => quoted(c.holder, 80)).join(", ")}${and(more.lapsedClaim)}: check before starting` : null,
    // A blocker's identity is free text in another system (053): quoted and cut, as a title is.
    i.blockers.length ? `blocked by ${i.blockers.slice(0, 10).map((b) => quoted(b, 80)).join(", ")}${and(Math.max(0, i.blockers.length - 10) + more.blockers)}` : null,
    // SMD-3671 PR 3: sleep's pending stale finding on it, a mark: its place above is unchanged. SMD-5390 PR 2: its
    // pending override finding after it, alike.
    ...marksText(i),
    i.unreviewedUnchecked?.length ? uncheckedWords(i.unreviewedUnchecked.length) : null,
    // SMD-4517 PR 2: the claimed tickets near it, a note: its place above is unchanged.
    neighbourNote(i.claimedNeighbours, more.neighbours ?? 0, more.neighboursLapsed ?? 0),
  ].filter(Boolean);
  // A level's source carries its own mark (SMD-3671 PR 3 review pass 2), said on the term that names it.
  return `${i.rank}. ${what} ${quoted(i.title)} — ${i.effective}: ${i.terms.map((t) => sourcedTerm(i, t, agendaTerm(t))).join("; ")}${notes.length ? ` [${notes.join("; ")}]` : ""}`;
}

/**
 * The agenda (SMD-3669): one line an item — its place, what it is, its score and the terms behind it — then what was
 * left out, how many carry no priority (stated or inherited), board-sync's last heartbeat, and whether claims were
 * read. A title, a holder and a blocker are other keys' words: quoted and cut, never a line of their own.
 */
export const renderAgenda = (o: Outcome<AgendaAnswer, AgendaCode>): Reply => render(o, (v) => {
  const lines = v.items.length === 0
    ? ["Nothing on the agenda in this scope."]
    : [
        `${v.items.length} of ${v.total} item${v.total === 1 ? "" : "s"}, ${v.order !== "due" ? "most pressing first"
          // The undated named only when the list holds both kinds (review pass 2).
          : v.items.every((i) => i.dueAt === null) ? "none due, most pressing first" : v.items.some((i) => i.dueAt === null) ? "soonest due first, the undated after" : "soonest due first"}:`,
        // Wrapped: map's index must never reach agendaLine's `more`.
        ...v.items.map((i) => agendaLine(i, undefined, v.now)),
      ];
  // A call's own weights (SMD-4193), under the list or in place of one: a REST core older than this server sends none.
  if (v.weights) lines.push(`Under this call's weights, ${weightsText(v.weights)} (the rest the brain's defaults): a term may cross a level.`);
  const left = [v.leftOut.blocked ? `${v.leftOut.blocked} blocked` : null, v.leftOut.claimed ? `${v.leftOut.claimed} claimed` : null, v.leftOut.started ? `${v.leftOut.started} started (include_started lists them)` : null, v.leftOut.waiting ? `${v.leftOut.waiting} not yet startable` : null].filter(Boolean);
  if (left.length) lines.push(`Left out: ${left.join(", ")}.`);
  lines.push(...blockedAboveLines(v.blockedAbove, v.items.length));
  if (v.total) lines.push(v.unknown ? `${v.unknown} of ${v.total} carry no priority, stated or inherited (read as medium, not low).` : "Every item listed carries a priority.");
  lines.push(...unreviewedNotes(markFacts(itemGroups(v.items))));
  lines.push(...neighbourNotes(v.neighboursUnread, v.neighboursWaitingUnread, v.items));
  // The heartbeat's time is its last stamp (a pass running or idle stamps it too), so its outcome is said beside it.
  lines.push(v.boardSync ? `Board-sync last stamped ${v.boardSync.at}${typeof v.boardSync.outcome === "string" ? `, its last pass ${quoted(v.boardSync.outcome, 40)}` : ""}.` : "No board-sync heartbeat: tickets may be missing or stale.");
  if (!v.claimsRead) lines.push("Claims could not be read (the server's database role lacks the claims group): nothing was left out for a claim, no holder is named, no claimed neighbour is noted, and claimed started work counts as started.");
  else if (v.claimsLive === 0) lines.push("This brain records no live claim, so none left anything out: work claimed through another brain is not seen here.");
  return lines.join("\n");
}, (r) => r.code === "CLAIMS_UNREADABLE" ? "Refused: holder mine needs the claims this server's database role cannot read (the claims group); ask without holder"
  : r.code === "ORDER_UNAVAILABLE" ? "Refused: order due needs migration 129 (db/migrations/129_agenda_order.sql), which this brain lacks; ask with the priority order meanwhile"
  : r.code === "REFUSED_WEIGHTS" ? weightsRefusal(r)
  : unknownRefusal(r), AS_JSON);

// ── review_list (SMD-4596 PR 3, migration 159) ───────────────────────────────
// A piece, a holder's name and a stamp's note are other keys' words: each quoted or cut to one line, never a
// sentence of ours. A row's state is said in set_claim_waiting's words (waitingText), which always name the source, so
// a state read from the lease never passes for a stamp.

/** A wait in words, rounded down: under an hour, whole hours to two days, then whole days. */
const waitedWords = (seconds: number): string => {
  const h = Math.floor(seconds / 3600);
  return h < 1 ? "under an hour" : h < 48 ? `${h} hour${h === 1 ? "" : "s"}` : `${Math.floor(h / 24)} days`;
};
/** The work a review-list row is on, or waits behind: the ticket (the database holds it to a key's shape), and the piece quoted. */
const reviewWork = (ticket: string, piece: string | null) => `${oneLine(snipText(ticket, 40))}${piece ? ` piece ${quoted(piece, 100)}` : ""}`;
/** Why a ranked row stands where it does: risen, its key and the item that gave it, where the row it waits behind stands, and its queue. The work it waits behind is in its state's words (waitingText), said once. */
function reviewNotes(i: ReviewItem, places: ReadonlyMap<string, number>): string[] {
  // A level that is no whole number (an inherited one, or a call's own unknown weight) has no word.
  const lv = (n: number) => (Number.isInteger(n) ? levelText(n) : String(n));
  const g = i.gates, b = i.behind;
  const due = g?.dueAt ? `, due ${dueText(g.dueAt)}` : "";
  const front = b?.front ? places.get(b.front) : undefined;
  return [
    i.risen && i.waitedSeconds !== null ? (i.waitedSeconds < 3600 ? "risen within the hour" : `risen after ${waitedWords(i.waitedSeconds)}`) : null,
    !g ? null
      : g.from === "gated" ? `its ticket gates ${quoted(g.key, 80)}, ${lv(g.level)}${due}`
      : `${reviewWork(g.key, g.piece)} is queued behind it, ${lv(g.level)}${due}`,
    !b ? null
      : b.ring ? `that work waits behind this row in turn, a ring: ranked on its own`
      : b.deep ? `more than 10 links behind the front of its chain: ranked on its own`
      : b.front === null ? `that work is not on this list: ranked on its own`
      : `placed after ${front === undefined ? "its front" : `place ${front}`}`,
    i.queued > 0 ? `${i.queued} queued behind it` : null,
  ].filter((n): n is string => n !== null);
}
/**
 * One ranked row: its place in the order, the work and its holder, where the holder works (claimPlaceWords), the level
 * in the agenda's words, its state and wait, and why it stands there.
 */
function reviewLine(i: ReviewItem, places: ReadonlyMap<string, number>): string {
  const waited = i.waiting.source === "stamp" && i.waitedSeconds !== null ? `; it has waited ${waitedWords(i.waitedSeconds)}` : "; how long it has waited is not known";
  const notes = reviewNotes(i, places);
  return `${i.rank}. ${reviewWork(i.issue, i.piece)}, held by ${quoted(i.holder, 80)}${claimPlaceWords(i)} — ${agendaTerm(i.levelTerm)}: ${waitingText(i.waiting)}${waited}${notes.length ? ` [${notes.join("; ")}]` : ""}`;
}
/**
 * The review list: a heading with the counts, a line a ranked row, the rows of unknown state under a heading of their
 * own, and what was left out.
 */
export const renderReviewList = (o: Outcome<ReviewListAnswer, ReviewListCode>): Reply => render(o, (v) => {
  const ranked = v.items.filter((i) => i.rank !== null), unknown = v.items.filter((i) => i.rank === null);
  const places = new Map(ranked.map((i) => [i.id, i.rank as number]));
  const rise = v.riseHours === null ? "no row rises" : `a stamped row that has waited ${v.riseHours} hour${v.riseHours === 1 ? "" : "s"} or more rises to the top of its level`;
  const lines = v.ranked === 0
    ? ["No claim waits on the maintainer."]
    : [`${v.ranked} claim${v.ranked === 1 ? " waits" : "s wait"} on the maintainer${ranked.length < v.ranked ? `, the first ${ranked.length} shown` : ""}, in the order to take them (${rise}):`,
       ...ranked.map((i) => reviewLine(i, places))];
  if (v.unknown > 0) {
    lines.push(`Of unknown state: ${v.unknown}${unknown.length < v.unknown ? `, ${unknown.length === 0 ? "none" : `the first ${unknown.length}`} shown` : ""}. Each has no stamp, and no week's lease to read one from; unranked, the oldest claim first${unknown.length ? ":" : "."}`,
      ...unknown.map((i) => `- ${reviewWork(i.issue, i.piece)}, held by ${quoted(i.holder, 80)}${claimPlaceWords(i)}, claimed ${i.claimedAt} — ${agendaTerm(i.levelTerm)}`));
  }
  // A call's own weights, as the agenda says them.
  if (v.weights) lines.push(`Under this call's weights, ${weightsText(v.weights)} (the rest the brain's defaults).`);
  lines.push(v.leftOut.inWork || v.leftOut.parked
    ? `Left out: ${[v.leftOut.inWork ? `${v.leftOut.inWork} in work` : null, v.leftOut.parked ? `${v.leftOut.parked} parked` : null].filter(Boolean).join(", ")}.`
    : "No live claim was left out: none is in work or parked.");
  return lines.join("\n");
}, (r) => r.code === "REFUSED_WEIGHTS" ? weightsRefusal(r) : unknownRefusal(r), AS_JSON);

/** review_list's fault: a database before 159 has no such function; else the agenda's hint, since both read the operator's weights. */
export const reviewListHint = (msg: string): string =>
  /\breview_list\(/.test(msg) && /does not exist|could not find/i.test(msg)
    ? " — migration 159 (db/migrations/159_review_list.sql) is not applied"
    : weightSettingHint(msg);

/** A similarity to three places, rounded down, so a value under a bar never prints as the bar (0.7399 is 0.739, not 0.740). */
const simDown = (x: number): string => (Math.floor(x * 1000) / 1000).toFixed(3);

/**
 * The agenda's first rows in plan_context's compact value (SMD-5392): each row's place, key, score and whether the
 * board lists it, how many the agenda ranks and whether it read claims; or why they were not read. The text says each
 * title. Absent from the value of a REST core older than this server, which sends none.
 */
const topField = (t: PlanContextResult["board"]["top"] | undefined) => t === undefined ? {} : { top: t.read
  ? { read: true, total: t.total, claimsRead: t.claimsRead, rows: t.rows.map((r) => ({ rank: r.rank, key: r.key, effective: r.effective, onBoard: r.onBoard })) }
  : { read: false, reason: t.reason } };

/** A plan_context gap in words (SMD-2684): what the read could not find, a coverage signal, not a verdict. */
const gapWords = (g: PlanGap): string => {
  switch (g.gap) {
    case "no_knowledge": return "Nothing in the brain matched the request.";
    case "all_superseded": return `Every hit (${g.hits}) has been superseded by a newer thought: what the brain knows here may have moved on.`;
    case "ingested_only": return `Every hit (${g.hits}) is outside text an importer copied in: nothing here was said by the operator or an agent.`;
    case "semantic_unavailable": return `Semantic search was unavailable (${quoted(g.reason, 80)}): the knowledge is exact matches alone.`;
    case "little": return `Little on this: ${g.topSimilarity === null ? "no hit has a similarity (exact matches alone)" : `the best hit's similarity is ${simDown(g.topSimilarity)}`}, under ${g.bar}, where the brain was measured to hold little that bears on a request (SMD-4212, on ${quoted(g.embeddingId, 80)}). A coverage signal, not a verdict: weigh the hits.`;
    case "little_not_measured": return `A note, not a gap: whether the brain has little on this is not measured for this embedding (${quoted(g.embeddingId, 80)}; the bar was measured on ${quoted(g.measuredOn, 80)})${g.topSimilarity === null ? "; no hit has a similarity" : `; the best hit's similarity is ${simDown(g.topSimilarity)}, on that embedding's own scale`}.`;
    case "tickets_missing": return `Named but not in the brain: ${g.keys.join(", ")}${g.more ? ` and ${g.more} more` : ""}.`;
    case "tickets_not_read": return `${g.count} more ticket${g.count === 1 ? "" : "s"} the hits name not read (past the board's reach).`;
    case "trimmed": return `Cut to keep this reply readable: ${[
      g.hitText ? `${g.hitText} hit${g.hitText === 1 ? "'s" : "s'"} text to its head (fetch the id for the whole)` : null,
      g.labels ? `${g.labels} label${g.labels === 1 ? "" : "s"} or metadata item${g.labels === 1 ? "" : "s"} past a hit's first few (list_claims, relations and fetch read them)` : null,
      g.boardLabels ? `${g.boardLabels} blocker${g.boardLabels === 1 ? "" : "s"}, holder${g.boardLabels === 1 ? "" : "s"}, claimed neighbour${g.boardLabels === 1 ? "" : "s"} or their claims past a board line's first few, each line saying how many (list_claims, the agenda and the ticket read them)` : null,
      g.tickets ? `${g.tickets} open ticket${g.tickets === 1 ? "" : "s"} past the board's first 15, listed by key alone` : null,
      g.titles ? `${g.titles} title${g.titles === 1 ? "" : "s"} shortened or left off` : null,
      g.unlisted ? `${g.unlisted} settled, not yet startable or unknown ticket${g.unlisted === 1 ? "" : "s"} past the lists, counted and not named` : null,
    ].filter(Boolean).join("; ")}.`;
    case "section_unavailable": return `The board could not be read: ${g.reason === "deadline" ? "it ran out of time (the read's deadline, or a stricter statement timeout the database keeps)" : g.reason === "no_keys_scope" ? "this brain's agenda predates migration 126" : "its read failed (the server's log says why)"}; the hits name ${g.named} ticket${g.named === 1 ? "" : "s"}.`;
  }
};

/**
 * plan_context (SMD-2684): the request, then each section under its heading — the knowledge as search_thoughts' hit
 * blocks (each text fenced), the board as agenda lines, the named tickets it does not rank, the sections not
 * available here and why, the tools this key may call, and the gaps. Words from thoughts and the board are quoted or
 * fenced, never a line of their own; the value keeps ids, keys, numbers and codes.
 */
export const renderPlanContext = (o: Outcome<PlanContextResult>): Reply => render(o, (v) => {
  const k = v.knowledge;
  const literal = k.vectorFailed ? literalOnlyNote(k.vectorFailed, "plan_context") : null;
  const out: string[] = [`Plan context for ${quoted(v.request, 200)}. The brain hands over what it holds; the plan and the judgement are yours.`];
  // A text match has no ranking for current work (review pass 2): newest first.
  const order = k.vectorFailed?.matched === "text" ? "newest first, matched as one text" : "current work ranked first";
  out.push(`\n## Knowledge: ${k.hits.length} hit${k.hits.length === 1 ? "" : "s"}, ${order}${literal ? ` (${literal})` : ""}`);
  // The unreviewed lines, said once a reply: the board says only those the knowledge did not (SMD-3671 PR 3). Marks
  // the knowledge's deadline left unread are its note's to say, in the section, not the grant's hint (review passes 2, 3).
  const noteOf = (section: "knowledge" | "board") => (v.notes ?? []).find((n) => n.note === "unreviewed_not_read" && n.section === section);
  const kNote = noteOf("knowledge"), bNote = noteOf("board");
  const knowledgeMarkNotes = [...unreviewedNotes({ ...markFacts(hitGroups(k.hits)), ...(kNote?.reason === "deadline" ? { failed: false } : {}) }),
    ...(kNote?.reason === "deadline" ? ["Whether the hits' priorities are unreviewed or overridden was not all read (out of the knowledge's time), so one not marked may still be."] : [])];
  if (k.hits.length) {
    const notes: string[] = [];
    if (k.hits.some((t) => (t.claimed?.length ?? 0) > 0)) notes.push(CLAIMED_KEY);
    if (k.hits.some((t) => t.claimed === null)) notes.push(CLAIMS_UNREAD);
    if (k.hits.some((t) => t.priority === null)) notes.push(PRIORITY_UNREAD);
    if (k.hits.some((t) => t.relations === null)) notes.push(RELATIONS_UNREAD);
    // SMD-5728: a hit's valid window, marked by hitBlocks as search_thoughts' is; not read, said once as there.
    if (k.hits.some((t) => windowRead(t) === null)) notes.push(WINDOWS_UNREAD);
    notes.push(...settledNotes(k.hits));
    if (anyStale(k.hits)) notes.push(STALE_KEY);
    notes.push(...knowledgeMarkNotes);
    // A hit cut to its head says so under its text, and how to read the whole (SMD-4191).
    const blocks = hitBlocks(k.hits, literal).map((b, i) => {
      const h = k.hits[i];
      if (h.contentChars <= h.content.length) return b;
      // An exact match past the head is in the whole text, not in what is shown (review pass 1); a shown one stays said
      // as shown (review pass 2). Lower-cased as the search's ILIKE folds ASCII, which keys and quoted spans are.
      const shown = h.content.toLowerCase();
      const inHead = h.matchedNeedles.filter((n) => shown.includes(n.toLowerCase())), past = h.matchedNeedles.filter((n) => !shown.includes(n.toLowerCase()));
      // SMD-3187: each needle on one line, as hitBlocks' own Contains line has it.
      const contains = [inHead.length ? `Contains: ${needleList(inHead)}` : null, past.length ? `Contains (in the whole text, past what is shown): ${needleList(past)}` : null].filter(Boolean).join("\n");
      // A function, not a string: a quoted span holding `$'` or `$$` is a needle, never a replacement pattern (review pass 3).
      return `${past.length ? b.replace(/^Contains: .*$/m, () => contains) : b}\n… cut at ${h.content.length} of ${h.contentChars} characters: fetch ${h.id} for the whole text.`;
    });
    out.push(...notes, "", blocks.join("\n\n"));
  }
  const b = v.board;
  // The agenda's first rows (SMD-5392), whatever the request, marked as the agenda's and not the hits': each a pointer
  // to the agenda's own line (its place, key, title and score), one the board lists too saying so.
  // A REST core older than this server sends none: no section, as it read none.
  const top = b.top as PlanContextResult["board"]["top"] | undefined;
  if (top === undefined) { /* an older core's value: nothing to say */ }
  else if (!top.read) out.push(`\n## Agenda: ranked first now, whatever the request`, top.reason === "deadline" ? "Not read: it ran out of time." : "Not read: the agenda's read failed (the server's log says why).");
  else {
    out.push(`\n## Agenda: ranked first now, whatever the request (${top.rows.length ? `${top.rows.length} of ${top.total}; the agenda tool says why` : "nothing startable, unclaimed and unstarted"})`,
      ...top.rows.map((row) => `${row.rank}. ${row.kind === "ticket" ? "ticket" : "open item"} ${row.key} ${quoted(row.title)} — ${row.effective}${row.onBoard ? " [also on the board]" : ""}`),
      // Review pass 1: a role that may not read claims leaves nothing out for one, so claimed work may be here; said only
      // beside rows (review pass 2: with none it spoke of rows that were not there).
      ...(top.claimsRead === false && top.rows.length ? ["Claims could not be read here: claimed work may be among these rows."] : []));
  }
  out.push("\n## Board: the tickets the hits name");
  if (!b.available) out.push(b.reason === "deadline" ? "Not read: it ran out of time." : b.reason === "no_keys_scope" ? "Not available here: this brain's agenda predates migration 126." : "Not read: the agenda's read failed (the server's log says why).");
  else if (!b.tickets.length && !b.others.length && !b.waiting.length) out.push(b.claimsRead === null ? "The hits name no ticket." : "The hits name no ticket this brain holds.");
  else {
    if (b.tickets.length) out.push(`${b.tickets.length} open, in agenda order (blocked, claimed and started ones included, each said):`, ...b.tickets.map((t) => agendaLine(t, b.ticketMore?.[t.key])));
    if (b.moreOpen?.length) out.push(`- and ${b.moreOpen.length} more open, in agenda order: ${b.moreOpen.join(", ")}.`);
    if (b.waiting.length) out.push(`Not yet startable (${b.waiting.length + (b.waitingMore ?? 0)}):`, ...b.waiting.map((t) => `- ticket ${t.key}${t.status ? ` (${quoted(t.status, 40)})` : ""} ${quoted(t.title)} — not before ${t.notBefore ?? "a time not read"}`),
      ...(b.waitingMore ? [`- and ${b.waitingMore} more, not listed.`] : []));
    if (b.others.length) {
      // Past the first few, by key and status alone (SMD-4191): a title left off is no title said.
      const titled = b.others.filter((t) => t.title !== ""), bare = b.others.filter((t) => t.title === "");
      out.push(`Not ranked (${b.others.length + (b.othersMore ?? 0)}):`, ...titled.map((t) => `- ticket ${t.key}${t.status ? ` (${quoted(t.status, 40)})` : ""} ${quoted(t.title)}${t.settled ? " — settled: finished, or not to be done" : " — a status type this brain does not know"}`));
      if (bare.length) out.push(`- and ${bare.length} more: ${bare.map((t) => `${t.key}${t.status ? ` (${quoted(t.status, 40)})` : ""}${t.settled ? "" : " unknown type"}`).join(", ")}.`);
      if (b.othersMore) out.push(`- and ${b.othersMore} more, not listed.`);
    }
    out.push(b.boardSync ? `Board-sync last stamped ${b.boardSync.at}${typeof b.boardSync.outcome === "string" ? `, its last pass ${quoted(b.boardSync.outcome, 40)}` : ""}.` : "No board-sync heartbeat: tickets may be missing or stale.");
    if (b.claimsRead === false) out.push("Claims could not be read (the server's database role lacks the claims group): no holder is named, and no claimed neighbour is noted.");
    else if (b.claimsLive === 0) out.push("This brain records no live claim: work claimed through another brain is not seen here.");
    // The board's marks not read are its note's to say (deadline or failed), not the grant's hint.
    out.push(...unreviewedNotes({ ...markFacts(itemGroups(b.tickets)), failed: false }).filter((n) => !knowledgeMarkNotes.includes(n)));
    // SMD-4517 PR 2: the board's claimed neighbours not read, or their waiting states, as the agenda says them.
    type Note = PlanContextResult["notes"][number];
    const nNote = (v.notes ?? []).find((n): n is Extract<Note, { note: "neighbours_not_read" }> => n.note === "neighbours_not_read");
    const wNote = (v.notes ?? []).find((n): n is Extract<Note, { note: "neighbour_waiting_not_read" }> => n.note === "neighbour_waiting_not_read");
    out.push(...neighbourNotes(nNote?.reason, wNote?.reason, b.tickets));
    if (bNote) out.push(`Whether the board's priorities are unreviewed or overridden was not read (${bNote.reason === "deadline" ? "out of the read's time" : "its read failed; the server's log says why"}), so a ticket not marked may still be.`);
  }
  out.push(`\n## Specs and deliverables: not available here (${v.specs.reason}; waits on ${v.specs.waitsOn.join(", ")}).`);
  out.push(`## Procedures: not available here (${v.procedures.reason}; waits on ${v.procedures.waitsOn.join(", ")}).`);
  const t = v.tools;
  out.push(`\n## Tools this key may call (scope ${t.scope})`, `Core: ${t.core.join(", ") || "none"}.`,
    t.plugins === null ? "Plugins: the plugin list could not be read." : `Plugins: ${t.plugins.join(", ") || "none enabled for this scope"}.`,
    "Tools another server serves (a vendored recipe's, an n8n workflow's) are unknown here: none is left out on purpose.");
  // No gap is no verdict on coverage: the search keeps its nearest matches, each saying its similarity.
  // A budget cut is no coverage gap (review pass 1): the weighing line stands whenever nothing else is found.
  // Nor is a bar not measured for this embedding (SMD-4212): it finds nothing, so the weighing line stands beside it.
  const found = v.gaps.filter((g) => g.gap !== "trimmed" && g.gap !== "little_not_measured");
  out.push("\n## Gaps", ...v.gaps.map((g) => `- ${gapWords(g)}`),
    ...(found.length ? [] : [`- ${v.gaps.length ? "Nothing else found" : "None found"}. How close the hits are to the request is each hit's match; weigh them before relying on them.`]));
  return out.join("\n");
}, (r) => searchRefusal(r), (v) => ({
  // Lean (SMD-4191: the labels as objects were most of a 63,000-character reply): per hit its id, time, scores, trust and
  // how much each label holds; the text says each label, and fetch, relations and list_claims read them whole.
  knowledge: { preferCurrent: v.knowledge.preferCurrent, ...(v.knowledge.vectorFailed ? { vectorFailed: v.knowledge.vectorFailed.reason } : {}),
               hits: v.knowledge.hits.map((h) => ({
                 id: h.id, created_at: h.created_at, similarity: h.similarity, supersededBy: h.supersededBy, ...saidWindowField(h), trust: trustOf(h.metadata), contentChars: h.contentChars,
                 moved: Array.isArray(h.moved) ? h.moved.length : null, claimed: h.claimed === null ? null : h.claimed.length + (h.claimedMore ?? 0),
                 relations: h.relations === null ? null : h.relations.length + (h.relationsMore ?? 0), priority: h.priority === null ? null : h.priority.length + (h.priorityMore ?? 0),
                 // SMD-4446 PR 3c-2: how many accepted settled parts stand on it; null when not read, and from a REST core older than this server.
                 // By the reading the hit's line makes (settledCount; PR 3c-3's review pass 3 put the list through it, where a
                 // list of anything but parts was counted while the text said not read; PR 3c-2's review pass 5 the count too).
                 settled: settledCount(h),
               })) },
  board: v.board.available
    ? { available: true, ...topField(v.board.top), claimsRead: v.board.claimsRead, claimsLive: v.board.claimsLive, boardSyncAt: v.board.boardSync?.at ?? null,
        // Counts as the ticket has them, not as the budget listed them (review pass 3).
        tickets: v.board.tickets.map((i) => ({ rank: i.rank, key: i.key, statusType: i.statusType, effective: i.effective, blockers: i.blockers.length + ((v.board.available && v.board.ticketMore?.[i.key]?.blockers) || 0),
                                              claimed: i.claimed.length > 0, lapsedClaim: i.lapsedClaim.length > 0,
                                              // SMD-4517 PR 2: how many claimed neighbours, counted as the ticket
                                              // has them; null when not read, absent past the first 15.
                                              ...(i.claimedNeighbours === undefined ? {} : { claimedNeighbours: i.claimedNeighbours === null ? null
                                                : i.claimedNeighbours.length + ((v.board.available && v.board.ticketMore?.[i.key]?.neighbours) || 0) }),
                                              // SMD-3671 PR 3, SMD-5390 PR 2: only a mark present; marks not read are the board note's.
                                              ...markFields(i), ...uncheckedField(i.unreviewedUnchecked),
                                              // A level's source's mark, present alone, as the compact value carries the item's (review pass 3).
                                              ...sourceFields(i, false) })),
        moreOpen: v.board.moreOpen ?? [], othersMore: v.board.othersMore ?? 0, waitingMore: v.board.waitingMore ?? 0,
        // An unknown status type is the board's free text (068 keeps it as written): guard() holds it to a token, as every string here.
        // Compact (SMD-4191): the settled by key; an unknown status type with its word, which guard() holds to a token.
        settled: v.board.others.filter((x) => x.settled).map((x) => x.key),
        unknownType: v.board.others.filter((x) => !x.settled).map((x) => ({ key: x.key, statusType: x.statusType })),
        waiting: v.board.waiting.map((x) => ({ key: x.key, notBefore: x.notBefore })) }
    : { available: false, reason: v.board.reason, ...topField(v.board.top) },
  specs: { available: false, waitsOn: v.specs.waitsOn },
  procedures: { available: false, waitsOn: v.procedures.waitsOn },
  tools: { scope: v.tools.scope, core: v.tools.core, plugins: v.tools.plugins },
  gaps: v.gaps,
  notes: v.notes ?? [],
  deadlineMs: v.deadlineMs,
}));

export const renderListItems = (o: Outcome<ListItemsResult, ListItemsCode>): Reply => render(o, (v) =>
  v.items.length === 0 ? "No items match."
  : [
      `${v.items.length} item${v.items.length === 1 ? "" : "s"}${v.truncated ? " (the limit cut the list: narrow it)" : ""}:`,
      ...v.items.map((i) => `- ${itemLine(i)}${i.overdue ? " (overdue)" : ""}${i.pendingProposals ? ` (${i.pendingProposals} close${i.pendingProposals === 1 ? "" : "s"} proposed)` : ""}`),
    ].join("\n"),
  itemRefusal, AS_JSON);


// ── Deliverables (SMD-1715 PR 2, migration 134) ──────────────────────────────
// Each reply's value is its JSON (AS_JSON), as the items' are: a verification's method and finding are data a reader
// of the value needs. In the text they are words a key gave, quoted on one line.

/** One deliverable: its thought, status, spec and checkpoint, who recorded it. */
const deliverableLine = (d: Deliverable) =>
  `deliverable ${d.thoughtId}, ${d.status}: meant to meet spec ${d.specRef}, at checkpoint ${quoted(d.checkpoint, 80)}, recorded by ${oneLine(snipText(d.capturedBy, 80))} at ${d.capturedAt}`;
const verificationLine = (v: DeliverableVerification) =>
  `checked by ${oneLine(snipText(v.by, 80))} at ${v.at} (${quoted(v.method, 80)}): ${quoted(v.finding)}`;
const deliverableEventLine = (e: DeliverableEvent) =>
  `- ${e.at} ${e.event === "captured" ? "recorded" : `set ${e.status}`} by ${oneLine(snipText(e.maker.name, 80))}`
  + `${e.event === "verification" ? ` (${quoted(e.method ?? "", 80)}): ${quoted(e.finding ?? "")}` : ""}`;
const deliverableRefusal = (r: Refusal) =>
  r.code === "WRITE_SCOPE_REQUIRED" ? `Refused: ${oneLine(snipText(r.key, 80))} has no write scope; a deliverable is recorded and verified by a write key alone.`
  : r.code === "NOT_FOUND" ? `Refused: thought ${r.id} was deleted before it could be recorded as a deliverable.`
  : r.code === "SPEC_NOT_FOUND" ? `Refused: the brain holds no thought ${r.spec} to be the spec. Capture what was asked first, and pass its id.${r.left ? ` The output was captured before the spec was found gone, as thought ${r.left}, which stays and names no deliverable: delete it if it is not wanted.` : ""}`
  : r.code === "SPEC_IS_SELF" ? `Refused: this output's text is the spec's own (thought ${r.id}), and a thought cannot be its own spec.`
  : r.code === "ALREADY_A_DELIVERABLE"
    ? `Refused: thought ${r.id} is a deliverable already, recorded by ${oneLine(snipText(r.recordedBy, 80))}, meant to meet spec ${r.spec} at checkpoint ${quoted(r.checkpoint, 80)}. A deliverable keeps the spec, the checkpoint and the key it was recorded with; reworked output is a new deliverable at its new checkpoint (two checkpoints that differ only in letter case or white space name one thought).`
  : r.code === "OUTPUT_EXISTS"
    ? `Refused: this output's text, with its checkpoint line, is thought ${r.id} already, which is not a deliverable; a deliverable is a thought its key wrote from its spec. Nothing was recorded. Change the output's words or the checkpoint.`
  : r.code === "NOT_A_DELIVERABLE"
    ? r.deleted ? `Refused: deliverable ${r.id}'s thought was deleted; its events stay as history, and it takes no more verifications.` : `Refused: thought ${r.id} is not a deliverable; capture_deliverable records one.`
  : r.code === "ILLEGAL_TRANSITION"
    ? `Refused: deliverable ${r.id} does not move ${r.from} → ${r.to}. The moves allowed are unverified → verified or corrected, verified → corrected, and corrected → verified.`
  : r.code === "VERIFY_NOT_YOURS"
    ? `Refused: your key ${r.as === "author" ? "is one the brain records as writing this deliverable's thought" : "recorded this deliverable"}, so another key verifies it (deliverable ${r.id}). You may mark it corrected.`
  : captureRefusal(r);

/** What became of the capture's vector, when it was not made: the one fact about the thought a deliverable's reply says. */
const captureNote = (c: CaptureSummary | null) =>
  c?.noVector === "refused" ? " Its thought was saved without a vector: the egress policy refused the embedding call; it is embedded once the call is allowed."
  : c?.noVector === "provider_down" ? " Its thought was saved without a vector: the embedding provider did not answer; it is embedded once it does."
  : "";

/**
 * capture_deliverable's reply: the deliverable, then its support record's write in capture_thought's words (SMD-3896
 * PR 3). Its value is the result as REST gives it, `support` included: the record is the server's own (the spec's
 * id), so no answer to it quotes a caller's text.
 */
export const renderCaptureDeliverable = (o: Outcome<CaptureDeliverableResult, CaptureDeliverableCode>): Reply => render(o, (v) => {
  const said = v.outcome === "captured"
    ? `Recorded ${deliverableLine(v.deliverable)}. Another key verifies it (verify_deliverable).${captureNote(v.capture)}`
    : `That deliverable is recorded already — ${deliverableLine(v.deliverable)} — so ${v.capture === null ? "nothing was captured or recorded" : "nothing was recorded; this call's capture landed on its thought"}.`;
  return `${said}\n\n${supportLine(v.support, "deliverable")}`;
}, deliverableRefusal, AS_JSON);

export const renderVerifyDeliverable = (o: Outcome<VerifyDeliverableResult, VerifyDeliverableCode>): Reply => render(o, (v) =>
  `Set it ${v.to} (it was ${v.from}): ${deliverableLine(v.deliverable)}${v.deliverable.verification ? `; ${verificationLine(v.deliverable.verification)}` : ""}.`,
  deliverableRefusal, AS_JSON);

// ── Ticket approvals (SMD-5000 PR 1b, migration 174) ───────────────────────────
// The value is the answer's JSON (AS_JSON): a runner reads the hashes and live flags from it. The text names each
// approval by its ticket, decider and time, and the Linear time its copy held, quoting the reasons and that time on
// one line, and says what a refusal asks of the caller.
const approvalLine = (a: Approval) =>
  `${a.ticket} approved by ${oneLine(snipText(a.decider.name, 80))}${a.decider.declared ? " (a declared decider)" : a.decider.kind === "operator" ? " (operator)" : ""} at ${a.approvedAt}`
  + `${a.policy ? ` under ${quoted(a.policy, 80)}` : ""}${a.reasons ? `: ${quoted(a.reasons, 160)}` : ""}`
  + ` (title ${a.titleSha256.slice(0, 12)}…, description ${a.descriptionSha256.slice(0, 12)}…, as copied ${a.textCopiedAt}`
  + `${a.linearUpdatedAt ? `, the ticket as Linear held it at ${quoted(a.linearUpdatedAt, 40)}` : ""})`;
/** The GitHub sources a text rests on, which the runner's dry run checks (SMD-5001 PR 3); nothing gates on them until SMD-5002. */
const uncheckedSources = (n: number) =>
  `${n} GitHub source${n === 1 ? "" : "s"} the runner is to check before it takes the ticket (SMD-5001 PR 3; the runner's dry run checks them; nothing gates on them until SMD-5002)`;
const approvalState = (a: Approval) =>
  a.closedAt ? `closed ${a.closedAt}, ${a.closeReason}${a.withdrawnBy ? ` by ${oneLine(snipText(a.withdrawnBy.name, 80))}` : ""}`
  : a.live === undefined ? "open"
  : a.live ? `live${a.matchesCopy === false ? ", but the brain's copy has changed since: approve the new text again" : ""}`
    + `${a.textUnchecked?.length ? `, its text resting on ${uncheckedSources(a.textUnchecked.length)}` : ""}`
  : `not live (${(a.notLive ?? []).join(", ")})${a.textClass && a.textClass !== "trusted" ? `, its text ${a.textClass}` : ""}`;
const approvalRefusal = (r: Refusal) =>
  r.code === "WRITE_SCOPE_REQUIRED" ? `Refused: ${oneLine(snipText(r.key, 80))} has no write scope; a ticket is approved, and an approval withdrawn, by a write key alone.`
  : r.code === "APPROVAL_UNATTRIBUTED"
    ? r.retryable ? "Refused for now: the agent registry is away, and an approval names an agent, never a name. Try again shortly."
    : r.cause === "registry_unknown" ? "Refused: the registry gives your key no agent id, and an approval names an agent, never a name. An operator registers the key (set_agent_kind, by psql)."
    : "Refused: the agent registry cannot answer this server until an operator acts, and an approval names an agent."
  : r.code === "REFUSED_NOT_A_DECIDER"
    ? `Refused: ${oneLine(snipText(r.key, 80))} (of kind ${r.kind ?? "none"}) is not a decider. An operator key approves, or a key the operator named a decider (declare_approval_decider, by psql).`
  : r.code === "REFUSED_NO_ACTIVE_KEY" ? `Refused: ${oneLine(snipText(r.key, 80))}'s agent holds no key that is not revoked, so its approval would not be live.`
  : r.code === "APPROVAL_NO_BOARD_COPY"
    ? r.problem === "no_copy" ? `Refused: the brain holds no copy of ${oneLine(snipText(r.ticket, 40))}'s text. Board-sync copies a ticket of the boards it reads within a pass or two, so approve it once it has; a ticket on another board is never copied, and cannot be approved.`
    : `Refused: the brain's copy of ${oneLine(snipText(r.ticket, 40))} is not one an approval can read (${r.problem}); board-sync's next copy of the ticket replaces it.`
  : r.code === "APPROVAL_TEXT_DIFFERS"
    ? `Refused: the ${r.differs.join(" and the ")} you pinned ${r.differs.length > 1 ? "are" : "is"} not ${oneLine(snipText(r.ticket, 40))}'s text as board-sync copied it at ${r.copy.copiedAt}. `
      + "Read the ticket again, or wait for board-sync to copy the edit you read, then approve."
  : r.code === "REFUSED_APPROVAL_INPUT" ? `Refused: ${oneLine(snipText(r.message, 300))}`
  : r.code === "REFUSED_UNTRUSTED_TEXT"
    ? `Refused: ${oneLine(snipText(r.ticket, 40))}'s text is ${r.textClass}, and only an operator key approves text that is not trusted. `
      + (r.textClass === "unknown"
        ? "No record of where its text came from counts: there is none, or each was written by a key now revoked. "
        : `What is outside: ${r.outside.slice(0, 3).map((e) => quoted(`${e.ref ?? e.writer ?? "a record"}: ${e.why}`, 160)).join("; ")}`
          + (r.outside.length > 3 ? `; and ${r.outside.length - 3} more, each with its record id in the refusal's value` : "") + ". ")
      + "Ask the operator to approve the ticket, or to vouch for its text (record_ticket_text citing no source, by an operator key). "
      + "A record of it by your own agent never lets you approve it (SMD-5605)."
  : r.code === "REFUSED_AGENT_DECIDER_RULE"
    ? `Refused: ${oneLine(snipText(r.ticket, 40))}'s text is trusted by its sources, but `
      + [r.rules.includes("no_operator_record") ? "no operator key has recorded it" : "",
         r.rules.includes("decider_recorded_text") ? `your agent recorded it (record${r.recordIds.length === 1 ? "" : "s"} ${r.recordIds.map((id) => oneLine(snipText(id, 40))).join(", ")})` : "",
         r.rules.includes("cited_ticket_breaks_rule") ? `a ticket it cites breaks the rule (${r.tickets.slice(0, 10).map((k) => oneLine(snipText(k, 40))).join(", ")})` : ""].filter(Boolean).join(", and ")
      + ". Unless the operator vouched for it, an agent decider approves only text an operator key recorded with its sources, none of it recorded by its own agent, and citing no ticket whose text breaks either (SMD-5605). "
      // What the operator can do: a record of the sources mends no_operator_record alone; a vouch or the operator's own
      // approval mends any word (review pass 1: a record asked for where the operator's stood already changed nothing);
      // cited_ticket_breaks_rule without the other two is mended too by a vouch for each ticket named, or a record of
      // its sources where none stands and the decider's agent has none (review passes 2 and 4).
      + (r.rules.length === 1 && r.rules[0] === "no_operator_record"
        ? "Ask the operator to record the text's sources (record_ticket_text by an operator key), to vouch for it, or to approve the ticket."
        : r.rules.includes("cited_ticket_breaks_rule") && !r.rules.includes("decider_recorded_text")
        ? `Ask the operator to vouch for this text or approve the ticket${r.rules.includes("no_operator_record") ? "" : ", or to vouch for the text of each ticket named (or, where no operator key has recorded it and your agent has no record of it, to record its sources)"}.`
        : "Ask the operator to vouch for the text, or to approve the ticket.")
  : `Refused (${r.code}).`;

export const renderApproveTicket = (o: Outcome<ApproveTicketResult, ApproveTicketCode>): Reply => render(o, (v) =>
  `${v.outcome === "unchanged" ? "Already approved, unchanged" : v.replaced ? `Approved, replacing your earlier approval ${v.replaced}` : "Approved"}: ${approvalLine(v.approval)}. `
  + (v.provenance ? `Its text is ${v.provenance.class}${v.provenance.unchecked.length ? `, resting on ${uncheckedSources(v.provenance.unchecked.length)}` : ""}; the approval holds while the text stays trusted${v.provenance.by === "sources" ? " and an operator key's record of it stands, none by your agent, and each ticket its records cite passes the same (SMD-5605)" : ""}. ` : "")
  + "The runner takes it while the approval is live and the ticket's text in Linear still hashes the same; an edit to the title or description voids it, "
  + (v.approval.linearUpdatedAt
    ? "and so does one made before board-sync copied it: if the ticket's updatedAt in Linear is later than the one above, approve again once board-sync has copied it."
    : "and so does one made before board-sync copied it: the copy holds no Linear time to compare, so check ticket_approvals once board-sync has copied the ticket again."),
  approvalRefusal, AS_JSON);

export const renderWithdrawTicketApproval = (o: Outcome<WithdrawTicketApprovalResult, WithdrawTicketApprovalCode>): Reply => render(o, (v) =>
  v.outcome === "nothing_to_withdraw" ? "Nothing to withdraw: no open approval of yours (or, for an operator, of anyone's) on that ticket."
  : [`Withdrew ${v.withdrawn.length} approval${v.withdrawn.length === 1 ? "" : "s"}; each stays in the ticket's history:`, ...v.withdrawn.map((a) => `- ${approvalLine(a)}`)].join("\n"),
  approvalRefusal, AS_JSON);

// SMD-5658 (review pass 1): the copy's text is served over REST alone, to a client that shows it to a person (the
// operator GUI). An MCP answer carries neither field, in its lines or its value: the value is structuredContent, which
// Claude Code, VS Code and Codex hand the model alone (this file's header), and an approvals read is no place for a
// ticket's whole text, of any length, unmarked. An agent reads a ticket's words where the brain already gives them,
// its board-sync thought, with the trust its writer has, or in Linear (review pass 2: the brain keeps them from no
// model). The lines say where the text is instead.
const COPY_TEXT_OVER_REST = " Its title and description, asked with include_text, are served over REST alone (GET /v1/approvals?ticket=…&include_text=true), for a client that shows them to a person; an MCP answer carries neither, and the ticket's words are in its board-sync thought.";
const withoutCopyText = (v: TicketApprovalsResult): TicketApprovalsResult =>
  v.ticket === null || "problem" in v.copy ? v
  : { ...v, copy: { titleSha256: v.copy.titleSha256, descriptionSha256: v.copy.descriptionSha256, copiedAt: v.copy.copiedAt, linearUpdatedAt: v.copy.linearUpdatedAt } };
export const renderTicketApprovals = (o: Outcome<TicketApprovalsResult, TicketApprovalsCode>): Reply => {
  const textAsked = o.ok && o.value.ticket !== null && !("problem" in o.value.copy) && o.value.copy.title !== undefined;
  return renderTicketApprovalsOf(o.ok ? { ...o, value: withoutCopyText(o.value) } : o, textAsked);
};
const renderTicketApprovalsOf = (o: Outcome<TicketApprovalsResult, TicketApprovalsCode>, textAsked: boolean): Reply => render(o, (v) =>
  v.ticket !== null
    ? [
      "problem" in v.copy ? `${v.ticket}: the brain holds no readable copy of its text (${v.copy.problemCode}).` : `${v.ticket}: its text as board-sync copied it at ${v.copy.copiedAt}${v.copy.linearUpdatedAt ? `, the ticket as Linear held it at ${quoted(v.copy.linearUpdatedAt, 40)}` : ""} (title ${v.copy.titleSha256.slice(0, 12)}…, description ${v.copy.descriptionSha256.slice(0, 12)}…).`
        + (textAsked ? COPY_TEXT_OVER_REST : ""),
      v.approvals.length ? `Approvals, oldest first (${v.approvals.length}${v.historyTruncated ? `; ${v.closedMore} older closed ones not shown` : ""}):` : "No approvals.",
      ...v.approvals.map((a) => `- ${approvalLine(a)}; ${approvalState(a)}`),
    ].join("\n")
    : [
      v.approvals.length ? `Open approvals, newest first (${v.approvals.length}${v.truncated ? `; more follow: pass before_seq ${v.nextBeforeSeq}` : ""}):` : "No open approvals.",
      ...v.approvals.map((a) => `- ${approvalLine(a)}; ${approvalState(a)}`),
    ].join("\n"),
  approvalRefusal, AS_JSON);

// ── Ticket text provenance (SMD-5001 PR 2, migration 176) ──────────────────────
// The value is the answer's JSON (AS_JSON), as the approvals' is: a runner and a filing session read record ids, hashes
// and sources from it, and a guard that held each string to a token would null the refs and names they read. The text
// quotes the words another key gave — the first five sources' refs, a note — on one line, cut, and prints a source's
// kind and a key's name cleaned to one line and cut, as the approvals print a decider's (review passes 2 and 3).
const sourceText = (x: TextSource) => `${oneLine(snipText(x.kind, 30))} ${quoted(x.ref, 80)}`;
const sourcesText = (xs: TextSource[]) =>
  xs.length ? `citing ${xs.slice(0, 5).map(sourceText).join(", ")}${xs.length > 5 ? ` and ${xs.length - 5} more` : ""}` : "citing no source";
const writerText = (w: ProvenanceWriter) => `${oneLine(snipText(w.name, 80))}${w.kind ? ` (${oneLine(snipText(w.kind, 20))})` : " (of no kind)"}`;
const recordLine = (r: ProvenanceRecord) =>
  `record ${r.id} by ${writerText(r.writer)} at ${r.recordedAt}, ${sourcesText(r.sources)}${r.note ? `: ${quoted(r.note, 160)}` : ""}`
  + ` (title ${r.titleSha256.slice(0, 12)}…, description ${r.descriptionSha256.slice(0, 12)}…, ${r.textFrom === "copy" ? "from board-sync's copy" : "as the writer named it"})`;
/**
 * A record's state in the read: closed and why, or open; "of another text" only when a text was read, named or the
 * copy's (176 answers thisText false for every record when it read none: review pass 1); and whether its hashes are
 * the copy's.
 */
const recordState = (r: ProvenanceRecord, textRead: boolean) =>
  (r.closedAt ? `closed ${r.closedAt}, ${r.closeReason}${r.closeReason === "replaced" && r.closedBy ? ` by ${r.closedBy}` : ""}${r.withdrawnBy ? ` by ${oneLine(snipText(r.withdrawnBy.name, 80))}` : ""}`
    : textRead && r.thisText === false ? "open, of another text" : "open")
  + (r.matchesCopy === false ? "; its hashes are not the copy's" : "");
/** A text's class in words: the class, by whom, why (the database's words, quoted), the first three outside, and what is still to check. */
const classText = (c: TextClass) =>
  `${c.class}${c.by === "operator" ? " (the operator vouched for it)" : c.by === "sources" ? ` (by the sources of ${c.records ?? 0} record${c.records === 1 ? "" : "s"})` : ""}: ${quoted(c.why, 200)}`
  + (c.outside.length ? `; outside: ${c.outside.slice(0, 3).map((e) => `${e.record ? `record ${e.record} ` : ""}${quoted(`${e.ref ?? e.writer ?? "a record"}: ${e.why}`, 160)}`).join("; ")}${c.outside.length > 3 ? `; and ${c.outside.length - 3} more in the value` : ""}` : "")
  + (c.unchecked.length ? `; resting on ${uncheckedSources(c.unchecked.length)}` : "")
  // Trusted by its sources is not yet approvable by an agent decider (SMD-5605 review pass 3: a filing session read
  // "trusted" as ready for one).
  + (c.class === "trusted" && c.by === "sources" ? "; an agent decider approves it only where an operator key's record of it stands, none by the decider's own agent, and each ticket its records cite passes the same (SMD-5605)" : "");
/** What changes a class that is not trusted, said once under the read's class (review passes 1 and 2). */
const classRemedy = (c: TextClass) =>
  c.class === "outside" ? "A record is withdrawn (withdraw_ticket_text, by its id, by its own agent or the operator) only when it was made in error: an outside source the text drew on stays, and the operator decides, approving the ticket or vouching for its text (record_ticket_text citing no source, by an operator key)."
  : c.class === "unknown" ? "The agent that wrote the text records what it drew on (record_ticket_text); or the operator approves the ticket, or vouches for its text (record_ticket_text citing no source, by an operator key)."
  : null;
const provenanceRefusal = (r: Refusal) =>
  r.code === "WRITE_SCOPE_REQUIRED" ? `Refused: ${oneLine(snipText(r.key, 80))} has no write scope; a ticket's text is recorded, and a record withdrawn, by a write key alone.`
  : r.code === "PROVENANCE_UNATTRIBUTED"
    ? r.retryable ? "Refused for now: the agent registry is away, and a record names an agent, never a name. Try again shortly."
    : r.cause === "registry_unknown" ? "Refused: the registry gives your key no agent id, and a record names an agent, never a name. An operator registers the key (set_agent_kind, by psql)."
    : "Refused: the agent registry cannot answer this server until an operator acts, and a record names an agent."
  : r.code === "REFUSED_NO_ACTIVE_KEY" ? `Refused: ${oneLine(snipText(r.key, 80))}'s agent holds no key that is not revoked, so its record would not count.`
  : r.code === "PROVENANCE_NO_BOARD_COPY"
    ? r.problem === "no_copy" ? `Refused: you named no hashes, and the brain holds no copy of ${oneLine(snipText(r.ticket, 40))}'s text to record. Name the text by title_sha256 and description_sha256, each of the text as Linear holds it, or record once board-sync has copied the ticket.`
    : `Refused: you named no hashes, and the brain's copy of ${oneLine(snipText(r.ticket, 40))} is not one a record can read (${r.problem}). Name the text by its two hashes, of the text as Linear holds it, or wait for board-sync's next copy.`
  : r.code === "REFUSED_PROVENANCE_INPUT" ? `Refused: ${oneLine(snipText(r.message, 300))}`
  : `Refused (${r.code}).`;

export const renderRecordTicketText = (o: Outcome<RecordTicketTextResult, RecordTicketTextCode>): Reply => render(o, (v) =>
  `${v.outcome === "unchanged" ? "Already recorded, unchanged" : v.replaced ? `Recorded, replacing your earlier record ${v.replaced}` : "Recorded"}: ${v.record.ticket}'s ${recordLine(v.record)}. `
  + (v.text.from === "copy" ? `The text is board-sync's copy of ${v.text.copiedAt}${v.text.linearUpdatedAt ? `, the ticket as Linear held it at ${quoted(v.text.linearUpdatedAt, 40)}` : ""}: if the ticket was edited since, this records the older text. `
    : "You named the text by its hashes: once board-sync has copied the ticket, ticket_text_provenance says whether they are the copy's (matchesCopy). A hash of what you sent rather than what Linear holds never is, and a record of it counts for nothing an approval reads. ")
  + `With it counted, the text is ${classText(v.class)}.`,
  provenanceRefusal, AS_JSON);

export const renderWithdrawTicketText = (o: Outcome<WithdrawTicketTextResult, WithdrawTicketTextCode>): Reply => render(o, (v) =>
  v.outcome === "nothing_to_withdraw" || !v.record ? "Nothing to withdraw: no open record by that id that your key may withdraw (its own agent's, or, for an operator, any)."
  : `Withdrew ${v.record.ticket}'s ${recordLine(v.record)}; it stays in the ticket's history, and its text's class no longer counts it.`,
  provenanceRefusal, AS_JSON);

export const renderTicketTextProvenance = (o: Outcome<TicketTextProvenanceResult, TicketTextProvenanceCode>): Reply => render(o, (v) =>
  [
    "problem" in v.copy ? `${v.ticket}: the brain holds no readable copy of its text (${v.copy.problemCode}).` : `${v.ticket}: its text as board-sync copied it at ${v.copy.copiedAt}${v.copy.linearUpdatedAt ? `, the ticket as Linear held it at ${quoted(v.copy.linearUpdatedAt, 40)}` : ""} (title ${v.copy.titleSha256.slice(0, 12)}…, description ${v.copy.descriptionSha256.slice(0, 12)}…).`,
    v.text && v.class
      ? `The ${v.text.from === "copy" ? "copy's text" : `text you named (title ${v.text.titleSha256.slice(0, 12)}…, description ${v.text.descriptionSha256.slice(0, 12)}…)`} is ${classText(v.class)}.`
        + (classRemedy(v.class) ? ` ${classRemedy(v.class)}` : "")
      : "No text to class: name one by title_sha256 and description_sha256.",
    v.records.length ? `Records, oldest first (${v.records.length}${v.historyTruncated ? `; ${v.more} older ones not shown` : ""}):` : "No records.",
    ...v.records.map((r) => `- ${recordLine(r)}; ${recordState(r, v.text !== null)}`),
  ].join("\n"),
  provenanceRefusal, AS_JSON);

// ── The validity read (SMD-3887 PR 2b, migration 149) ─────────────────────────
// The value is the read's JSON (AS_JSON): each axis's records are data a client reads. The text gives each thought's
// three states (validity's found state under an unknown), the first three records behind its validity, its newest three
// review records with who decided or checked, its orphaned lineage rows counted, and what was not read; the rest is the value's.
// Since migration 165 (SMD-4446 PR 3c-3) the validity state is followed by the partly settled mark, where the thought
// holds an accepted settled part: how many parts, then the first three, each by its id, what it says of a statement,
// and the thought that shows it. No statement is quoted: the mark carries none, and fetch shows each of a thought's
// first PARTS_ON_FETCH.
// Since review pass 7 of PR 3c-3 the reply's value is the read's JSON with one field more, `settledNotes`: the notes
// the text says for a mark that was not read, where it says any (renderValidity).

const UNCALIBRATED = "uncalibrated";
/** One record a validity state was read from, on one line, in the record's own words. */
const validityRecordLine = (r: ValidityRecord): string => {
  const judge = r.judge as { confidence?: number | string | null } | undefined;
  const conf = judge?.confidence == null ? "" : `, the judge's ${Number(judge.confidence).toFixed(2)} (${UNCALIBRATED})`;
  if (r.kind === "pointer") return `  - superseded by ${String(r.superseded_by)}${r.proposal ? `, by accepted proposal ${String(r.proposal)}` : ""}`;
  if (r.kind === "proposal") return `  - proposal ${String(r.id)} ${String(r.status)}, ${String(r.verdict)}, reads ${String(r.reads)}${conf}`;
  if (r.kind === "verification") return `  - verification ${String(r.status)} at checkpoint ${quoted(String(r.checkpoint), 80)} (${String(r.checkpoint_reads)}), reads ${String(r.reads)}`;
  if (r.kind === "citation") return `  - cites ${String(r.source)}, its source ${String(r.source_reads)}${r.supports ? ", supporting" : ""}`;
  return `  - ${oneLine(snipText(String(r.kind), 40))}`;
};
/** One record review was read from: a proposal's status and who decided it, or a verification's status and who checked. */
const reviewRecordLine = (r: ValidityRecord): string => {
  const by = r.by as { name?: string | null; kind?: string | null; pass?: boolean } | null | undefined;
  // Who decided or checked is asked by the question every reader of a recorded name asks (nameShown). Review pass 7:
  // this line asked whether the raw name was empty and printed the cleaned one, the replies' rule before review
  // pass 4, so a proposal decided under a name that shows nothing read "rejected by  at …" here and "not recorded"
  // in the proposals' listing. Such a name prints no "by", and neither its kind nor the settle's word.
  const said = nameShown(by?.name);
  const who = said ? ` by ${said}${by?.kind ? ` (${by.kind})` : ""}${by?.pass ? ", the pass's own settle" : ""}` : "";
  if (r.kind === "proposal") return `  review: proposal ${String(r.id)} ${String(r.status)}${who}${r.at ? ` at ${String(r.at)}` : ""}`;
  if (r.kind === "verification") return `  review: verification ${String(r.status)}${who}${r.at ? ` at ${String(r.at)}` : ""}, checkpoint ${String(r.checkpoint_reads)}`;
  return `  review: ${oneLine(snipText(String(r.kind), 40))}`;
};
/** How many of an axis's records the text shows a thought; the value holds every one (review pass 2: 100 thoughts' citations unbounded). */
const TEXT_RECORDS = 3;
/** Review records, an undecided one (no `at`) first, then the newest: 149 lists the proposals before the verifications (review pass 2). */
const newestFirst = (rs: ValidityRecord[]): ValidityRecord[] =>
  [...rs].sort((a, b) => (a.at == null ? 0 : 1) - (b.at == null ? 0 : 1) || String(b.at ?? "").localeCompare(String(a.at ?? "")));
const orphanCount = (t: ValidityFound): number => t.freshness.records.filter((r) => r.state === "orphaned").length;
// A part of the mark is read by isValidityPart, made from the pages' clauses (PART_CLAUSES, SMD-4854). Review pass 4:
// the time was not asked, and the line printed it, so one that was a number or an object printed as one under a count
// that said the mark was read. Review pass 6: each id is asked to be an id as a core writes one. A text was enough: an
// empty one printed "shown by , the newer of the pair" under a count that said the mark was read, and free text
// printed its first 80 characters as an id.
/**
 * Why a found thought's mark was not read: the causes the core names (validity.ts's MarkUnread), and three only the
 * reply can tell: `read`, a value that names no cause; `older_core`; `shape`. Each has a note of its own, below,
 * and the notes' record is the order they are said in. Review pass 5: the words were typed here a second time and
 * tied to the core's by a comment, so a cause added to the core's list compiled and got the note for "does not say
 * why". By the type, a cause the core names has no note until one is written, which does not compile; and the
 * causes of a read tried and not made are the core's own list (MARK_READ_FAILED).
 */
type MarkCause = MarkUnread | "read" | "older_core" | "shape";
/** A found thought's mark as read: the parts listed and how many more stand, or each cause that holds for its not being read. */
type MarkReading = { parts: ValidityPart[]; more: number } | { unread: MarkCause[] };
/**
 * The mark as the reply reads it, once a thought, for its count, its part lines, the edited key and the not-read
 * notes. The value reaching this renderer is the REST core's JSON, which this server did not normalise, so it is read
 * here and not trusted to its type. Review pass 2 gave the lines one guard, a list or nothing; review pass 3: a mark
 * that was an object got the note for a read that could not be run, a part of another shape threw for the whole
 * reply or printed marks it did not have, and a count sent as text was joined to a number ("12 parts" of 1 and "2").
 * - parts: a list in which every element is a part, with a count of the rest that is a number, and no count of a
 *   rest beside no part (review pass 7);
 * - role: `part` is among what the read could not read, whichever of the others holds too;
 * - no_mark: no `settled` beside a `settledMore`, which this release's core sends over a thought_validity from
 *   before the mark; older_core: neither key, a REST core from before the mark (review pass 3: one note named
 *   both, and sent the operator of a healthy brain to the migrator);
 * - missing, refused, lock: null with `part` read, where the brain's read of the parts was tried and could not be
 *   made, by the cause the call's `settledUnread` names (`said`). Review pass 4: one note stood for the three, with
 *   a re-run and a grant for remedies, and since PR 3c-1's fourth pass the read also gives up on a lock, which
 *   neither mends. `read` is that note where the value names no cause, a core that does not say;
 * - shape: anything else, a mark this server does not read.
 */
const markRead = (t: ValidityFound, said: unknown): MarkReading => {
  const v = t.validity as { settled?: unknown; settledMore?: unknown };
  // The count of the rest by the pages' one guard for a count (review pass 5: its three clauses were typed here
  // again). An absent one is no count here, where a page reads it as none: this release's core always sends it.
  const more = v.settledMore === undefined ? null : settledMoreRead(v.settledMore);
  // Review pass 7: a count beside no part is not read, by the clause the pages' reading has for it since PR 3c-2's
  // sixth pass. `settled: []` beside `settledMore: 2`, from a core or a database function of another build, printed
  // "partly settled (2 parts)" and a line for two more of which the value lists none, where a page and fetch say the
  // same pair was sent in a form this server does not read. It gets the note for a shape. The list is read by the
  // pages' one reading of it (partsRead, SMD-4854), which held that clause a second time here.
  const read = partsRead(v.settled, more, isValidityPart);
  if (read) return read;
  const role: MarkCause[] = t.unread.includes("part") ? ["role"] : [];
  if (v.settled === undefined) return { unread: [...role, "settledMore" in v ? "no_mark" : "older_core"] };
  if (v.settled === null) return { unread: role.length ? role : [(Array.isArray(said) ? MARK_READ_FAILED.find((c) => said.includes(c)) : undefined) ?? "read"] };
  return { unread: [...role, "shape"] };
};
/** How many accepted settled parts stand on a thought, by the mark as read: null when it was not read. */
const markCount = (m: MarkReading | undefined): number | null => (m && "parts" in m ? m.parts.length + m.more : null);
/** The parts the mark lists, none where it was not read: the mark's lines read it through the one reading. */
const listedParts = (m: MarkReading | undefined): ValidityPart[] => (m && "parts" in m ? m.parts : []);
/**
 * The mark beside the validity state: how many parts stand on the thought, or that they were not read; nothing for
 * a thought with none. Parts, each one pair's judgement, as the read counts them: a statement that two thoughts each
 * show settled is two (review pass 1: the mark called the count statements).
 */
const settledMark = (n: number | null): string => (n === null ? ", partly settled not read" : n > 0 ? `, partly settled (${n} part${n === 1 ? "" : "s"})` : "");
/**
 * One part of the mark, on one line: what it says of a statement of the thought, and the thought that shows it. A
 * group this server does not know is said settled, as a page's line says one (review pass 1: any group that was not
 * null indexed SETTLED_SAID, and a REST core ahead of this server's words printed "undefined").
 */
const validityPartLine = (p: ValidityPart): string => {
  // Its marks in the pages' own words, by the pages' own functions (review pass 2: a second wording stood here, and
  // the reply gave no key for a part edited since judged, which every page gives).
  // …and no superseder: the mark's part carries the id alone of the thought that shows it (ValidityPart), so the
  // two flags alone are handed over (review pass 5: a superseder that a core of another release sent was read
  // through the pages' function and printed as it came, a line break and all; review pass 6: the line still took
  // this thought's id and an empty map of places for a superseder it never names).
  // Review pass 7: each mark beside the thought it is of, as a page's line says its own since PR 3c-2's seventh
  // pass. The edit is of this thought's text and stands with the statement, before "shown by"; the words gone are
  // of the thought that shows the part and stand after its id. Both stood in one bracket at the line's end, after
  // the time, where the first read as the showing thought's edit. Each by the pages' own function for it.
  const own = settledOwnMark(p), by = settledByMarks(p);
  // The time on one line (review pass 4: printed as it came, so a line break in it, from a core of another release,
  // began a line that read as another thought's). The two ids are ids since review pass 6 (partIdAsSent), and are
  // cut as the time is all the same.
  return `  - settled part ${snipText(p.id, 80)}: a statement of it ${settledSaid(p.group)} (the writer's word: ${snipText(p.word, 40)})${own ? ` (${own})` : ""}, shown by ${snipText(p.by.id, 80)}${by ? ` (${by})` : ""}, the ${p.otherIs} of the pair`
    + `${p.acceptedAt ? `, accepted ${snipText(p.acceptedAt, 80)}` : ""}`;
};
/**
 * The parts the text gives no line, and where they are: the value lists every part the read listed, which is all of
 * them up to the read's own bound (review pass 1: the line printed that bound as the count the value holds, whatever
 * the value held).
 */
const validityPartsMore = (m: MarkReading | undefined, parts: number): string[] => {
  const listed = listedParts(m).length, more = parts - Math.min(listed, TEXT_RECORDS);
  return more > 0 ? [`  partly settled: ${more} more settled part(s) (the value lists ${listed < parts ? `the first ${listed} of the ${parts}` : "them"})`] : [];
};
/**
 * The valid window beside the validity state (migration 183, SMD-2011 PR 2a), by the pages' reading (windowRead): when
 * it began (valid_from, else the capture's time) and, where it closed, when and by which thought. Nothing where the
 * answer carries none (a brain before 183, a core of another release); not read where the thought went during the call
 * or the window is of no shape this server reads. It moves no state.
 */
const validityWindowLines = (t: ValidityFound): string[] => {
  const r = windowRead(t.validity);
  if (r === undefined) return [];
  if (r === null) return ["  window: not read"];
  // SMD-2011 PR 3: a start is said as stated where it is, and as unknown where the fact ended before its capture.
  const from = r.from === null ? unknownStart(r) : r.fromStated ? `${r.from} (stated)` : r.from;
  // Review pass 1: a superseded thought whose window is still open is the lag, said so (the state and the window read
  // as contradicting each other).
  if (r.until === null) return [`  window: valid from ${from}, open${t.validity.state === "superseded" ? " (sleep's window pass has not closed it)" : ""}`];
  // …and beside a stated end still to come, the lag cannot be told from a superseder that starts after it.
  const lag = !r.closedBy && r.untilStated && t.validity.state === "superseded" && !windowEnded(r.until, Date.now())
    ? " (where the newer thought began before it, sleep's next window pass closes it there)" : "";
  return [`  window: valid from ${from} until ${r.until}, ${closerWords(r)}${lag}`];
};
const validityFoundLines = (t: ValidityFound, m: MarkReading | undefined): string[] => {
  const parts = markCount(m);
  return [
    `- ${t.id}: validity ${t.validity.state}${t.validity.state === "unknown" ? ` (found ${t.validity.found})` : ""}${settledMark(parts)}; review ${t.review.state}; freshness ${t.freshness.state}`
      + `${t.freshness.kinds.length ? ` (${t.freshness.kinds.map((k) => `${k.kind} ${k.state}${k.no_pool ? ", no pool re-runs it" : ""}`).join("; ")})` : ""}`
      + `; version ${t.version.fingerprint.slice(0, 12)}${t.version.seq === null ? "" : `, seq ${t.version.seq}`}`,
    ...t.validity.records.slice(0, TEXT_RECORDS).map(validityRecordLine),
    ...(t.validity.records.length > TEXT_RECORDS ? [`  validity: ${t.validity.records.length - TEXT_RECORDS} more record(s) (the value lists them)`] : []),
    ...validityWindowLines(t),
    ...listedParts(m).slice(0, TEXT_RECORDS).map(validityPartLine),
    ...validityPartsMore(m, parts ?? 0),
    ...newestFirst(t.review.records).slice(0, TEXT_RECORDS).map(reviewRecordLine),
    ...(t.review.records.length > TEXT_RECORDS ? [`  review: ${t.review.records.length - TEXT_RECORDS} more record(s) (the value lists them)`] : []),
    ...(orphanCount(t) ? [`  freshness: ${orphanCount(t)} lineage row(s) whose artifact is gone, not read (orphaned)`] : []),
    ...(t.unread.length ? [`  not read: ${t.unread.join(", ")}`] : []),
  ];
};
const validityLines = (t: ValidityThought, m: MarkReading | undefined): string[] =>
  t.found ? validityFoundLines(t, m)
  : [`- ${t.id}: not a thought${t.forgotten === true ? `, forgotten${t.forgottenAt ? ` at ${t.forgottenAt}` : ""}` : t.forgotten === null ? " (whether it was forgotten was not read)" : ""}`];

/**
 * What the mark means, said once a reply where a thought carries it: what it counts, and how far fetch shows the
 * statements (review pass 1: it said fetch shows each, which holds to fetch's own bound).
 */
const PARTLY_SETTLED = `Partly settled: a reviewer accepted that another thought settles a statement of this one (it no longer holds, or is done). The mark sits beside the validity state and changes none: the state is the one on the thought's line, and a superseded thought with a part is superseded. It counts parts, each one pair's judgement: a statement that several thoughts each show settled counts once for each. fetch shows each statement and the words that show it, to a thought's first ${PARTS_ON_FETCH} parts.`;
/**
 * …and where the parts were not read, by each cause that holds, which the answer tells apart (review pass 2: two
 * notes were chosen by `part` under not read alone, as if their causes excluded each other, so a read without the
 * mark under a role without the table named the role alone, and the operator met the second cause only after
 * mending the first; review pass 3: an answer with no mark had one note for two causes, a mark of another shape had
 * the note for a read that could not be run, and each sent the operator to a remedy that mends nothing; review pass
 * 4: a read that could not be run had one note for a missing function and a closed one, each with the other's
 * remedy beside its own, and none for a lock):
 * - the role: the read names `part` unread where its role may not read the parts' table, whichever read it is;
 * - missing, refused, a lock: the key is null with `part` read, and the call's `settledUnread` names which. 164's
 *   function or one under it is away, or closed to the role, or the read gave up on a lock after its 200 ms;
 * - the read: the same key where the value names no cause, a core that does not say which of the three;
 * - no mark: the answer has no `settled` key beside its `settledMore`, a thought_validity from before 165;
 * - an older core: the answer has neither key, a REST core from before the mark. Nothing says the brain lacks a
 *   migration, so the note names no migrator command;
 * - the shape: a mark this server does not read, as a REST core of another release can send.
 * One note a cause, by the cause's name: a cause with no note does not compile (review pass 4: a list of pairs,
 * where a cause added to the type printed nothing).
 * Review pass 7: each of the three that names the migrator's re-apply names the stop it needs, in the words
 * preflight's remedy for the same state has. Run as the note worded it on a busy brain, the migrator refused the
 * run at its first file (a deadlock, and its own advice to stop the workers and the server).
 */
const MARK_NOT_KNOWN = "so whether a statement of the thought is settled is not known; it may hold one.";
const MARK_READ_NOT_RUN = `Partly settled not read: the brain's read of the parts standing on a thought could not be run, ${MARK_NOT_KNOWN}`;
/**
 * Where what Postgres said is, for the two causes this server names from the error's code alone (review pass 5):
 * another fault under that read raises the same code, a row-level policy on the parts' table for one, and then
 * got the function's remedy with nothing that named the fault. The core says the failure in its log, once a reason
 * until a read of the parts succeeds, as the pages' note says of theirs. And in the pages' words for the rule under
 * it (review pass 6: this promised a line "once for each cause", the sentence PR 3c-2's sixth pass took out of the
 * pages' note; the log keeps twenty reasons a label, and one cause can be two of them).
 */
const MARK_SAID_IN_LOG = "That is read from Postgres's error code alone: if the remedy does not mend it, the server's log has what Postgres said, in a line written once for each reason until a read of the parts succeeds, twenty reasons at most.";
const MARK_UNREAD_NOTE: Record<MarkCause, string> = {
  role: `Partly settled not read: the server's role may not read settled_parts (\`part\` is under not read), ${MARK_NOT_KNOWN} The server group's grant gives it the table: preflight's settled parts row says how.`,
  missing: `${MARK_READ_NOT_RUN} Migration 164's settled_parts_on, or a function under it, is missing, which \`cd db && bun migrate.ts --url <url> --reapply\` puts back, with the server and every worker stopped. ${MARK_SAID_IN_LOG}`,
  refused: `${MARK_READ_NOT_RUN} Migration 164's settled_parts_on, or a function under it, is closed to the server's role, which a grant of EXECUTE mends: preflight's validity row names the function. ${MARK_SAID_IN_LOG}`,
  lock: `Partly settled not read: the brain's read of the parts standing on a thought waited on a lock past the 200 ms it gives one, ${MARK_NOT_KNOWN} Nothing is missing: a migration or a table's maintenance holds the lock, and a call made once it is gone reads the parts.`,
  read: `${MARK_READ_NOT_RUN} The answer does not say why. Migration 164's settled_parts_on, or a function under it, is missing, which \`cd db && bun migrate.ts --url <url> --reapply\` puts back, with the server and every worker stopped; or is closed to the server's role, which a grant of EXECUTE mends; or the read waited on a lock, and a later call reads the parts.`,
  no_mark: `Partly settled not read: the brain's validity read answered with no mark, ${MARK_NOT_KNOWN} Its thought_validity is from before migration 165 (db/migrations/165_partly_settled.sql). Where 165 is not applied, \`cd db && bun migrate.ts --url <url>\` applies it; where an earlier file's read was applied by hand over it, a plain run skips the recorded file, and \`cd db && bun migrate.ts --url <url> --reapply\` runs every file again, 165 last, with the server and every worker stopped.`,
  older_core: `Partly settled not read: the REST core behind this server answered with no mark and no count of one, as a core from before the mark does, ${MARK_NOT_KNOWN} Nothing here says the brain lacks a migration: bring the core to this server's release.`,
  shape: `Partly settled not read: the answer's mark is of a shape this server does not read, as a REST core of another release can send one, ${MARK_NOT_KNOWN} The value carries the mark as it came.`,
};

/**
 * What the reply reads of a value before it says anything: each found thought's mark, read once (review pass 4:
 * every reader of it read it again, ten times a thought) with what the call says of a read that could not be made;
 * and the notes for the marks not read, one a cause, in the order the notes' record gives, which is the order the
 * text says them in and the value lists them in.
 */
const validityRead = (v: ValidityResult): { marks: Map<ValidityThought, MarkReading>; notes: string[] } => {
  const said = (v as { settledUnread?: unknown }).settledUnread;
  const marks = new Map<ValidityThought, MarkReading>();
  for (const t of v.thoughts) if (t.found) marks.set(t, markRead(t, said));
  const unread = new Set([...marks.values()].flatMap((m) => ("unread" in m ? m.unread : [])));
  return { marks, notes: (Object.keys(MARK_UNREAD_NOTE) as MarkCause[]).filter((c) => unread.has(c)).map((c) => MARK_UNREAD_NOTE[c]) };
};
/** The reply's text, from that one reading. */
const validityText = (v: ValidityResult, { marks, notes }: ReturnType<typeof validityRead>): string => {
  const read = [...marks.values()];
  return [
    `${v.thoughts.length} thought(s) on three axes — validity, review, freshness (up to ${v.cap} ids a call). A judge's confidence is raw model output, ${UNCALIBRATED}.`,
    ...(read.some((m) => (markCount(m) ?? 0) > 0) ? [PARTLY_SETTLED] : []),
    // The key for a part edited since judged, where a line that is printed carries the mark: a thought's first
    // TEXT_RECORDS parts have lines (review pass 3: chosen from every part listed, it stood above no marked line).
    ...(read.some((m) => listedParts(m).slice(0, TEXT_RECORDS).some((p) => p.editedSince === true)) ? [SETTLED_EDITED_KEY] : []),
    ...notes,
    ...v.thoughts.flatMap((t) => validityLines(t, marks.get(t))),
  ].join("\n");
};
/**
 * The validity reply. Its value is the read's JSON (AS_JSON), and since review pass 7 it carries the notes the text
 * says for a mark not read, as `settledNotes`, in the order said, as fetch's value carries its `settledNote`; absent
 * where no note is said. The text alone had them, and Claude Code, VS Code and Codex hand the model the value alone
 * (this file's head): there the model got a cause's word with no remedy, no word of the three causes only the reply
 * can tell (`read`, `older_core`, `shape`), and for the last two nothing that said the mark was not read. The field
 * is the reply's, as fetch's note is: the core's value, which REST serves, has none.
 */
export const renderValidity = (o: Outcome<ValidityResult, ValidityCode>): Reply => {
  // One reading for the text and the value's notes; a refusal has no thought to read.
  const mine = validityRead(o.ok ? o.value : { cap: 0, thoughts: [] });
  return render(o.ok && mine.notes.length ? ok({ ...o.value, settledNotes: mine.notes }) : o, (v) => validityText(v, mine), unknownRefusal, AS_JSON);
};

/**
 * Where a found thought stands against the version held (review passes 2 and 3): each part said as compared or not,
 * from `textMoved` and `seqMoved` (null: not compared). A seq not compared says why where the audit log is the cause; a
 * move with no fingerprint held is a later event alone (an edit writes an event too).
 */
function againstHeld(t: RevalidatedThought): string {
  const noSeq = t.auditUnread ? "no seq compared: the audit log could not be read" : "no seq held";
  if (t.moved === null) return t.auditUnread ? `nothing compared: no fingerprint held, and ${noSeq}` : "nothing compared: no version held";
  if (!t.moved) {
    if (t.textMoved === null) return "its seq as held (no fingerprint held)";
    if (t.seqMoved === null) return `its fingerprint as held (${noSeq}, so an event since is not seen)`;
    return "at the version held";
  }
  if (t.textMoved === true) return "moved since the version held: its fingerprint moved (an edit)";
  if (t.textMoved === null) return "moved since the version held: a later event (no fingerprint held, so whether its text moved is not said)";
  return "moved since the version held: a later event, its fingerprint as held";
}

/**
 * One revalidated thought's line (SMD-3900 PR 1): fit to act on or why not, then where it stands against the version
 * held.
 */
function revalidatedLine(t: RevalidatedThought): string {
  const verdict = t.eligible ? "fit to act on" : `NOT fit to act on (${t.reasons.map(reasonWords).join("; ")})`;
  if (!t.found) return `- ${t.id}: ${verdict}.`;
  // The maintainer's choice of 2026-12-18: a view stale only through other thoughts' edits is said, and not counted;
  // where a row on the thought's own text is stale too, the others are said as well, not as the only cause (review
  // pass 4).
  const ownStale = t.reasons.some((r) => r.axis === "freshness" && r.state === "stale");
  const n = t.othersMoved.length;
  const others = n === 0 ? "" : ownStale ? `; also views stale through ${n} other thought(s) edited or removed`
    : `; views stale only through ${n} other thought(s) edited or removed, not counted`;
  return `- ${t.id}: ${verdict}${others}; ${againstHeld(t)} (now seq ${t.auditUnread ? "unread" : t.now?.seq ?? "none"}).`;
}

/**
 * The revalidation read (SMD-3900 PR 1): the rule in a line, then a line a thought in the order asked. The value is the
 * read's JSON (AS_JSON): ids, versions, booleans and the reasons' axis and state, no thought's words.
 */
export const renderRevalidate = (o: Outcome<RevalidateResult, RevalidateCode>): Reply => render(o, (v) => [
  `${v.thoughts.length} thought(s) revalidated against the versions held (up to ${v.cap} a call). Fit to act on: validity unchallenged or supported, freshness current, legacy or none (a view stale only through another thought's edit or removal not counted), and no axis unknown.`,
  ...v.thoughts.map(revalidatedLine),
].join("\n"), unknownRefusal, AS_JSON);

export const renderDeliverableHistory = (o: Outcome<DeliverableHistoryResult, DeliverableHistoryCode>): Reply => render(o, (v) =>
  [
    v.deliverable
      ? `${deliverableLine(v.deliverable)}${v.deliverable.verification ? `; last ${verificationLine(v.deliverable.verification)}` : "; not checked yet"}.`
      : `Deliverable ${v.events[0]?.thoughtId ?? "?"}: its thought was deleted, and its events stay as history.`,
    `Every event, oldest first (${v.events.length}):`,
    ...v.events.map(deliverableEventLine),
  ].join("\n"),
  deliverableRefusal, AS_JSON);

// ── The support reads (SMD-3896 PR 2, migration 173) ─────────────────────────
// Each value is the read's JSON (AS_JSON), as validity's is: the entries and sets are data a client reads. The text
// says where the support is read from, its state, each set and each entry with its source's state, and the record's
// writer, a key's name quoted on one line.

/** thought_support's reply. `id` is the one asked for: an id that is no thought answers found false and names none. */
export const renderThoughtSupport = (o: Outcome<ThoughtSupportResult, ThoughtSupportCode>, id: string): Reply => render(o, (v) => {
  if (!v.found) return v.forgotten ? `Thought ${id} was forgotten (forget_thought): its support is not read.` : `No thought has the id ${id}.`;
  const head = v.origin === "support"
    ? `Support of ${v.thoughtId}: its support record reads ${v.state} (${v.state === "supported" ? "a whole set of its sources stands" : v.state === "unsupported" ? "no set of its sources stands" : "it names no set"}), coverage ${v.coverage}${v.thoughtMoved ? "; the thought's text has moved since the record was written" : ""}.`
    : v.origin === "derived_from"
      ? `Support of ${v.thoughtId}: no support record; its derived_from is listed, not judged — state unknown, coverage unknown.`
      : `Support of ${v.thoughtId}: none recorded — no support record and no derived_from.`;
  const w = v.writer;
  const record = v.origin === "support"
    ? [`Record ${v.facetId}, written ${v.writtenAt ?? "at an unknown time"} by ${w?.name ? quoted(w.name, 80) : "no key it names"}${w?.kind ? ` (${quoted(w.kind, 40)})` : ""}${v.recipe ? `, by model ${quoted(v.recipe.model, 80)} at prompt ${quoted(v.recipe.promptVersion, 80)}` : ""}.`,
       ...(v.sets.length ? [`Sets: ${v.sets.map((x) => `set ${x.set} ${x.standing ? "stands" : "falls"} (${counted(x.entries, "entry", "entries")})`).join("; ")}.`] : [])]
    : [];
  const entries = v.entries.length ? [`Entries (${v.entries.length}):`, ...v.entries.map((e) => `- ${e.sourceId}: ${e.relation}${e.set === null ? ", in no set" : `, set ${e.set}`} — ${e.sourceState}`)] : [];
  const moved = new Set(v.entries.filter((e) => e.sourceState === "moved").map((e) => e.sourceId.toLowerCase()));
  return [head, ...record, ...entries, ...provenanceLines(v.provenance, v.entries.map((e) => e.sourceId), "sources", { moved })].join("\n");
}, unknownRefusal, AS_JSON);

// ── Upstream entries (SMD-3895 PR 2, migration 190) ──────────────────────────
// The value is the read's JSON (AS_JSON), as the support reads' are: entries are data a client reads. The text puts
// each entry on a line, its ref and writer quoted on one line.

/** thought_upstreams' reply. `id` is the one asked for. */
export const renderThoughtUpstreams = (o: Outcome<ThoughtUpstreamsResult, ThoughtUpstreamsCode>, id: string): Reply => render(o, (v) => {
  if (!v.found) {
    return v.forgottenAt ? `Thought ${id} was forgotten (forget_thought) at ${v.forgottenAt}: its upstream entries went with it.` : `No thought has the id ${id}: a deleted thought's upstream entries go with it.`;
  }
  const head = v.entries.length
    ? `Upstreams of ${v.thoughtId} (${v.entries.length}): where its content came from, each entry's status the brain's (verified: an import it read itself; asserted: a key's word; unknown: no key named).`
    : `Upstreams of ${v.thoughtId}: none recorded.`;
  const history = v.history.length ? [`Closed (${v.history.length}${v.more ? `; ${v.more} older ones not shown` : ""}), newest first:`, ...v.history.map(upstreamEntryLine)] : [];
  return [head, ...v.entries.map(upstreamEntryLine), ...history].join("\n");
}, unknownRefusal, AS_JSON);

/** withdraw_upstream's reply. */
export const renderWithdrawUpstream = (o: Outcome<WithdrawUpstreamResult, WithdrawUpstreamCode>): Reply => render(o, (v) =>
  v.outcome === "nothing_to_withdraw" ? `Nothing to withdraw: that entry was closed already (${v.entry.closeReason}).\n${upstreamEntryLine(v.entry)}`
  : v.entry.closeReason === "unavailable" ? `Marked unavailable: the entry stays among the thought's upstreams, marked.\n${upstreamEntryLine(v.entry)}`
  : `Withdrew the entry: it moves to the thought's history.\n${upstreamEntryLine(v.entry)}`,
  (r) => r.code === "REFUSED_UPSTREAM_NOT_YOURS" ? (r.brains
      ? `Refused: entry ${r.id} is the brain's own verified import (its importer ${r.writer ? quoted(r.writer, 80) : "named no key"}): only an operator key closes one. To say the source is gone, ask an operator; or record the source in your own key's set (update_thought's \`upstreams\`) and mark that entry unavailable.`
      : `Refused: entry ${r.id} is ${r.writer ? `${quoted(r.writer, 80)}'s` : "a write naming no key's"}; a key withdraws its own entries, and an operator key any. To say the source is gone, record it in your own key's set (update_thought's \`upstreams\`) and mark that entry unavailable, or ask an operator.`)
    : r.code === "NOT_FOUND" ? `No upstream entry has the id ${r.id}.`
    : r.code === "WRITE_SCOPE_REQUIRED" ? `Refused: withdraw_upstream needs a key with write scope; ${quoted(r.key, 80)} has none.`
    : unknownRefusal(r), AS_JSON);

/** thought_dependents' reply: each thought resting on the one asked for, by its record's entry or its derived_from. */
export const renderThoughtDependents = (o: Outcome<ThoughtDependentsResult, ThoughtDependentsCode>, id: string): Reply => render(o, (v) =>
  v.dependents.length === 0
    ? `Nothing rests on ${id}: no support record names it, and no thought's derived_from does.`
    : [`Resting on ${id}, ${counted(v.dependents.length, "row", "rows")}${!v.truncated ? "" : v.dependents.length < DEPENDENTS_MAX ? `; more stand beyond these (raise \`limit\`, up to ${DEPENDENTS_MAX})` : `; more stand beyond these, past the ${DEPENDENTS_MAX} one read gives`}:`,
       ...v.dependents.map((d) => (d.origin === "support" ? `- ${d.thoughtId}: its support record ${d.facetId}, ${d.relation}${d.set === null ? ", in no set" : `, set ${d.set}`}` : `- ${d.thoughtId}: its derived_from`))].join("\n"),
  unknownRefusal, AS_JSON);

// ── What correcting a thought touches (SMD-3897 PR 2, migration 177) ─────────
// The value is the read's JSON (AS_JSON), as the support reads' are: ids, words, counts and the cursor. The text says
// the walk's reach and cut, what it covers, and each entry on a line: what depends, on what, by which record and edge.

/** An exact entry's version in words: the one asked about, the source's current one, or an earlier one. */
const impactVersion = (e: ImpactEntry) => (e.version === "replaced" ? "at the version being replaced" : e.version === "current" ? "at the current version" : e.version === "earlier" ? "at an earlier version" : "");
/** How an entry depends, from its class and edge. A record's id is said where there is one. */
function impactLine(e: ImpactEntry): string {
  const rec = e.recordId ? ` ${e.recordId}` : "";
  const at = impactVersion(e);
  const tail = `${at ? `, ${at}` : ""} (depth ${e.depth})`;
  switch (e.class) {
    case "item": return `- item ${e.id} (${e.relation}), raised from ${e.restsOn}${tail}`;
    case "thought":
      return e.via === "support" ? `- thought ${e.id} rests on ${e.restsOn} by its support record${rec}: ${e.relation ?? "no relation"}${e.set === null ? ", in no set" : `, set ${e.set}`}${tail}`
        : e.via === "citation" ? `- thought ${e.id} cites ${e.restsOn} by citation${rec}${e.relation ? ` (${e.relation})` : ""}${tail}`
        : e.via === "derived_from" ? `- thought ${e.id} rests on ${e.restsOn} by its derived_from${tail}`
        : `- thought ${e.id} rests on ${e.restsOn} by lineage row${rec} (${e.via})${tail}`;
    // Which of the pair is the older is said of the other thought by name, with no verb that runs one way (review pass
    // 4: "X is judged evolves to Y, the older of the two" read as Y the older).
    case "relation": return `- relation (context, not followed): ${e.id}, the ${e.relation === "older" ? "older" : e.relation === "newer" ? "newer" : "unplaced"} thought of a pair judged ${e.via} with ${e.restsOn}, by${rec || " no record"}${tail}`;
    case "artifact": return `- artifact ${e.id}: ${e.via} of ${e.restsOn}, lineage row${rec}${e.producedBy ? ` by ${quoted(e.producedBy, 80)}` : ""}${e.legacy ? ", legacy (backfilled)" : ""}${tail}`;
  }
}

/** thought_impact's reply. `id` is the one asked for: an id that is no thought answers found false and names none. */
export const renderThoughtImpact = (o: Outcome<ThoughtImpactResult, ThoughtImpactCode>, id: string): Reply => render(o, (v) => {
  if (!v.found) return v.forgotten ? `Thought ${id} was forgotten (forget_thought): what rests on it is not read.` : `No thought has the id ${id}.`;
  const c = v.counts;
  // Review pass 4: under a work cut the counts are what the walk found before the bound, not the whole; a version given
  // that is not the thought's current one is said, with the current one, since every entry at the current version then
  // does not rest on the one given.
  const head = `What correcting ${v.thoughtId} touches${v.cut === "work" ? ", as far as the work bound let the walk go" : ""}: ${counted(v.rows, "row", "rows")} — ${counted(c.items, "item", "items")} (${c.liveItems} open or proposed), ${counted(c.thoughts, "thought", "thoughts")}, ${counted(c.relations, "relation", "relations")}, ${counted(c.artifacts, "artifact", "artifacts")}${c.legacy ? ` (${c.legacy} from legacy lineage rows)` : ""}; ${counted(v.visited, "thought", "thoughts")} walked, this one among them, to depth ${v.reachedDepth}${!v.replaced ? "" : v.replaced === v.fingerprint ? `; version being replaced ${v.replaced}, its current one` : `; version being replaced ${v.replaced}, not its current one (now ${v.fingerprint ?? "unread"})`}.`;
  // Advice a client can take (review pass 1): a bound already at its maximum is not offered to be raised. A depth cut
  // lists the deepest thoughts' items and artifacts one level past the bound, as 177 does, so that level is named. A
  // work cut is spent in the walk's order, thoughts before items within a level, so the level it cut loses its open
  // items before its thoughts, the root's own at the first level: said, with the read that gives a thought's items whole (pass 3).
  const reach = v.cut === "work"
    ? `Cut at the work bound (${v.workCap} rows): rows may follow that no page lists, open items among them, since within a level the walk takes thoughts before items. ${v.workCap < IMPACT_WORK_MAX ? `Raise \`work_cap\` (up to ${IMPACT_WORK_MAX}); or` : "To read the rest,"} list_items with \`origin_thought\` gives a thought's own items whole, and a listed thought's own impact (its id as \`id\`) what lies under it.`
    : v.cut === "depth"
      ? `Cut at the depth bound (${v.maxDepth}): a thought at depth ${v.maxDepth} has dependents not walked; its items and artifacts are listed, at depth ${v.maxDepth + 1}. ${v.maxDepth < IMPACT_DEPTH_MAX ? `Raise \`max_depth\` (up to ${IMPACT_DEPTH_MAX}).` : "Read a thought at that depth on its own (its id as \`id\`) for what lies under it."}`
      : v.unread.length ? "Walked to its end." : "Complete: walked to its end, every record kind read.";
  const unread = v.unread.length ? [`Not read, so left out: ${v.unread.join(", ")} (the server's role cannot read their records).`] : [];
  const coverage = "Recorded dependencies only: a thought that only mentions this one is not listed (a search for its id finds those), and instruction kinds (SMD-1721) are not built.";
  const entries = v.entries.length ? [`Entries, open items first (${v.entries.length} on this page):`, ...v.entries.map(impactLine)]
    : v.rows ? ["No entry stands past the cursor now: a record changed since that page. Read again from the start."] : ["Nothing rests on it."];
  const more = v.cursor ? [`More follow. Cursor: ${v.cursor} — pass it as \`after\` with the same id, fingerprint and bounds. Each page walks again: an edit between pages may repeat or miss a row.`] : [];
  const provenance = provenanceLines(v.provenance, v.entries.filter((e) => e.class === "thought").map((e) => e.id), "thoughts", { root: v.thoughtId });
  return [head, reach, ...unread, coverage, ...entries, ...provenance, ...more].join("\n");
}, (r) => r.code === "REFUSED_CURSOR" ? r.reason === "filters"
    ? "Refused: that cursor was made for another walk — pass it with the id, fingerprint, max_depth and work_cap of the page that ended with it, or leave out `after` to start from the first page."
    : "Refused: `after` is not a thought_impact cursor — pass the `cursor` the previous page ended with, as it was given."
  : unknownRefusal(r), AS_JSON);
