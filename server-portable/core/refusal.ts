// What an operation answers when it does not do what was asked (SMD-2283): a
// typed refusal, never a sentence. `code` says which rule; `retryable` is the
// transient/final split SMD-1978 gave the session hook; the other fields are
// the facts a renderer needs to say it — the MCP layer in prose, the REST core
// as JSON. A refusal is what the principal may be told: a field the existence-
// oracle rule (SMD-1298) withholds from a key is left off by the operation.

import type { Citation, ClaimProblem, PriorityItem, PriorityProblem } from "../store.ts";
import type { ItemProblem } from "../open-items.ts";
import type { StandingFlag } from "../standing.ts";
import type { FindingInputError } from "../priority-kinds.ts";
import type { FindingSelection, PartSelection, ProposalSelection } from "./list-cursor.ts";
import type { AgentDeciderRule, TextClassWord, TextOutside, TextSource } from "../approvals.ts";

/**
 * Every refusal an operation returns. The SMD-1978 codes the session hook keys
 * on keep their names; the rest name refusals that carried no code before
 * SMD-2283. A shape refusal of capture_thought's carries a code the session
 * hook's verdictOf maps (recipes/session-capture-hook) to the mend its prose
 * gave — for a hook from the same release. An older checkout's verdictOf reads
 * the two pointer shapes as final and drops the summary, so the hook's
 * checkout is upgraded with the server (changes/smd-2283.md, Upgrading).
 */
export type Refusal =
  // The read tools.
  | { code: "NOT_FOUND"; retryable: false; id: string }               // fetch, update_thought, delete_thought, reset_capture_stamp: no such thought; job_status: no such job for this key; review_supersession_proposal: no such proposal, or a thought it names is gone; review_priority_finding: no such finding (142)
  | { code: "REFUSED_FILTER"; retryable: false; message: string }     // a metadata filter (or said_by/actor) the boundary refuses
  | { code: "REFUSED_EGRESS"; retryable: false; rule: string; reason: string; actor: string } // the query may not leave for its embedding (SMD-1903)
  | { code: "REFUSED_THREAD_INPUT"; retryable: false; problem: "key_or_id" | "key_shape" | "after_needs_key"; value?: string } // thread (SMD-3306 PR 7a-2a): neither or both of key and id; a key that is no subject key (value: it, in the text alone); after without key
  | { code: "REFUSED_SINCE"; retryable: false; value: string }        // a `since` that is neither a time nor a cursor
  // The entity graph's reads (SMD-2993 PR 1; by id alone since PR 1b, a name being the listing's).
  | { code: "ENTITY_NOT_FOUND"; retryable: false; id: string }  // entity: no entity has that id (a fact only where it is a uuid, else the text's)
  | { code: "REFUSED_CURSOR"; retryable: false; value: string; reason?: "shape" | "sort" | "filters"; sort?: "newest" | "oldest"; made?: ProposalSelection | FindingSelection | PartSelection } // list_thought_ids' `after` is not a thought id; list_thoughts' is none of this tool's cursors (shape) or was made under the other `sort` (sort: the one it was made under); list_supersession_proposals' is none of its cursors (shape, SMD-3249) or was made under other filters (filters, made: the status, lineage and judge_key it was made under — tokens, a boolean and a pass key, review pass 1); list_priority_findings' is none of its cursors (shape) or was made under another status or kind (filters, made: the status and kind it was made under, SMD-3671 PR 2); list_settled_parts' is none of its cursors (shape) or was made under another status or judge key (filters, made: the list, parts, with the status and judge_key it was made under, SMD-4446 PR 3a-2)
  // The compat search found nothing while its query's embedding provider did not answer (SMD-2891): what was
  // matched without a vector (the query's literals, or with none the query as one text) and why nothing came of it.
  | { code: "EMBEDDING_PROVIDER_UNAVAILABLE"; retryable: true; reason: string; detail: string; base: string; matched: "literals" | "text" | "none"; needles: string[]; commonNeedles: string[] }
  // The embedding call failed where nothing could be done without it (SMD-2892): a search, capture or edit whose
  // provider answered an error that is no outage (a credential refused, a model not there: final), or an edit whose
  // provider did not answer (retryable; a capture lands without the vector, a search answers by its literals).
  // `retryable` is providerDown's (embed.ts providerFault); `base`, masked, only to a key that can read (SMD-2284's
  // rule for a capture's provider); `provider`, the provider's own capped words, to the text alone.
  | { code: "EMBEDDING_PROVIDER_ERROR"; retryable: boolean; reason: string; detail: string; status?: number; setting: "OB1_LLM_BASE_URL"; check: string[]; base?: string; provider?: string }
  // capture_thought's shapes, refused before any model call (032, SMD-2014).
  | { code: "REFUSED_SUPERSEDES_SHAPE"; retryable: false; value: string; orNull: boolean } // `supersedes` is not a thought id (update_thought's also takes null)
  | { code: "REFUSED_DERIVED_FROM_SHAPE"; retryable: false; value: string; positions?: number[] } // `derived_from` entries that are not thought ids: every one's index (SMD-2470), the first's value; no positions from a REST core before SMD-2470, whose refusal an MCP server beside it renders
  | { code: "REFUSED_METADATA_SHAPE"; retryable: false; problem: MetadataProblem; key?: string; count?: number; length?: number; plugin?: string } // a caller `metadata` key or value the boundary refuses (update_thought's `metadata_patch` too: `client_key`, a plugin's key, a bad `source`)
  // capture_thought's `client_key` (SMD-3314, migration 112).
  | { code: "REFUSED_CLIENT_KEY_SHAPE"; retryable: false; value: string } // not a UUID
  | { code: "REFUSED_CLIENT_KEY_SCOPE"; retryable: false }                // a capture-only key sent one: its dedup reply would say whether an id exists
  // capture_thought's `support` (SMD-3896 PR 2, migration 173): a key that can read only, as client_key — a record's
  // answers (SOURCE_NOT_FOUND, SOURCE_MOVED…) would say whether a thought exists (the maintainer, 2026-12-18).
  | { code: "REFUSED_SUPPORT_SCOPE"; retryable: false }
  // Upstream entries (190, SMD-3895 PR 2): a capture-only key naming a thought entry, whose answer would say whether a
  // thought exists, or an import entry (the brain's own source row); and withdraw_upstream on an entry not the key's.
  | { code: "REFUSED_UPSTREAMS_SCOPE"; retryable: false; kind: "thought" | "import" }
  | { code: "REFUSED_UPSTREAM_NOT_YOURS"; retryable: false; id: string; writer: string | null; brains: boolean } // another key's entry, or the brain's own verified import (brains), to a key not of operator kind
  // capture_thought's derived_from_versions (SMD-5645 PR 1): beside `support`, naming a source `derived_from` does not
  // (`value` that name), or two versions of one source (`value` it: two cases of one name, or for a reader two names of
  // one thought). Nothing of the brain is said to a capture-only key: its names are ids, compared as sent, case aside.
  | { code: "REFUSED_DERIVED_VERSIONS"; retryable: false; reason: "with_support" | "not_in_derived_from" | "two_versions"; value?: string }
  // The input outside its schema by a rule asked once its names are read (SMD-3896 PR 2, review pass 2): a support
  // record naming one thought twice in a set, by its id and its client_key. Alike a schema's refusal (rest/app.ts) in its
  // code, its status (400) and its `issues` ({path, message} each), so a client reads either by those; unlike it, the
  // REST body carries `retryable: false`, which the schema's has not, and over MCP the text is the server's
  // ("Refused: <path>: <message>. Nothing was written."), not the SDK's "Input validation error: …". Each path and
  // message the server's own words.
  | { code: "REFUSED_INPUT"; retryable: false; issues: { path: string; message: string }[] }
  // capture_thought's `source` and update_thought's metadata_patch (SMD-3600): a label the board's importers write directly, which a ticket row's closing release reads (migration 118);
  // or a plugin's name, which only that plugin's own ctx.call writes (`plugin`, SMD-5384).
  | { code: "REFUSED_SOURCE_RESERVED"; retryable: false; source: string; plugin?: string }
  // capture_thought's pointers (SMD-1298, SMD-1978).
  | { code: "SUPERSEDES_UNJUDGED"; retryable: true; cause: "check_failed"; detail: string; noPrivilege: boolean } // the target's capture record, or whether it stands, could not be read
  | { code: "SUPERSEDES_UNJUDGED"; retryable: true; cause: "registry_away" }  // a capture key's id is not to hand while the registry may answer — whatever the target (SMD-2473)
  | { code: "REFUSED_SUPERSEDES_UNKNOWN"; retryable: false }          // the supersedes names no thought
  // The grounding rule (SMD-1733, migration 184): capture_thought's and update_thought's stance, cites and
  // allow_ungrounded. `inferred`, cites and the override are a reader's alone: a refusal of a capture-only key's
  // grounding would say whether a thought it named exists.
  | { code: "UNGROUNDED"; retryable: false; sourcesMissing?: string[] } // stance or acquisition (SMD-3895) inferred, and nothing it rests on: no cites, derived_from or support source (but contradicts) besides the write's own thought, and no allow_ungrounded; the support sources named that are no thought, to a reader
  | { code: "REFUSED_CITES_SHAPE"; retryable: false; value: string }  // a `cites` entry is not a thought id
  | { code: "CITES_MISSING"; retryable: false; named: { position: number; id: string }[] } // cites entries that name no thought (a reader's alone, so each named)
  | { code: "REFUSED_GROUNDING_SCOPE"; retryable: false; argument: "stance" | "acquisition" | "cites" | "allow_ungrounded" } // a capture-only key sent `inferred` (as its stance or its acquisition, SMD-3895), cites or the override
  // A stated valid window (SMD-2011 PR 3, migration 187): the end before the start, as given or as the row states it
  // (`standing`); and a region's clock Postgres could not read.
  | { code: "REFUSED_WINDOW_ORDER"; retryable: false; validFrom?: string; validUntil?: string; standing?: true }
  | { code: "REFUSED_WINDOW_TIME"; retryable: false; argument: "valid_from" | "valid_until" }
  | { code: "DERIVED_FROM_MISSING"; retryable: false; named: { position: number; id: string }[] } // derived_from entries that name no thought — empty for a key that cannot read (the existence-oracle rule)
  // update_thought and delete_thought: the store's refusals (018, 032, 042).
  | { code: "REFUSED_NOTHING_TO_UPDATE"; retryable: false }           // none of content, metadata_patch, supersedes, support, stance, acquisition (SMD-3895), cites (SMD-1733), valid_from or valid_until (SMD-2011)
  | { code: "REFUSED_STALE_READ"; retryable: false; id: string; currentUpdatedAt?: string } // changed since the if_unchanged_since passed
  | { code: "REFUSED_DUPLICATE_CONTENT"; retryable: false }           // the text is another thought's
  | { code: "REFUSED_WOULD_CYCLE"; retryable: false; id: string }     // the supersedes pointer would close a loop
  | { code: "REFUSED_CITED"; retryable: false; id: string; citedBy?: number; citations?: Citation[]; op?: "forget" } // statements in other thoughts rest on it (042); op: forget_thought's refusal, whose way through deletes the citations
  // forget_thought (139, 144; SMD-1723 PR 2), and a capture or an edit of a forgotten text.
  | { code: "REFUSED_CONFIRM"; retryable: false; id: string }        // forget_thought: `confirm` is not the `id` echoed exactly
  | { code: "FORGOTTEN"; retryable: false; id?: string; forgottenAt?: string } // forget_thought: forgotten already, nothing left to take (id); capture_thought, update_thought: the text was forgotten, and writing it again is the operator's (forgottenAt: when, to a key that can read)
  | { code: "REPLAYING"; retryable: true; id: string }               // forget_thought: a replay is rebuilding the brain's derived rows, and the forget, which rebuilds them for this thought, did nothing
  | { code: "REFUSED"; retryable: false; error: string }              // a refusal the store named that this server does not know
  // reset_capture_stamp (086, SMD-2744).
  | { code: "REFUSED_NOT_OPERATOR"; retryable: false; key: string; kind: string | null; unidentified?: true } // the key is not one the registry classifies operator (kind: what it is), or is capture-only; unidentified: it reached the server with no agent id, so it has no registry kind (set_priority_weights, SMD-4193 PR 2)
  | { code: "REFUSED_NOT_CAPTURE_STAMP"; retryable: false; id: string } // the thought's label is no capture-only key's a re-capture moves
  // append_thought_evidence (SMD-2690 PR 3b): the thought's own evidence list will not take an entry.
  | { code: "REFUSED_THOUGHT_EVIDENCE"; retryable: false; id: string; problem: EvidenceProblem; count?: number } // full: it holds EVIDENCE_LIMITS.entries or more (count); not_list: its metadata.evidence is no list; metadata_not_object: its metadata is no object; unstamped: it has neither updated_at nor created_at, so no edit of it can be checked against another
  | { code: "THOUGHT_EVIDENCE_BUSY"; retryable: true; id: string } // other writes moved the thought under each of the append's EVIDENCE_LIMITS.tries reads: the same call can land a moment later
  // record_thought_mentions (162, SMD-3339 PR 2): the schema holds 162's rules but the one the database alone decides.
  | { code: "REFUSED_MENTION"; retryable: false; id: string; index: number; problem: "name_normalises_to_nothing" } // mention `index` (from 0) has a name 016's normalize_entity_name makes nothing of (only spaces, separators and the punctuation it strips, such as -- or ...); nothing was written
  | { code: "THOUGHT_MENTIONS_BUSY"; retryable: true; id: string } // a lock the statement waits for (the thought's row, an entity it names, the supersession lock) was held past 162's second, Postgres ended the statement as a deadlock's victim (40P01, mapped in the store), or the statement waited past the store's one-at-a-time gate (MentionsGate); nothing was written, and the same call can land a moment later
  // Work claims (115, SMD-3598): claim_work, renew_claim, release_claim. Never a token: 115 returns one only to the
  // caller who claimed, in the value, and no refusal carries one.
  | { code: "WORK_CLAIMED"; retryable: false; ticket: string; piece: string | null; heldBy: HeldClaim[]; renewal?: true | "unread" } // live claims cover the work: another key's, the same key's without its token, or the caller's own on overlapping work; renewal, claim_work's alone: its token proved the caller's own unreleased claim on exactly this work, a renewal to 115, so that claim lapsed and another covers its work (SMD-5097) — "unread" where the read that says so failed
  | { code: "CLAIM_LIMIT"; retryable: false; ticket: string; piece: string | null; cap: number; held: number } // the holder already holds `held` live claims, the operator's cap (set_work_claim_cap); a new claim is refused until one ends or the cap is raised (SMD-3606)
  | { code: "CLAIM_NOT_FOUND"; retryable: false; id: string }         // no claim with that id
  | { code: "CLAIM_NOT_YOURS"; retryable: false; id: string; holder: string; forced: boolean; ownKey: boolean; expiresAt: string | null } // not this key with this token; forced: a force refused (the key is no operator named by its agent id); ownKey: the caller's own key holds it, under a token this call did not give
  | { code: "CLAIM_RELEASED"; retryable: false; id: string; releasedAt: string | null; takenOver: boolean; releasedBy: string | null; reason: string | null; ticketClosed: boolean } // a renewal of a claim that ended: released (by releasedBy, for reason), or taken over after it lapsed (by releasedBy); ticketClosed: board-sync released it because its ticket closed (SMD-3600)
  | { code: "REFUSED_CLAIM_INPUT"; retryable: false; problem: ClaimProblem; message: string } // an argument 115 refused by its rule (SQLSTATE 22023); message: the database's words, which never carry a token
  | { code: "REFUSED_CLAIM_KEY"; retryable: false; key: string }     // a key the registry calls ingested (an importer's) cannot claim
  | { code: "CLAIM_UNATTRIBUTED"; retryable: true; cause: "registry_away"; id: string; forced: boolean; lapsedAt?: string } // this key's agent id is not to hand while the registry may answer: its own claim made under it, by its token (forced: false), or an operator's act on a claim, which the id classifies (forced: true: a forced release, or set_claim_waiting's parked and lifted)
  | { code: "CLAIM_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" | "registry_unknown"; id: string; forced: boolean; lapsedAt?: string } // …and the registry cannot answer this server until an operator acts
  // Priority assertions (116, SMD-3664): set_priority, clear_priority, priority_history. `item` is 116's normalised
  // form of the caller's own input, so neither refusal tells a capture-only key what exists.
  | { code: "ITEM_NOT_FOUND"; retryable: false; which: "item" | "due_ref"; item: PriorityItem } // the brain holds no such item (or due reference, `which`): a thought, ticket, entity or open item (117)
  | { code: "ITEM_NOT_YOURS"; retryable: false; item: PriorityItem | null; dueRef: PriorityItem | null } // a capture-only key on anything but a thought it captured or an open item it opened, which nobody else took, or one its plugin's row stands for (or a due reference to one) — answered alike whether it exists or not
  | { code: "REFUSED_PRIORITY_INPUT"; retryable: false; problem: PriorityProblem; message: string } // an argument 116 refused by its rule (SQLSTATE 22023); message: the database's words
  | { code: "PRIORITY_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // a capture-only key's agent id, which proves its own thoughts, is not to hand while the registry may answer
  | { code: "PRIORITY_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" } // …and the registry cannot answer this server until an operator acts
  | { code: "CLAIM_CAP_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // set_work_claim_cap needs the operator's agent id to classify the key, and the registry does not give it just now (SMD-3606 PR 1b)
  | { code: "CLAIM_CAP_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" } // …and the registry cannot answer this server until an operator acts
  | { code: "SUBJECT_REPO_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // set_subject_repo needs the operator's agent id to classify the key, and the registry does not give it just now (SMD-3887 PR 3b-2)
  | { code: "SUBJECT_REPO_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" } // …and the registry cannot answer this server until an operator acts
  // set_subject_repo's mapping past its cap (153's ob1_subject_repo_map_max, 155's count): the keys it would move, a
  // remap's among them, and their targets, two thread locks apiece; `targets` null where the bound on the keys alone
  // refused. Nothing is set.
  | { code: "SUBJECT_REPO_TOO_MANY_KEYS"; retryable: false; keys: number; targets: number | null; max: number }
  | { code: "REFUSED_SUBJECT_REPO_INPUT"; retryable: false; problem: "remap_needs_repo" } // set_subject_repo: remap_previous with no repository to move the keys to
  | { code: "RELEASE_HOLDER_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // release_holder_claims needs the operator's agent id to classify the key, and the registry does not give it just now (SMD-3606 PR 3)
  | { code: "RELEASE_HOLDER_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" } // …and the registry cannot answer this server until an operator acts
  // An operator's order that ends one caller's listen streams (160, SMD-4493 PR 3a).
  | { code: "LISTEN_ORDER_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // end_listen_streams needs the operator's agent id to classify the key, and the registry does not give it just now
  | { code: "LISTEN_ORDER_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" } // …and the registry cannot answer this server until an operator acts
  // Whose logged searches a key reads (SMD-5056): an operator's key every key's, by its agent id, any other its own.
  | { code: "LOGGED_SEARCHES_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // list_logged_searches needs the key's agent id to tell an operator from the owner of its own rows, and the registry does not give it just now
  | { code: "LOGGED_SEARCHES_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" } // …and the registry cannot answer this server until an operator acts
  // The name's latest order is younger than the least time between two (160's ob1_listen_order_least_seconds): that
  // order's id and when it was made, the least time, and when the next may be. Not retryable as it stands: the caller
  // waits until `againAt`.
  | { code: "LISTEN_ORDER_TOO_SOON"; retryable: false; orderId: string; orderedAt: string; leastSeconds: number; againAt: string }
  // Open items (117, SMD-3665 PR 2): the item writers' own refusals. ITEM_NOT_FOUND, ITEM_NOT_YOURS and READ_ONLY_KEY
  // above answer them too, an open item named `{kind: "item", key: <its id>}` — ITEM_NOT_YOURS's item null for a
  // proposal a capture-only key may not decide, which names no item it may be told of.
  | { code: "REFUSED_ITEM_INPUT"; retryable: false; problem: ItemProblem; message: string } // an argument 117 refused by raising (SQLSTATE 22023): `problem` names which; message: the database's words
  | { code: "ITEM_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // a capture-only key's agent id, which proves its own items, is not to hand while the registry may answer
  | { code: "ITEM_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" | "registry_unknown" } // …the registry cannot answer until an operator acts, or the server holds no id for the key and no word why (claims.ts's registry_unknown)
  | { code: "ITEM_UNOWNABLE"; retryable: false } // a caller with no agent id at all (a plugin hook's) opening an item for no plugin row: it could never be shown its own
  | { code: "ORIGIN_NOT_FOUND"; retryable: false; thought: string } // the thought an item was to be read from is not in the brain
  | { code: "EVIDENCE_NOT_FOUND"; retryable: false; thought: string } // the thought a proposed close cites is not in the brain
  | { code: "ITEM_SETTLED"; retryable: false; item: string; status: "done" | "dropped" } // a close proposed for an item already done or dropped
  | { code: "PROPOSAL_NOT_FOUND"; retryable: false; proposal: string } // no such proposed close (told to a write key alone)
  | { code: "PROPOSAL_DECIDED"; retryable: false; proposal: string; decision: "accepted" | "rejected" | "moot" } // the proposal is decided, or moot, already
  | { code: "PROPOSAL_YOURS"; retryable: false; proposal: string } // a proposal is accepted by a key other than its proposer
  | { code: "CONFIRM_NOT_YOURS"; retryable: false; item: string } // a capture-only key may dismiss a proposed item, never confirm it
  | { code: "READ_ONLY_KEY"; retryable: false; key: string }       // a key with neither write nor capture scope — 116's refusal, met by the core's own callers alone (the manifest gives a read key no writer)
  // Deliverables (134, SMD-1715 PR 2): the writers' refusals. NOT_FOUND above answers a thought deleted under a capture.
  | { code: "WRITE_SCOPE_REQUIRED"; retryable: false; key: string } // a key without write scope reaching a deliverable writer, an approval or provenance writer, or deciding a priority finding (142's NOT_WRITE_SCOPE) — met by the core's own callers alone (the manifest gives no other key the writers)
  | { code: "SPEC_NOT_FOUND"; retryable: false; spec: string; left?: string } // capture_deliverable: the spec names no thought; left: the thought a fresh capture wrote before the record found the spec gone, which stays, named by no deliverable
  | { code: "SPEC_IS_SELF"; retryable: false; id: string } // capture_deliverable: the content is the spec's own text, and a thought cannot be its own spec
  | { code: "ALREADY_A_DELIVERABLE"; retryable: false; id: string; recordedBy: string; spec: string; checkpoint: string } // the thought is a deliverable recorded by another key, or at another spec or checkpoint
  | { code: "OUTPUT_EXISTS"; retryable: false; id: string } // capture_deliverable: the output's text (with its checkpoint line) is a thought already, not a deliverable nor this key's own leftover from this spec: a deliverable is always a thought its key wrote from its spec
  | { code: "NOT_A_DELIVERABLE"; retryable: false; id: string; deleted: boolean } // no deliverable was recorded on the thought, or its thought was deleted (deleted: its events stay as history)
  | { code: "ILLEGAL_TRANSITION"; retryable: false; id: string; from: string; to: string } // the status does not move from → to (unverified → verified or corrected, verified → corrected, corrected → verified)
  | { code: "VERIFY_NOT_YOURS"; retryable: false; id: string; as: "recorder" | "author" } // a move to verified by the key that recorded the deliverable, or a key the brain records as writing its thought
  // Ticket approvals (174, SMD-5000 PR 1b): the two writers' refusals, and ticket_approvals' REFUSED_APPROVAL_INPUT.
  // WRITE_SCOPE_REQUIRED above answers a key without write scope, asked before the store.
  | { code: "APPROVAL_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // this key's agent id is not to hand while the registry may answer: an approval names an agent, never a name
  | { code: "APPROVAL_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" | "registry_unknown" } // …the registry cannot answer until an operator acts, or knows no agent for the key (registry_unknown)
  | { code: "REFUSED_NOT_A_DECIDER"; retryable: false; key: string; kind: string | null; agentId: string | null } // the key is neither of operator kind nor a decider the operator named (declare_approval_decider)
  | { code: "REFUSED_NO_ACTIVE_KEY"; retryable: false; key: string } // the key's agent holds no key that is not revoked, so its approval would not be live, or its provenance record would not count (176)
  | { code: "APPROVAL_NO_BOARD_COPY"; retryable: false; ticket: string; problem: "no_copy" | "media_type" | "not_json" | "shape" } // the brain holds no readable copy of the ticket's text: not copied yet, or never (no_copy: a board board-sync does not read), or a malformed copy
  | { code: "APPROVAL_TEXT_DIFFERS"; retryable: false; ticket: string; differs: ("title" | "description")[]; copy: { titleSha256: string; descriptionSha256: string; copiedAt: string; linearUpdatedAt: string | null } } // a pinned hash the brain's copy does not match
  | { code: "REFUSED_APPROVAL_INPUT"; retryable: false; problem: "ticket" | "policy" | "reasons" | "pin" | "cursor" | "include_text" | "other"; message: string } // an argument 174 refused (SQLSTATE 22023), or the core before it (cursor, include_text); message: the database's words, or the core's
  | { code: "REFUSED_UNTRUSTED_TEXT"; retryable: false; ticket: string; textClass: TextClassWord; why: string; outside: TextOutside[]; unchecked: TextSource[] } // 176 (SMD-5001): a decider not of operator kind approving text whose provenance is not trusted (outside, or unknown: no record counts)
  | { code: "REFUSED_AGENT_DECIDER_RULE"; retryable: false; ticket: string; rules: AgentDeciderRule[]; recordIds: string[]; tickets: string[] } // 185 (SMD-5605): a decider not of operator kind approving text trusted by its sources that no operator-kind key recorded (no_operator_record), that its own agent recorded (decider_recorded_text; recordIds: its agent's records' ids, the open one and outside ones it closed itself, a name the MCP guard holds to a uuid), or that cites a ticket whose text breaks the rule (cited_ticket_breaks_rule; tickets: their keys); a vouched text breaks none
  // Ticket text provenance (176, SMD-5001 PR 2): the writers' refusals beside REFUSED_NO_ACTIVE_KEY above, and
  // REFUSED_PROVENANCE_INPUT, record_ticket_text's and the read's. WRITE_SCOPE_REQUIRED answers a key without write
  // scope, asked before the store.
  | { code: "PROVENANCE_UNATTRIBUTED"; retryable: true; cause: "registry_away" } // this key's agent id is not to hand while the registry may answer: a record names an agent, never a name
  | { code: "PROVENANCE_UNATTRIBUTED"; retryable: false; cause: "registry_misconfigured" | "registry_refused" | "registry_unknown" } // …the registry cannot answer until an operator acts, or knows no agent for the key (registry_unknown)
  | { code: "PROVENANCE_NO_BOARD_COPY"; retryable: false; ticket: string; problem: "no_copy" | "media_type" | "not_json" | "shape" } // no hashes named, and the brain holds no readable copy of the ticket's text to record
  | { code: "REFUSED_PROVENANCE_INPUT"; retryable: false; problem: "ticket" | "sources" | "note" | "pin" | "other"; message: string } // an argument 176 refused (SQLSTATE 22023), or a source the server refuses before 176 (problem sources); message: the database's words, or the server's
  // The agenda (123, SMD-3669): holder mine reads work_claims, which a role without the claims group may not.
  | { code: "CLAIMS_UNREADABLE"; retryable: false } // the server's database role lacks the claims group, so it cannot read whose claims are whose
  | { code: "ORDER_UNAVAILABLE"; retryable: false } // order due on a brain before migration 129 (SMD-4192), whose agenda has the priority order alone
  // A read's own priority weights (SMD-4193): the agenda's and search_thoughts'. `rule`: the database refused them by
  // 122's rule (SQLSTATE 22023; the schema refuses a name or a range first, so in practice cap below
  // unblocks_many_at), message its words, naming the weight; `unranked`: search_thoughts given weights with neither
  // priority_weight above 0 nor min_priority, so nothing would read them. `named`: the weights the refusal names.
  | { code: "REFUSED_WEIGHTS"; retryable: false; problem: "rule" | "unranked"; message: string; named: string[] }
  // review_priority_finding (142, SMD-3671 PR 2): `problem` is 142's own error. REFUSED_FINDING_INPUT, a decision's
  // arguments that do not go together, 142's rules alone, asked after who may decide (a settled finding's level above 0 among them);
  // REFUSED_FINDING_DECISION, the finding's state: decided or moot already (`status`, `statusUnread` for a status this
  // server does not know), nothing of the operator's to
  // clear, or the writer refusing the outcome (`writerCode`, its own code), the finding left pending. `message`: 142's
  // words, or the core's.
  | { code: "REFUSED_FINDING_INPUT"; retryable: false; problem: FindingInputError; message: string }
  | { code: "REFUSED_FINDING_DECISION"; retryable: false; id: string; problem: "NOT_PENDING" | "NOTHING_TO_CLEAR" | "WRITER_REFUSED"; message: string; status?: "accepted" | "rejected" | "moot" | (string & {}); statusUnread?: true; writerCode?: string }
  // review_supersession_proposal (029/036, 070, 094; SMD-3338): `id` the proposal's. The first three are the checks
  // `force` waives on an accept, as the CLI's --force does.
  | { code: "REFUSED_EDITED_SINCE"; retryable: false; id: string; olderEdited: boolean; newerEdited: boolean } // a text moved since the pair was judged (as a stale row's most often has)
  | { code: "REFUSED_LINEAGE_PAIR"; retryable: false; id: string; status: string | null; flags: StandingFlag[] } // one side's derived_from names the other (070); flags: a WRITER flag the force would also waive
  | { code: "REFUSED_WRITER"; retryable: false; id: string; status: string; flags: StandingFlag[]; edited: boolean; lapses: { older: number; newer: number } } // the side to stand is a capture-only key's text or of a lower trust (094)
  | { code: "REFUSED_REVIEW_ARGUMENT"; retryable: false; problem: ReviewArgumentProblem } // an argument the decision does not take
  | { code: "REFUSED_DIRECTION_REQUIRED"; retryable: false; id: string; verdict: string } // the verdict names no current side: pass a direction
  | { code: "REFUSED_ALREADY_ACCEPTED"; retryable: false; id: string; supersedingId: string } // a reject undoes it first
  | { code: "REFUSED_ALREADY_SUPERSEDES"; retryable: false; id: string; supersedingId: string; currentId: string } // the side to stand supersedes a third thought
  | { code: "REFUSED_PROPOSAL_WOULD_CYCLE"; retryable: false; id: string; supersedingId: string; supersededId: string; chainTooLong: boolean } // the pointer would close a loop, or the chain passes update_thought's walk (chainTooLong)
  | { code: "REFUSED_SUPERSEDED_GONE"; retryable: false; id: string; supersededId: string } // the thought to be superseded was deleted
  // review_settled_part (171; SMD-4446 PR 3b-2): `id` the part's. It also answers REFUSED_EDITED_SINCE, which `force`
  // waives on an accept, and REFUSED_REVIEW_ARGUMENT.
  // A stale read carries the part's status now and whether that is the status the caller gave (then the decision's
  // time is what differs). Not the time of the part's decision (review pass 1: with it the refusal was itself the
  // read, and a caller overrode another reviewer's decision on it, unseen who had decided and with what note).
  | { code: "REFUSED_PART_STALE_READ"; retryable: false; id: string; status: string; sameStatus: boolean } // the part is no longer the decision the caller read
  | { code: "REFUSED_PART_ALREADY_DECIDED"; retryable: false; id: string; status: "accepted" | "rejected"; sinceRead: boolean } // the decision repeats the part's status; sinceRead: another reviewer made it after the caller's read
  // SMD-4446 PR 3b-5: `shownBy` the thought whose words show the part settled, the one an accept believes; `edited`
  // a text moved since the part was judged too, which force would also waive.
  | { code: "REFUSED_PART_WRITER"; retryable: false; id: string; status: string; shownBy: "older" | "newer"; captureOnly: boolean; lowerTrust: boolean; edited: boolean } // the showing thought is a capture-only key's text or of lower trust (the proposals' WRITER rule, read for a part)
  // The worker actions (SMD-2132, SMD-2272).
  | { code: "REFUSED_EMPTY_WORK_TYPE"; retryable: false }            // a work_type required, or given but blank
  | { code: "REFUSED_LIVE_LEASE_NEEDS_WORKER"; retryable: false }    // release_stale_leases' include_live without a worker_id
  | { code: "RUN_WORKER_DRAIN_NOT_AVAILABLE"; retryable: false };    // run_worker without dry_run: true — the executing drain is deferred (SMD-2304)

/** A claim in the way of a claim or a renewal, as a refusal names it: its id, work, holder, times and whether the caller's own key holds it — never its label, another key's free text, nor anything that proves ownership. */
export type HeldClaim = { id: string; issue: string; piece: string | null; holder: string; holderKind: string | null; claimedAt: string; expiresAt: string; ownKey: boolean };
/**
 * What a decision does not take (SMD-3338), as the CLI refuses it: a direction or force on a reject, or a note
 * beginning with the pass's own marker (067). And a part's (SMD-4446 PR 3b-2): the time of the decision read with a
 * status that has none (pending, stale), or a decided status without it.
 */
export type ReviewArgumentProblem = "direction_on_reject" | "force_on_reject" | "note_marker" | "was_at_without_decision" | "was_at_missing";

/** Why a thought's evidence list will not take an entry (SMD-2690 PR 3b). */
export type EvidenceProblem = "full" | "not_list" | "metadata_not_object" | "unstamped";
/**
 * append_thought_evidence's bounds (SMD-2690 PR 3b), beside the refusal that
 * names the list's: a label, a source and an excerpt as smart-ingest's
 * vendored append took them, held, and a list a thought's metadata carries in
 * every read; `tries`, how often an append reads the thought before it answers
 * that the thought is busy.
 */
export const EVIDENCE_LIMITS = { label: 200, excerpt: 2_000, source: 200, entries: 100, tries: 10 } as const;

/** What is wrong with a caller's `metadata` argument (SMD-2014). */
export type MetadataProblem = "too_many_keys" | "bad_key" | "reserved_key" | "ticket_key" | "plugin_key" | "bad_source" | "bad_value" | "value_too_long" | "bad_kind" | "bad_text" | "bad_number" | "too_deep" | "too_large";
/**
 * The keys a ticket's lifecycle is read from (068's head and node_lifecycle,
 * 071's dependencies, 079's pairing, board-sync's plan), which a key that cannot
 * read may not set (SMD-2617). `ticket` files a thought under a ticket, read
 * ahead of `issue` (SMD-2657).
 */
export const TICKET_META_KEYS = ["issue", "ticket", "status", "status_type", "linear_updated_at"] as const;
/** The keys as the tool description and the refusal name them, one rendering for both. */
export const TICKET_META_KEYS_TEXT = TICKET_META_KEYS.map((k) => `\`${k}\``).join(", ");
/**
 * The shape of a `source` label a capture may carry (SMD-1298): what the egress
 * policy's `source:` term and a per-source weight can key on — lower-case, no
 * spaces, bounded. Not a vocabulary: the hook says `claude-code` or `codex`,
 * an importer says what it imports from, and the default stays `mcp`. An
 * update_thought patch's `source` is held to it too (SMD-5384): here, beside
 * the refusals, so the write path need not load the schemas.
 */
export const SOURCE_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
/**
 * The bounds a caller's `metadata` is held to (SMD-2014, widened by SMD-4769): here, beside the refusal that names them,
 * so its words need not load the write path. At most META_KEYS_MAX keys; a key the brain reads (META_SCALAR_KEYS) a
 * string, number or boolean of at most META_VALUE_MAX UTF-16 units (`kind` a word as a key is); any other key any JSON
 * value, nested at most META_DEPTH_MAX arrays or objects deep; the whole at most META_BYTES_MAX bytes as compact UTF-8
 * JSON, each capture's (a write key's re-capture merges its keys onto the row's, as 080 always has).
 */
export const META_VALUE_MAX = 200;
export const META_KEYS_MAX = 32;
export const META_DEPTH_MAX = 4;
export const META_BYTES_MAX = 32_768;
/**
 * The caller keys the brain reads (SMD-4769's survey): the ticket keys; `sensitivity_tier`, which a nested value would
 * hold back from no pass; the board's `project`, `priority` and `due_date`; `confidence`, which db/metadata-norm.ts reads;
 * `summary_model`, the session hook's; and `kind`, a caller's name for what kind of thought it wrote, since `type` is the
 * extractor's. Each stays one value on one line.
 */
export const META_SCALAR_KEYS = [...TICKET_META_KEYS, "sensitivity_tier", "project", "priority", "due_date", "confidence", "summary_model", "kind"] as const;
/**
 * The server's own keys a capture's metadata may not name, as the tool description lists them: core/writes.ts's
 * RESERVED_META holds them, and test-rest keeps the two alike.
 */
export const RESERVED_META_TEXT = "`source` (use the `source` argument), the extractor's `type`, `type_raw`, `topics`, `people`, `action_items` and `dates_mentioned`, the actor's `actor_kind`, `actor_name` and `trust` (use the `trust` argument), `embedding_model`, `metadata_extraction_failed`, `evidence` (use append_thought_evidence) and `client_key` (use the `client_key` argument)";

export type RefusalCode = Refusal["code"];

/**
 * What each refusal may say beside its code and its `retryable` to a client
 * that reads values, not words (the MCP `structuredContent`, the REST core's
 * JSON): ids, times, counts, rule tokens — never the caller's raw input or the
 * store's wording, which a renderer bounds into its text. One entry per code,
 * so a new refusal fails to compile until its facts are declared beside it
 * (SMD-2283 PR 3; the list lived in render.ts, a second file to remember).
 */
type Facts = { [C in RefusalCode]: (r: Extract<Refusal, { code: C }>) => Record<string, unknown> };
const none = () => ({});
const FACTS: Facts = {
  NOT_FOUND: none,
  REFUSED_FILTER: none,
  REFUSED_EGRESS: (r) => ({ rule: r.rule }),
  REFUSED_SINCE: none,
  // Which rule; a key that is no subject key is the caller's raw input, and stays in the text.
  REFUSED_THREAD_INPUT: (r) => ({ problem: r.problem }),
  // The id only where it is a uuid: the caller's other text rides the words alone, so both doors give one value (review pass 1).
  ENTITY_NOT_FOUND: (r) => (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(r.id) ? { id: r.id } : {}),
  // list_thoughts' (SMD-2995): which way the cursor would not do, and the sort it was made under — never the cursor itself;
  // list_supersession_proposals' (SMD-3249), list_priority_findings' and list_settled_parts' the filters it was made under.
  REFUSED_CURSOR: (r) => ({ ...(r.reason ? { reason: r.reason } : {}), ...(r.sort ? { sort: r.sort } : {}), ...(r.made ? { made: r.made } : {}) }),
  // The provider's marker word and what was matched: the endpoint and the literals are in the text.
  EMBEDDING_PROVIDER_UNAVAILABLE: (r) => ({ reason: r.reason, matched: r.matched }),
  // The marker word, the provider's status and the setting to check: the endpoint (a reader's alone) and the
  // provider's own words ride the text, as EMBEDDING_PROVIDER_UNAVAILABLE's endpoint does — a URL is no token.
  EMBEDDING_PROVIDER_ERROR: (r) => ({ reason: r.reason, ...(r.status !== undefined ? { status: r.status } : {}), setting: r.setting, check: r.check }),
  REFUSED_SUPERSEDES_SHAPE: none,
  // The malformed entries' indices, the ones the session hook drops (SMD-2470) — to every key, the capture-only key
  // included: a shape says nothing of whether a thought exists (SMD-1298), unlike DERIVED_FROM_MISSING's positions.
  // The value itself is the caller's raw input, and stays in the text. A refusal from a REST core before SMD-2470 has
  // none, and says none, as that core did (review pass 1: read unguarded, it threw, and the refusal came out a fault).
  REFUSED_DERIVED_FROM_SHAPE: (r) => (r.positions?.length ? { positions: r.positions } : {}),
  // Which rule, and the key, so a client reading values knows what to drop
  // (SMD-2617) — unless the key itself is malformed: a bad key is the
  // caller's raw input, and stays in the text.
  // The counts a client trims by (SMD-4769 review pass 2): how many keys, how long a value, how many bytes in all —
  // numbers, never the caller's words.
  // The plugin a `plugin_key`'s label belongs to (SMD-5384).
  REFUSED_METADATA_SHAPE: (r) => ({ problem: r.problem, ...(r.key !== undefined && r.problem !== "bad_key" ? { key: r.key } : {}), ...(r.count !== undefined ? { count: r.count } : {}), ...(r.length !== undefined ? { length: r.length } : {}), ...(r.plugin !== undefined ? { plugin: r.plugin } : {}) }),
  REFUSED_CLIENT_KEY_SHAPE: none,
  REFUSED_CLIENT_KEY_SCOPE: none,
  REFUSED_SUPPORT_SCOPE: none,
  REFUSED_UPSTREAMS_SCOPE: (r) => ({ kind: r.kind }),
  REFUSED_UPSTREAM_NOT_YOURS: (r) => ({ id: r.id, writer: r.writer, brains: r.brains }),
  REFUSED_DERIVED_VERSIONS: (r) => ({ reason: r.reason, ...(r.value !== undefined ? { value: r.value } : {}) }),
  // The paths and messages are the server's words, never the caller's text: the schema's issues are told so too.
  REFUSED_INPUT: (r) => ({ issues: r.issues }),
  REFUSED_SOURCE_RESERVED: (r) => ({ source: r.source, ...(r.plugin !== undefined ? { plugin: r.plugin } : {}) }),
  SUPERSEDES_UNJUDGED: none,
  REFUSED_SUPERSEDES_UNKNOWN: none,
  // The derived_from indices to drop — present only for a caller allowed to
  // know they exist (SMD-1978); what the session hook mends by.
  DERIVED_FROM_MISSING: (r) => (r.named.length ? { positions: r.named.map((n) => n.position) } : {}),
  // The grounding rule (SMD-1733): the support sources that name no thought, the cites positions to drop, and which
  // argument a capture-only key may not send.
  UNGROUNDED: (r) => (r.sourcesMissing?.length ? { sourcesMissing: r.sourcesMissing } : {}),
  REFUSED_CITES_SHAPE: none,
  CITES_MISSING: (r) => ({ positions: r.named.map((n) => n.position) }),
  REFUSED_GROUNDING_SCOPE: (r) => ({ argument: r.argument }),
  // A stated window (SMD-2011 PR 3): the two times out of order, and whether the start is the row's own.
  REFUSED_WINDOW_ORDER: (r) => ({ ...(r.validFrom ? { validFrom: r.validFrom } : {}), ...(r.validUntil ? { validUntil: r.validUntil } : {}), ...(r.standing ? { standing: true } : {}) }),
  REFUSED_WINDOW_TIME: (r) => ({ argument: r.argument }),
  REFUSED_NOTHING_TO_UPDATE: none,
  REFUSED_STALE_READ: (r) => (r.currentUpdatedAt ? { currentUpdatedAt: r.currentUpdatedAt } : {}),
  REFUSED_DUPLICATE_CONTENT: none,
  REFUSED_WOULD_CYCLE: none,
  REFUSED_CITED: (r) => (r.citedBy !== undefined ? { citedBy: r.citedBy } : {}),
  REFUSED_CONFIRM: none,
  // When the text was forgotten, as a value: never the text, nor a fingerprint of it.
  FORGOTTEN: (r) => ({ ...(r.id ? { id: r.id } : {}), ...(r.forgottenAt ? { forgottenAt: r.forgottenAt } : {}) }),
  REPLAYING: (r) => ({ id: r.id }),
  REFUSED: none,
  // The key's own name and kind are in the text, not here: a name is the
  // env's, not a token, and the kind is the registry's word about the key.
  REFUSED_NOT_OPERATOR: none,
  REFUSED_NOT_CAPTURE_STAMP: none,
  REFUSED_THOUGHT_EVIDENCE: (r) => ({ problem: r.problem, ...(r.count !== undefined ? { count: r.count } : {}) }),
  THOUGHT_EVIDENCE_BUSY: none,
  REFUSED_MENTION: (r) => ({ index: r.index, problem: r.problem }),
  THOUGHT_MENTIONS_BUSY: none,
  // The claims in the way, as values a client acts on: ids, holders (a key's name, the env's), kinds and times — the
  // piece rides the text, being another key's words (SMD-3598). claim_work's renewal mark too, which its words say (SMD-5097).
  WORK_CLAIMED: (r) => ({ heldBy: r.heldBy.map((c) => ({ id: c.id, holder: c.holder, holderKind: c.holderKind, claimedAt: c.claimedAt, expiresAt: c.expiresAt, ownKey: c.ownKey })), ...(r.renewal !== undefined ? { renewal: r.renewal } : {}) }),
  // The holder's cap and how many live claims it holds, as values a client acts on; the ticket and piece ride the text (the piece is the caller's own words).
  CLAIM_LIMIT: (r) => ({ cap: r.cap, held: r.held }),
  CLAIM_NOT_FOUND: none,
  CLAIM_NOT_YOURS: (r) => ({ forced: r.forced, ownKey: r.ownKey }),
  CLAIM_RELEASED: (r) => ({ ...(r.releasedAt ? { releasedAt: r.releasedAt } : {}), takenOver: r.takenOver, ticketClosed: r.ticketClosed }),
  REFUSED_CLAIM_INPUT: (r) => ({ problem: r.problem }),
  REFUSED_CLAIM_KEY: none,
  // When the caller's own claim had lapsed (SMD-3705 review pass 1): another claim may cover its work by now.
  CLAIM_UNATTRIBUTED: (r) => ({ cause: r.cause, id: r.id, forced: r.forced, ...(r.lapsedAt ? { lapsedAt: r.lapsedAt } : {}) }),
  // The item as 116 keys it — a uuid or a ticket key, the caller's own input normalised — and which argument named it.
  ITEM_NOT_FOUND: (r) => ({ which: r.which, item: r.item }),
  ITEM_NOT_YOURS: (r) => ({ item: r.item, dueRef: r.dueRef }),
  REFUSED_PRIORITY_INPUT: (r) => ({ problem: r.problem }),
  READ_ONLY_KEY: none,
  PRIORITY_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  CLAIM_CAP_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  SUBJECT_REPO_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  SUBJECT_REPO_TOO_MANY_KEYS: (r) => ({ keys: r.keys, targets: r.targets, max: r.max }),
  REFUSED_SUBJECT_REPO_INPUT: (r) => ({ problem: r.problem }),
  RELEASE_HOLDER_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  LISTEN_ORDER_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  LOGGED_SEARCHES_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  LISTEN_ORDER_TOO_SOON: (r) => ({ orderId: r.orderId, orderedAt: r.orderedAt, leastSeconds: r.leastSeconds, againAt: r.againAt }),
  // The open items' (SMD-3665 PR 2): ids and the words 117 answers in, never another key's text.
  REFUSED_ITEM_INPUT: (r) => ({ problem: r.problem }),
  ITEM_UNOWNABLE: none,
  ITEM_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  ORIGIN_NOT_FOUND: (r) => ({ thought: r.thought }),
  EVIDENCE_NOT_FOUND: (r) => ({ thought: r.thought }),
  ITEM_SETTLED: (r) => ({ item: r.item, status: r.status }),
  PROPOSAL_NOT_FOUND: (r) => ({ proposal: r.proposal }),
  PROPOSAL_DECIDED: (r) => ({ proposal: r.proposal, decision: r.decision }),
  PROPOSAL_YOURS: (r) => ({ proposal: r.proposal }),
  CONFIRM_NOT_YOURS: (r) => ({ item: r.item }),
  WRITE_SCOPE_REQUIRED: none,
  SPEC_NOT_FOUND: (r) => ({ spec: r.spec, ...(r.left ? { left: r.left } : {}) }),
  SPEC_IS_SELF: (r) => ({ id: r.id }),
  ALREADY_A_DELIVERABLE: (r) => ({ id: r.id, recordedBy: r.recordedBy, spec: r.spec, checkpoint: r.checkpoint }),
  OUTPUT_EXISTS: (r) => ({ id: r.id }),
  NOT_A_DELIVERABLE: (r) => ({ id: r.id, deleted: r.deleted }),
  ILLEGAL_TRANSITION: (r) => ({ id: r.id, from: r.from, to: r.to }),
  VERIFY_NOT_YOURS: (r) => ({ id: r.id, as: r.as }),
  APPROVAL_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  REFUSED_NOT_A_DECIDER: (r) => ({ kind: r.kind, agentId: r.agentId }),
  REFUSED_NO_ACTIVE_KEY: none,
  APPROVAL_NO_BOARD_COPY: (r) => ({ ticket: r.ticket, problem: r.problem }),
  APPROVAL_TEXT_DIFFERS: (r) => ({ ticket: r.ticket, differs: r.differs, copy: r.copy }),
  REFUSED_APPROVAL_INPUT: (r) => ({ problem: r.problem }),
  PROVENANCE_UNATTRIBUTED: (r) => ({ cause: r.cause }),
  PROVENANCE_NO_BOARD_COPY: (r) => ({ ticket: r.ticket, problem: r.problem }),
  REFUSED_PROVENANCE_INPUT: (r) => ({ problem: r.problem }),
  REFUSED_UNTRUSTED_TEXT: (r) => ({ ticket: r.ticket, textClass: r.textClass, why: r.why, outside: r.outside, unchecked: r.unchecked }),
  REFUSED_AGENT_DECIDER_RULE: (r) => ({ ticket: r.ticket, rules: r.rules, recordIds: r.recordIds, tickets: r.tickets }),
  CLAIMS_UNREADABLE: none,
  ORDER_UNAVAILABLE: none,
  // The weights it names, from the known names alone: the database's words ride the text.
  REFUSED_WEIGHTS: (r) => ({ problem: r.problem, named: r.named }),
  // 142's error as a token, the finding's status and the writer's code: its words ride the text.
  REFUSED_FINDING_INPUT: (r) => ({ problem: r.problem }),
  REFUSED_FINDING_DECISION: (r) => ({ id: r.id, problem: r.problem, ...(r.status ? { status: r.status } : {}), ...(r.statusUnread ? { statusUnread: true } : {}), ...(r.writerCode ? { writerCode: r.writerCode } : {}) }),
  // A decision's refusals: the proposal's and its thoughts' ids, the flags as
  // tokens and the counts — the writers' names are in the text.
  REFUSED_EDITED_SINCE: (r) => ({ id: r.id, olderEdited: r.olderEdited, newerEdited: r.newerEdited }),
  REFUSED_LINEAGE_PAIR: (r) => ({ id: r.id, ...(r.status ? { status: r.status } : {}), flags: r.flags }),
  REFUSED_WRITER: (r) => ({ id: r.id, status: r.status, flags: r.flags, edited: r.edited, lapses: r.lapses }),
  REFUSED_REVIEW_ARGUMENT: (r) => ({ problem: r.problem }),
  REFUSED_DIRECTION_REQUIRED: (r) => ({ id: r.id, verdict: r.verdict }),
  REFUSED_ALREADY_ACCEPTED: (r) => ({ id: r.id, supersedingId: r.supersedingId }),
  REFUSED_ALREADY_SUPERSEDES: (r) => ({ id: r.id, supersedingId: r.supersedingId, currentId: r.currentId }),
  REFUSED_PROPOSAL_WOULD_CYCLE: (r) => ({ id: r.id, supersedingId: r.supersedingId, supersededId: r.supersededId, chainTooLong: r.chainTooLong }),
  REFUSED_SUPERSEDED_GONE: (r) => ({ id: r.id, supersededId: r.supersededId }),
  REFUSED_PART_STALE_READ: (r) => ({ id: r.id, status: r.status, sameStatus: r.sameStatus }),
  REFUSED_PART_ALREADY_DECIDED: (r) => ({ id: r.id, status: r.status, sinceRead: r.sinceRead }),
  REFUSED_PART_WRITER: (r) => ({ id: r.id, status: r.status, shownBy: r.shownBy, captureOnly: r.captureOnly, lowerTrust: r.lowerTrust, edited: r.edited }),
  REFUSED_EMPTY_WORK_TYPE: none,
  REFUSED_LIVE_LEASE_NEEDS_WORKER: none,
  RUN_WORKER_DRAIN_NOT_AVAILABLE: none,
};

/** A refusal as a value: its code, whether a retry can help, and its declared facts (FACTS). */
export function refusalValue(r: Refusal): Record<string, unknown> {
  return { code: r.code, retryable: r.retryable, ...((FACTS[r.code] ?? none) as (r: Refusal) => Record<string, unknown>)(r) };
}

/**
 * An operation's answer: the typed value, or the refusal. A fault — the store
 * down, a missing migration — is thrown, not returned. `C` narrows the codes an
 * operation can refuse with, so a caller that words each code (render.ts, the
 * REST routes) must word every one, and no other.
 */
export type Outcome<T, C extends RefusalCode = RefusalCode> = { ok: true; value: T } | { ok: false; refusal: Extract<Refusal, { code: C }> };

export const ok = <T>(value: T): Outcome<T, never> => ({ ok: true, value });
// The parameter is the refusal's own member, not a type parameter of it, so a
// field it does not declare (`citeBy` for `citedBy`) is an excess property.
export const refuse = <T = never, C extends RefusalCode = RefusalCode>(refusal: Extract<Refusal, { code: C }> & { code: C }): Outcome<T, C> => ({ ok: false, refusal } as unknown as Outcome<T, C>);

/**
 * How long a caller told to retry is asked to wait, in seconds. The REST core
 * (rest/app.ts) sends it as `Retry-After` with each 503 it marks retryable: a
 * busy registry, an unavailable store, an operation's or a plugin's retryable
 * refusal, a run's reported end whose wait its calls in flight outlasted (RUN_HELD). The exception is the 503 for an unreachable authorization server,
 * which asks for UNREACHABLE_RETRY_AFTER_SECONDS (oauth-edge.ts) instead. The
 * MCP server sends it with its busy refusal (mcp-server/app.ts). Advisory, as
 * `Retry-After` is: the "few seconds" that mcp-edge.ts's BUSY_MESSAGE names.
 * One value for both servers (SMD-4736), so a change to it changes every such
 * wait.
 */
export const RETRY_AFTER_SECONDS = 2;

/**
 * A fault an operation threw, typed for a caller that wants a code: FAILED,
 * with the thrown message, and no `retryable`. The fault is unclassified — a
 * missing migration and a dropped connection read alike here — so the server
 * states neither verdict rather than one it does not know (review pass 4:
 * `retryable: false` called a restarting database final while capture called
 * it retryable). One classifier for every fault, capture's STORE_UNAVAILABLE
 * included, is SMD-2461, which adds the field back.
 */
export type Failure = { code: "FAILED"; message: string };
export const failure = (err: unknown): Failure => ({ code: "FAILED", message: messageOf(err) });

/**
 * What a thrown value says: an Error's message, anything else as String()
 * prints it — and something String() cannot print (a null-prototype object, a
 * throwing toString) a fixed phrase rather than a second throw inside the
 * caller's catch (review pass 6).
 */
function messageOf(err: unknown): string {
  try {
    return (err as Error)?.message ?? String(err);
  } catch {
    return "a fault that could not be printed";
  }
}