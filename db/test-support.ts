/**
 * test-support.ts — the scaffolding every database-backed suite was rewriting.
 *
 * Nine files reset the schema, six applied migrations, eight defined the same
 * `assert`. That is not merely repetitive: when migration 007 added
 * `thought_chunks`, the reset had to change in nine places, and `DROP TABLE
 * thoughts CASCADE` drops the foreign-key constraint rather than the dependent
 * table — so a suite that missed the new line left a stale chunk table at the
 * previous suite's vector width, and the next suite died on a dimension mismatch.
 * That failure was invisible locally, where each run gets a fresh container, and
 * only appeared in CI, where one Postgres is shared across every step.
 *
 * One definition means the next table added here is added once.
 */

import { SQL } from "bun";
import { DEFAULT_CHUNK_CONTEXT, DEFAULT_TRGM_INDEX, migrationValues, substituteMigration } from "./config.mjs";
import { grantedTables } from "./grants.mjs";
import { alignVectorSearchPath, HNSW_BOUNDS, MATCH_THOUGHTS_SIGNATURE, SEARCH_THOUGHTS_CURRENT_SIGNATURE, SEARCH_THOUGHTS_CURRENT_SIGNATURE_7, SEARCH_THOUGHTS_HYBRID_SIGNATURE, SEARCH_THOUGHTS_HYBRID_SIGNATURE_7, SEARCH_THOUGHTS_KEYWORD_SIGNATURE, SUPERSEDED_SIGNATURES, UPDATE_THOUGHT_SIGNATURE, quoteIdent } from "./plan-config.mjs";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { constants as osConstants } from "node:os";
import { basename, join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { migrationSha } from "./version.mjs";
import { LOOPBACK_HOSTS, REMOTE_DB_FLAG, RETIRED_REMOTE_DB_FLAG, identityRefusal, reachedDatabaseRefusal, resetRefusal, socketRefusal } from "./connect.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, "migrations");

/** bench-hnsw.ts's kept-corpus marker table (SMD-1493): the bench writes and reads it by this name, the reuse suite plants and drops its own, and `dropSchema` refuses a database holding one. */
export const BENCH_MARKER = "bench_hnsw_corpus";
/** Whether the database holds the marker table — the one probe the bench, the reuse suite and `dropSchema` share. */
export async function hasKeptCorpus(sql: SQL): Promise<boolean> {
  const [{ has }] = await sql`SELECT to_regclass(${BENCH_MARKER}) IS NOT NULL AS has`;
  return Boolean(has);
}

/**
 * Every table the schema owns, in drop order — dependents first. `thoughts` is
 * dropped CASCADE, which removes constraints pointing AT it but not the tables
 * holding them, so anything with a foreign key has to be named before it.
 */
const TABLES = [
  // 087's posted record (SMD-2681): no foreign key either way.
  "board_findings_posted",
  // 190's upstream entries (SMD-3895 PR 2): a foreign key to thoughts.
  "thought_upstreams",
  "thought_sources",
  "thought_facets",
  "thought_audit",
  "thought_chunks",
  // 093's kept windows (SMD-2694): a foreign key to the claims, so before them.
  "extraction_progress",
  "thought_work_claims",
  "supersession_proposals",
  // 151's settled parts (SMD-4446): two foreign keys to `thoughts`, so before it.
  "settled_parts",
  "ob1_entity_edges",
  "thought_entities",
  "ob1_entities",
  // 064's page store (SMD-1812): the revisions reference the sections, the
  // sections the pages, the pages `thoughts` — so all three before it.
  "page_section_revisions",
  "page_sections",
  "pages",
  "thoughts",
  "ob1_agent_keys",
  "ob1_agents",
  "schema_migrations",
  // 166's record of which migration made a function's form (SMD-4742): no foreign key either way.
  "ob1_function_forms",
  "ob1_config",
  // 034's opt-in query log (SMD-1295): no foreign key either way, so its place
  // in the order is free. Missing until SMD-1749's test-upgrade [20] built a
  // schema "without 034" and found the previous section's table standing —
  // the reset had carried it across every boundary since 034 landed.
  "query_log",
  // 069's durable async job registry (SMD-2318): no foreign key either way — a
  // job's record outlives the agent or thoughts it names — so its place is free.
  "jobs",
  // 115's work claims (SMD-3597): no foreign key either way — a claim names a
  // ticket by its key, not a thought — so its place is free. Its CASCADE takes
  // the helpers whose arguments are its row type.
  // 158's stamps of whose move a claim is (SMD-4596): before work_claims, which their foreign key names.
  "work_claim_waits",
  "work_claims",
  // 140's per-holder claim cap (SMD-3606): the operator's cap settings, no
  // foreign key either way; its CASCADE takes its triggers.
  "work_claim_cap_settings",
  // 153's subject-key repository (SMD-3887): the operator's settings, no
  // foreign key either way; its CASCADE takes its triggers.
  "subject_repo_settings",
  // 160's orders that end one caller's listen streams (SMD-4493): the operator's
  // orders, no foreign key either way; its CASCADE takes its triggers.
  "listen_stream_orders",
  // 116's priority assertions (SMD-3663): no foreign key either way — an
  // assertion names its item by a kind and a key, not a reference — so their
  // place is free. The first's CASCADE takes the helpers whose arguments or
  // result are its row type, and its triggers.
  "priority_assertions",
  "priority_current",
  "priority_sources",
  // 174's ticket approvals and deciders (SMD-5000): no foreign key either way —
  // an approval names its ticket by key and its decider by agent id. The
  // first's CASCADE takes the helpers taking its row type, and its triggers.
  "ticket_approvals",
  "approval_deciders",
  // 176's ticket text provenance (SMD-5001): no foreign key either way — a
  // record names its ticket by key and its writer by agent id. Its CASCADE
  // takes the helper taking its row type, and its triggers.
  "ticket_text_provenance",
  // 179's window queue (SMD-2011): no foreign key either way — a thought deleted since is counted gone.
  "ob1_window_queue",
  // 180's coordinator runs (SMD-5500): the inputs reference the runs, and a run
  // its parent, so the inputs first. Their CASCADE takes their triggers; the
  // trigger functions and the retention are in FUNCTIONS.
  "coordinator_run_inputs",
  "coordinator_runs",
  // 132's operator's weights (SMD-4193 PR 2): no foreign key either way; its CASCADE takes its triggers.
  "priority_weight_settings",
  // 142's priority findings (SMD-3671): no foreign key either way — a finding names its statements by id.
  "priority_findings",
  // 117's open items (SMD-3665): no foreign key either way — an event, a
  // projection row and a proposal name their item by id, not a reference —
  // so their place is free. Each CASCADE takes the helpers whose arguments or
  // result are its row type, and its triggers.
  "open_item_events",
  "open_items",
  "open_item_close_proposals",
  // 134's deliverable events (SMD-1715): no foreign key either way — an event
  // names its thought and spec by id, and outlives a deleted thought — so its
  // place is free. Its CASCADE takes the helpers whose arguments or result are
  // its row type, and its triggers.
  "deliverable_events",
  // 139's ledger of forgotten thoughts (SMD-1723): no foreign key either way —
  // it records thoughts that are gone — so its place is free. Its CASCADE takes
  // its triggers.
  "thought_forgotten",
  // 181 (SMD-5472): each forget's window in the audit log.
  "thought_forget_windows",
  // 060's vector snapshot (SMD-2116): keyed by (content_fingerprint,
  // embedding_model), no foreign key either way — a row outlives the
  // thought it came from on purpose — so its place in the order is free.
  "ob1_embedding_snapshot",
  // 061's lineage table (SMD-1731): polymorphic artifact_id, no foreign key
  // either way — two row triggers drop what a deleted thought or proposal
  // keyed — so its place in the order is free.
  "derivations",
  // 068's node_state projection (SMD-2256): no foreign key either way, so its
  // place is free too.
  "ob1_ticket_head",
  "ob1_superseded_by",
  // 071's gate mirror (SMD-2267): no foreign key either way, as 068's.
  "ob1_source_gate",
  // bench-hnsw.ts's kept-corpus marker (SMD-1493): dropped with the schema it
  // vouches for, so a suite run in a kept database cannot leave a marker over
  // rows that are gone.
  BENCH_MARKER,
  // The community schemas' tables (SMD-1796): test-live [18] applies every
  // schemas/*.sql to the migrated brain, and a reset that left them would hand
  // the next run tables whose foreign keys to `thoughts` the CASCADE above cut.
  // Their bigserial sequences go with them; their functions stay (CREATE OR
  // REPLACE re-applies cleanly, and none is a migration's). thought_audit and
  // thought_entities are above already; the view is not a table and goes with
  // `thoughts`. They follow `thoughts` although several reference it: the
  // CASCADE above has already cut those constraints by the time they drop.
  ...grantedTables(["community"]).filter((t) => t !== "thought_audit" && t !== "thought_entities"),
  // The recipe schemas' tables (SMD-1810; the extensions' are their plugins' since SMD-2311): test-live [18] applies
  // CONTRIB_SCHEMA_FILES after the community files, for the same reason and
  // with the same drop. No sequence among them (every id is a uuid or text);
  // their functions stay, as the community schemas' do.
  ...grantedTables(["recipes"]),
];

/**
 * Functions the schema owns, by signature. `CREATE OR REPLACE` masks a stale one
 * most of the time, which is exactly why this list is easy to let rot: db/test-live
 * dropped three overloads of `upsert_thought` and never learned about the 4-argument
 * form migration 007 added, so a "reset" left it behind. Dropping is part of owning
 * the schema, not a special case for one suite.
 *
 * `vector` needs no dimension here — a typmod is not part of the signature Postgres
 * matches on, so one entry covers every width the column has ever been.
 */
const FUNCTIONS = [
  UPDATE_THOUGHT_SIGNATURE,
  // 042 dropped the two-argument form for the three-argument one; both named,
  // so a reset after a partial apply leaves neither behind.
  "delete_thought(uuid, jsonb)",
  "delete_thought(uuid, jsonb, boolean)",
  "thought_audit_refuse_mutation()",
  "thoughts_write_audit()",
  "ob1_current_actor()",
  "resolve_agent(text, text, text)",
  "revoke_agent_key(text, text)",
  "upsert_thought(text, jsonb)",
  "upsert_thought(text, jsonb, vector)",
  "upsert_thought(text, jsonb, vector, jsonb)",
  // The shipped signatures and the ones 020 and 021 dropped: a bench's "before"
  // arm re-creates the old search forms and test-schema [22] re-applies 018, and
  // a reset that left one behind would hand the next section an ambiguous call.
  MATCH_THOUGHTS_SIGNATURE,
  "recency_score(float, timestamptz, float, float)",
  ...SUPERSEDED_SIGNATURES,
  SEARCH_THOUGHTS_KEYWORD_SIGNATURE,
  "update_updated_at()",
  "enqueue_thoughts(text, uuid[])",
  "claim_thoughts(text, text, int, int, int)",
  "release_thought(uuid, text, text, text, text)",
  "release_claims_for_worker(text, text)",
  "renew_claims(text, text, int)",
  "save_extraction_window(uuid, text, text, text, text, int, int, jsonb)",
  "note_extraction_stop(uuid, text, text, text, text, boolean)",
  "note_extraction_cut(uuid, text, text, text, text)",
  "normalize_entity_name(text)",
  "content_fingerprint_of(text)",
  "backfill_content_fingerprints(integer)",
  // 061 dropped the six-argument form for the seven-argument one (p_recipe);
  // both named, since test-schema re-applies 053 and 056 by hand and each
  // re-creates the six-argument form beside it.
  "record_thought_entities(uuid, text, jsonb, jsonb, text, uuid)",
  "record_thought_entities(uuid, text, jsonb, jsonb, text, uuid, jsonb)",
  // 162 (SMD-3339): a caller's mentions, and the event naming them.
  "record_thought_mentions(uuid, text, jsonb, jsonb)",
  "merge_entities(uuid, uuid)",
  "prune_orphan_entities()",
  "requeue_thought_work(text, uuid)",
  "thoughts_enqueue_entity_extraction()",
  SEARCH_THOUGHTS_HYBRID_SIGNATURE,
  "extract_search_needles(text)",
  // 029 (SMD-1294)
  "consolidation_candidates(uuid, int, float)",
  // 079 (SMD-2448): the count of pairs its candidate rule leaves out, and the rule's predicate.
  "consolidation_linked_ticket_pairs_left_out(uuid, float)",
  "consolidation_tickets_linked(jsonb, jsonb)",
  // 061 dropped the ten-argument form for the eleven-argument one (p_recipe);
  // both named, for a re-apply of 029 by hand.
  "record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text)",
  "record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text, jsonb)",
  "review_supersession_proposal(uuid, text, text, text, jsonb, boolean)",
  "list_supersession_proposals(text, int)",
  // 070 (SMD-2313): 029's listing under a third parameter; the two-argument form above stands on a schema stopped before 070.
  "list_supersession_proposals(text, int, boolean)",
  // 109 (SMD-3248): 070's listing under a fourth parameter; the forms above stand on a schema stopped before 109.
  "list_supersession_proposals(text, int, boolean, text)",
  // 110 (SMD-3249): 109's listing under the after-cursor's three parameters; the forms above stand on a schema stopped before 110.
  "list_supersession_proposals(text, int, boolean, text, numeric, timestamptz, uuid)",
  "thought_changes(timestamptz, uuid, text, text, text[], int)",
  // 053 (SMD-1867); its table is listed above, its two indexes drop with thought_facets,
  // and record_thought_entities / thought_facets_validate are 016's and 042's names.
  "record_thought_source(uuid, text, text, text, text, text, boolean)",
  "source_thought(text, text)",
  "record_source_links(uuid, text, jsonb)",
  // 056 (SMD-1935); record_thought_entities is 016's name.
  "entity_type_gate(text, text)",
  "apply_entity_type_gate()",
  // 058 (SMD-2074): string bodies, so no dependency orders their drops.
  "node_state(uuid[])",
  "node_dependencies()",
  "node_lifecycle()",
  "node_settled_types()",
  "node_lifecycle_types()",
  // 059 (SMD-2255)
  SEARCH_THOUGHTS_CURRENT_SIGNATURE,
  // 075 (SMD-1724): the 7-argument forms the servers call, beside the 8.
  SEARCH_THOUGHTS_HYBRID_SIGNATURE_7,
  SEARCH_THOUGHTS_CURRENT_SIGNATURE_7,
  "search_demote_weight()",
  // 077 (SMD-2271): string bodies, so no dependency orders their drops.
  "ticket_references(text, jsonb)",
  "ticket_references_settled(text, jsonb)",
  // 068 (SMD-2256): the triggers go with thoughts; their function is named here.
  "ob1_node_projection_sync()",
  "ob1_node_projection_truncate()",
  "ob1_node_projection_drift()",
  "ob1_rebuild_node_projection()",
  "ob1_node_projection_reconcile(text[], uuid[])",
  "ob1_ticket_heads_of(text[])",
  "ob1_superseders_of(uuid[])",
  // 071 (SMD-2267): the triggers go with thought_sources and thoughts.
  "ob1_node_dependencies_of(uuid[])",
  "ob1_system_gates(text)",
  "ob1_source_gate_lock(uuid[])",
  "ob1_source_gate_sync()",
  "ob1_source_gate_status()",
  "ob1_source_gate_truncate()",
  "ob1_source_gate_reconcile(uuid[])",
  "ob1_rebuild_source_gate()",
  "ob1_rebuild_source_gate_for_types(text[])",
  "ob1_refresh_set_readers()",
  "consolidation_pool(text)",
  "stale_entities(interval, int)",
  // 032 (SMD-1323)
  "validate_derived_from(jsonb)",
  // 034 (SMD-1295); listed with its table, above.
  "prune_query_log(int)",
  // 069 (SMD-2318); listed with its `jobs` table, above.
  "prune_jobs(int)",
  // 024, 025 and 026: the three this list had also missed, found when
  // SMD-1749's second review pass listed what survives a reset on a fully
  // applied brain. test-upgrade [21] asks the catalog the same question after
  // every run, so the next name a migration adds without a line here fails
  // there rather than in the section that happens to need it gone.
  "thought_stats_summary()",
  "find_derivatives(uuid, int)",
  "trace_provenance(uuid, int, int)",
  // 042 (SMD-1712)
  "thought_facets_validate()",
  "thoughts_guard_citation_sources()",
  "thought_facet_active(thought_facets)",
  "record_citation(uuid, uuid, text, text)",
  // 046 (SMD-1730); update_thought's 11-argument form is UPDATE_THOUGHT_SIGNATURE
  // above (061's), and the 10- and 9-argument ones 061 and 046 dropped are in
  // SUPERSEDED_SIGNATURES.
  "set_agent_kind(text, text)",
  "validate_write_event(jsonb)",
  "backfill_thought_audit_events(integer)",
  "ob1_clear_event()",
  "ob1_registry_kind(uuid, text)",
  "ob1_trust_ceiling(text, text)",
  "ob1_door_of(jsonb)",
  // 050 (SMD-1726): the stamp trigger's function and the backfill.
  "ob1_stamp_actor()",
  "backfill_thought_actors(integer)",
  // 055 (SMD-2115): 046's diff rule, its append and 050's two stamp arms as
  // functions, the payload's derivation and its backfill; the partial index
  // drops with the table.
  "ob1_thought_diff(text, text, text, jsonb, jsonb, boolean, boolean, uuid, uuid, jsonb, jsonb, text, text, timestamptz)",
  "ob1_append_thought_event(uuid, text, text, jsonb, jsonb)",
  "ob1_actor_stamp(jsonb)",
  "ob1_actor_stamp_kept(jsonb, jsonb)",
  "ob1_capture_payload(uuid, timestamptz, bigint)",
  "backfill_thought_payloads(integer)",
  // 060 (SMD-2116): the projector, the refresh, the snapshot's feeding
  // trigger function and the log's order; the three write functions and the
  // audit trigger it redefines are named above.
  "ob1_project_thought_event(uuid, vector, text, boolean)",
  "ob1_refresh_thought_vector(uuid, vector, text)",
  "ob1_snapshot_embedding()",
  "ob1_thought_events_in_order(uuid[])",
  // 061 (SMD-1731): the lineage writer, the agent it reads, the vector
  // trigger's function and the two drop triggers' functions; the five bodies
  // it redefines are named above under both signatures where the arity moved.
  "ob1_actor_agent_id()",
  "ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)",
  "ob1_record_vector_lineage()",
  "ob1_drop_thought_derivations()",
  "ob1_drop_proposal_derivation()",
  // 063 (SMD-1732): the forward walk and the rebuild primitive; the three
  // bodies it redefines (the writer, consolidation_candidates,
  // record_supersession_proposal) keep their signatures and are named above.
  "derivation_descendants(uuid, int, int)",
  "rebuild_derived(uuid, text, boolean, text[], boolean, boolean)",
  // 066 (SMD-2292): consolidation_candidates redefined on 063's body — the
  // signature above, no new name.
  // 064 (SMD-1812): the page store's nine functions, its four helpers, the
  // page-thought writer, the revisions' refusal trigger and the section drop
  // trigger; ob1_record_derivation, redefined on 063's body, is named above.
  "upsert_page(text, text, text, jsonb, text, uuid)",
  "write_page_section(uuid, text, text, text, text, jsonb, uuid[], integer, text)",
  "accept_page_section(uuid, text)",
  "release_page_section(uuid, text)",
  "reject_page_section(uuid, text)",
  "lock_page_section(uuid, boolean, text)",
  "delete_page_section(uuid, text)",
  "render_page(uuid, timestamptz)",
  "page_sections_as_of(uuid, timestamptz)",
  "ob1_render_page_thought(uuid, uuid)",
  "ob1_page_actor(text)",
  "ob1_page_lock(uuid, text)",
  "ob1_page_evidence(uuid[], text, uuid)",
  "ob1_page_recipe(jsonb, text)",
  "page_section_revisions_refuse_mutation()",
  "ob1_drop_section_derivations()",
  // 067 (SMD-2297): the pass's settle of a stale proposal; rebuild_derived
  // keeps its signature and is named above.
  "settle_supersession_proposal(uuid, text, jsonb, text, text, text, jsonb, uuid)",
  // 175 (SMD-4446 PR 4): a pending proposal set stale on request, for the next pass to judge its pair again.
  "rejudge_supersession_proposal(uuid)",
  // 073 (SMD-1724): the stamp with the write's declared trust, and the fold
  // of a payload's metadata.trust into the event; the writers, the stamp
  // trigger, the 1-argument stamp and the backfill it redefines are above.
  "ob1_actor_stamp(jsonb, text)",
  "ob1_declared_trust(jsonb, jsonb, jsonb)",
  // 074 (SMD-1724): the ladder as a number and a caller's min_trust against
  // it; match_thoughts and search_thoughts_keyword are named above, their
  // older forms among SUPERSEDED_SIGNATURES; the index drops with thoughts.
  "ob1_trust_rank(text)",
  "ob1_min_trust_rank(text)",
  // 082 (SMD-2638): the taking rule, its two reads, the re-capture note and
  // the two triggers' functions; the triggers go with thought_audit.
  "ob1_takes_thought(jsonb, uuid, uuid)",
  "ob1_capturer_of(uuid)",
  "ob1_thought_taken(uuid)",
  "ob1_note_recapture(uuid, jsonb)",
  "ob1_lapse_capture_pointers()",
  "ob1_check_capture_pointer()",
  // 084 (SMD-1873): the judged relation's write and the two triggers'
  // functions; the triggers go with thoughts and thought_facets, the indexes
  // with thought_facets.
  "record_thought_relation(uuid, uuid, text, numeric, text, uuid, text, text, jsonb)",
  "ob1_close_relations_to_deleted()",
  "ob1_drop_relation_derivation()",
  // 085 (SMD-2664): a re-capture at a higher trust moves the stamp.
  "ob1_restamp_recapture(uuid, text, jsonb, text)",
  // 086 (SMD-2744): the operator resets a settled or moved label.
  "ob1_reset_capture_stamp(uuid, jsonb)",
  // 090 (SMD-2898): the weighing that says what a re-capture did.
  "ob1_weigh_recapture(uuid, text, jsonb, text)",
  // 091 (SMD-2913): the trigger that keeps each settle by the pass.
  "ob1_keep_proposal_settles()",
  // 092 (SMD-2708): 082's log read by name, and the chain.
  "ob1_capture_taken_by_log(uuid)",
  "ob1_chain_reaches_outside(uuid, uuid, uuid, uuid)",
  // 094 (SMD-2707): whether a thought's text is a capture-only key's alone, whether an accept would take it and what it would lapse, and each listed proposal's writers.
  "ob1_capture_only_text(uuid)",
  "ob1_accept_takes(uuid, uuid)",
  "ob1_accept_lapses(uuid, uuid)",
  "list_proposal_writers(uuid[])",
  // 095 (SMD-2540): what the stated-status label reads.
  "ticket_status_inputs(uuid[], text[])",
  // 097 (SMD-3035): the one walk 082's lapse clears and 094's read returns.
  "ob1_lapse_walk(uuid, uuid)",
  // 104 (SMD-3046): the walk with its links, which the lapse locks.
  "ob1_lapse_tree(uuid, uuid)",
  // 107 (SMD-3036): whether a side's walks fit the listing's cap.
  "ob1_listing_walk_fits(uuid, uuid)",
  // 111 (SMD-3306): a thought's own subject — its key's shape, its write and
  // the lineage drop's trigger function; the trigger and the indexes go with
  // thought_facets.
  "subject_key_valid(text)",
  "record_thought_subject(uuid, text, text, text, uuid, text, jsonb)",
  "ob1_drop_subject_derivation()",
  // 112 (SMD-3314): a client_key is set once — the trigger function; the trigger and the index go with thoughts.
  "ob1_client_key_set_once()",
  // 113 (SMD-3306): the subject pool — the trigger function (the trigger goes with thoughts), the safe close, and the
  // ticket a thought is filed under, which the door 113 redefines reads (the door is 111's, above).
  "thoughts_enqueue_subject()",
  "close_thought_subject(uuid, uuid, text)",
  "ob1_filed_ticket(jsonb)",
  "ob1_js_space()",
  // 114 (SMD-2608): the reviewer on a proposal — the trigger function; the trigger, the columns and the CHECKs go with supersession_proposals
  // (and since SMD-4446 a second trigger runs it on settled_parts, which goes before it too).
  "ob1_stamp_proposal_reviewer()",
  // 115 (SMD-3597): work claims — the four calls and their ten helpers (the
  // two taking work_claims' row type go with its CASCADE, and are named anyway).
  "claim_work(text, text, text, integer, text, jsonb)",
  "renew_work_claim(uuid, text, integer, jsonb)",
  "release_work_claim(uuid, text, text, boolean, jsonb)",
  // 143 dropped the four-argument form for the eight-argument one (the keyset cursor); both named, so a reset after a partial apply leaves neither behind.
  "list_work_claims(text[], text, boolean, integer)",
  "list_work_claims(text[], text, boolean, integer, text, text, timestamptz, uuid)",
  "ob1_work_claim_text(text, integer, text)",
  "ob1_work_claim_issue(text)",
  "ob1_work_claim_lease(integer)",
  "ob1_work_claim_token_hash(text)",
  "ob1_work_claim_json(work_claims, timestamp with time zone)",
  "ob1_work_claim_actor(jsonb, text)",
  "ob1_work_claim_isolation(text)",
  "ob1_work_claim_lock(text)",
  "ob1_work_claim_is_holder(work_claims, text, uuid, bytea)",
  "ob1_work_claims_in_the_way(text, text, uuid, timestamp with time zone)",
  // 140 (SMD-3606): the per-holder claim cap — the builtin, the refusal, the
  // setting's guard, the reader, the operator setter, the brain_info getter, and
  // claim_work's per-holder lock and live-claim count (claim_work itself is
  // 115's, redefined, named above).
  "ob1_work_claim_cap_builtin()",
  "ob1_work_claim_cap_refusal(integer)",
  "ob1_work_claim_cap_settings_guard()",
  "ob1_work_claim_cap()",
  "set_work_claim_cap(integer, jsonb)",
  "work_claim_cap_setting()",
  "ob1_work_claim_holder_lock(text, uuid)",
  "ob1_work_claim_holder_live_count(text, uuid, timestamp with time zone)",
  // 145 (SMD-3606): the operator's one-call release of every live claim a holder holds.
  "release_holder_claims(text, text, jsonb)",
  // 158 (SMD-4596): whose move a claim is. The two readers take work_claims' row type and go with its CASCADE; named anyway.
  "ob1_work_claim_waits_guard()",
  "ob1_work_claim_lease_waits(work_claims, timestamp with time zone, timestamp with time zone)",
  "ob1_work_claim_waiting(work_claims, timestamp with time zone)",
  "set_work_claim_waiting(uuid, text, text, text, text, text, jsonb)",
  // 167 (SMD-5193): a claim's place — its validator and the holder's fill.
  "ob1_work_claim_place(jsonb, text)",
  "fill_work_claim_place(uuid, text, jsonb, jsonb)",
  // 159 (SMD-4596): the review list over the claims that wait on the maintainer.
  "review_list(integer, numeric, jsonb, timestamp with time zone)",
  // 153 (SMD-3887): the subject-key repository — the value's refusal, a bare key scoped, the setting's guard, the
  // reader, the operator setter (which maps the standing keys), the brain_info getter, the mapping's cap, the guard's
  // check that the setter writes, and a scoped key's bare form.
  // subject_key_valid is 111's, redefined, named above.
  "ob1_subject_repo_refusal(text)",
  "ob1_subject_scoped_key(text, text)",
  "ob1_subject_repo_settings_guard()",
  "ob1_subject_repo()",
  "set_subject_repo(text, jsonb, boolean)",
  "subject_repo_setting()",
  "ob1_subject_repo_map_max()",
  "ob1_subject_repo_settings_by_setter()",
  "ob1_subject_unscoped_key(text)",
  // 155 (SMD-3887 PR 3b-1): the repository a pull request's GitHub link names.
  "ob1_subject_linked_key(text, text)",
  // 149 (SMD-3887): a thought's state on three axes, read from the records that exist.
  "thought_validity(uuid[])",
  // 116 (SMD-3663): priority assertions — the five calls, the drift check, the
  // rebuild and the helpers (those taking or returning priority_assertions'
  // row type go with its CASCADE, and are named anyway).
  "assert_priority(text, text, integer, timestamp with time zone, timestamp with time zone, text, text, text, boolean, jsonb)",
  "clear_priority(text, text, jsonb)",
  "priority_of(jsonb)",
  "priority_history(text, text)",
  "declare_priority_source(text, boolean)",
  // 174 (SMD-5000): ticket approvals — the four calls, the triggers' function
  // and the helpers (those taking ticket_approvals' row type go with its
  // CASCADE, and are named anyway).
  "approve_ticket(text, text, text, text, text, jsonb)",
  "withdraw_ticket_approval(text, jsonb)",
  "ticket_approvals(text, bigint)",
  "declare_approval_decider(text, boolean)",
  "ob1_approvals_guard()",
  "ob1_approval_actor(jsonb, text)",
  "ob1_approval_not_live(uuid)",
  "ob1_approval_copy(text)",
  "ob1_approval_json(ticket_approvals)",
  "ob1_approval_read(ticket_approvals, text, text)",
  "ob1_approval_begin(text, text)",
  // 176 (SMD-5001): ticket text provenance — the three calls, the triggers'
  // function and the helpers (the one taking ticket_text_provenance's row
  // type goes with its CASCADE, and is named anyway).
  "record_ticket_text(text, jsonb, text, text, text, jsonb)",
  "withdraw_ticket_text(uuid, jsonb)",
  "ticket_text_provenance(text, text, text)",
  "ob1_text_provenance_guard()",
  "ob1_text_sources(jsonb)",
  "ob1_text_source_class(text, text, integer)",
  "ob1_text_class(text, text, text, integer)",
  "ob1_text_record_json(ticket_text_provenance)",
  "ob1_text_pins(text, text, text)",
  "ob1_text_writer_named(jsonb, text)",
  "ob1_text_writer_kind(text, text)",
  // 185 (SMD-5605): the agent decider's rule and its two helpers.
  "ob1_agent_decider_rule(text, text, text, uuid, jsonb)",
  "ob1_agent_decider_own_records(text, text, text, uuid, boolean)",
  "ob1_agent_decider_ticket_passes(text, uuid)",
  // 179 (SMD-2011): the window's queue trigger, its rule and its pass (the audit trigger and the projector are 060's names).
  "thoughts_queue_window()",
  "ob1_window_close_of(uuid)",
  "ob1_close_windows(integer)",
  // 183 (SMD-2011 PR 2a): a thought's window and the thought that closed it, as the reads label it.
  "ob1_windows_of(uuid[])",
  // 187 (SMD-2011 PR 3): where a window closes, given its ends, and a capture's window keys.
  "ob1_window_close(uuid, timestamptz, timestamptz, timestamptz)",
  "ob1_capture_window(jsonb)",
  // 190 (SMD-3895 PR 2): upstream entries — the four calls, the triggers' function and the helpers (the ones taking
  // thought_upstreams' row type go with its CASCADE, and are named anyway).
  "record_thought_upstreams(uuid, jsonb)",
  "withdraw_thought_upstream(uuid, text, jsonb)",
  "thought_upstreams(uuid)",
  "ob1_upstreams_guard()",
  "ob1_upstream_json(thought_upstreams)",
  "ob1_upstream_status(boolean)",
  "ob1_upstream_mine(thought_upstreams, text, uuid)",
  "ob1_upstream_brains(thought_upstreams)",
  "record_import_upstream(uuid)",
  // 191 (SMD-3895 PR 3): the derivation read and its two helpers, each run as its caller.
  "thought_provenance(uuid[])",
  "ob1_thought_acquisition(uuid[])",
  "ob1_upstream_forgotten_ref(text)",
  "ob1_priority_projection_drift()",
  "ob1_rebuild_priority_projection()",
  "ob1_priority_assertions_guard()",
  "ob1_priority_item(text, text)",
  "ob1_priority_item_exists(text, text)",
  "ob1_priority_actor(jsonb, text)",
  "ob1_priority_tier(boolean, boolean, text)",
  "ob1_priority_owns(text, uuid)",
  "ob1_priority_is_maker(priority_assertions, text, uuid)",
  "ob1_priority_json(priority_assertions)",
  "ob1_priority_isolation(text)",
  "ob1_priority_lock(text, text)",
  "ob1_priority_winner(text, text)",
  "ob1_priority_project(text, text)",
  "ob1_priority_pool_items(text, text)",
  "ob1_priority_lock_key(text, text)",
  // 136 (SMD-3711): a deleted item's statements closed.
  "ob1_priority_can_close()",
  "ob1_priority_close_items(text, text[])",
  "ob1_priority_close_deleted()",
  "ob1_close_orphan_priorities()",
  // 138 (SMD-4238): the writers' closed lists.
  "ob1_priority_closed_json(uuid[])",
  // 141 (SMD-4241): the prunes' spare test and a merge's priority step.
  "ob1_entity_has_open_priority(uuid)",
  // 142 (SMD-3671): the priority review's scan, its activity read and the operator's decision.
  "ob1_priority_activity(text, text)",
  "ob1_priority_review(integer, timestamp with time zone)",
  "review_priority_finding(uuid, text, integer, timestamp with time zone, boolean, text, jsonb)",
  // 172 (SMD-5390): the override finding's condition, one finding's write (the scan's and the writers' step's), the step.
  "ob1_priority_override_found(text, text)",
  "ob1_priority_finding_put(text, text, text, uuid[], jsonb, integer, timestamp with time zone, boolean)",
  "ob1_priority_override_step(text, text, timestamp with time zone)",
  "ob1_priority_merge_entity(uuid, uuid)",
  // 117 (SMD-3665): open items — the six calls, the drift check, the rebuild,
  // the triggers' functions and the helpers (those taking or returning a row
  // type of 117's go with its table's CASCADE, and are named anyway).
  "open_item(text, text, text, uuid, text, boolean, jsonb)",
  "update_item(text, jsonb, jsonb)",
  "set_item_status(text, text, text, jsonb)",
  "propose_item_close(text, text, uuid, text, text, jsonb)",
  "decide_item_close(uuid, boolean, text, jsonb)",
  "open_item_history(text)",
  "ob1_item_projection_drift()",
  "ob1_rebuild_item_projection()",
  "ob1_item_events_guard()",
  "ob1_item_proposals_guard()",
  "ob1_item_json(open_items)",
  "ob1_item_event_json(open_item_events)",
  "ob1_item_proposal_json(open_item_close_proposals)",
  "ob1_item_lock(uuid)",
  "ob1_item_owns(uuid, uuid, text)",
  "ob1_item_is_proposer(open_item_close_proposals, text, uuid)",
  "ob1_item_proposal_is_own(open_item_close_proposals, text, uuid)",
  "ob1_actor_maker(jsonb, text)",
  "ob1_envelope_plugin(text)",
  "ob1_item_not_yours(text, text)",
  "ob1_item_due(text)",
  "ob1_item_id(text)",
  "ob1_item_actor(jsonb, text)",
  "ob1_item_refused(text, text)",
  "ob1_item_event(uuid, text, text, text, text, timestamp with time zone, text, uuid, record, timestamp with time zone, uuid, text, text, timestamp with time zone)",
  "ob1_item_project(uuid)",
  "effective_priority(jsonb, jsonb, timestamp with time zone)",
  "ob1_priority_counted(text, text, boolean)",
  "ob1_item_settled(text, text)",
  "ob1_node_settled(text, text)",
  "ob1_item_serves(text, text)",
  "ob1_item_unblocks(text, text, integer, integer)",
  "ob1_ticket_row_of(uuid)",
  "ob1_ticket_rows(text)",
  "ob1_priority_subject(text, text)",
  "ob1_priority_open(text, text)",
  // 125 (SMD-4149): an item's due time, and a thought's open items, for effective_priority's from_items terms.
  "ob1_priority_due(priority_assertions, text, text, boolean)",
  "ob1_thought_items(uuid, boolean)",
  // 128 (SMD-4194): effective_priority's default weights, and the largest effective priority they allow; 131 (SMD-4193) that largest under a read's own weights.
  "ob1_priority_defaults()",
  "ob1_priority_span()",
  "ob1_priority_span(jsonb)",
  // 132 (SMD-4193 PR 2): the built-in weights, their refusal, the setting's guard, its write and its read.
  "ob1_priority_builtin()",
  "ob1_priority_weights_refusal(jsonb)",
  "ob1_priority_weight_settings_guard()",
  "set_priority_weights(jsonb, jsonb)",
  "priority_weight_setting()",
  "ob1_item_moot(uuid, timestamp with time zone, uuid)",
  "ob1_item_gate(uuid, record, text)",
  "ob1_priority_owns_item(text, text, uuid, text)",
  // 118 (SMD-3600): board-sync's release of a closed ticket's claims, and the head it reads.
  "release_closed_ticket_claims(text, boolean, jsonb)",
  "ob1_work_claim_closed_head(text)",
  // 120 (SMD-3306): a work thread's re-link and the trigger function that calls it; the triggers and the indexes go with
  // thought_facets.
  "thread_relink(text, boolean)",
  "ob1_thread_relink_subject()",
  // 123 (SMD-3669): the agenda and the blockers it names.
  "ob1_item_blockers(text, text)",
  // 156 (SMD-4594): what each ticket gates, read by the agenda.
  "ob1_gated_keys(text[], integer, boolean)",
  // 157 (SMD-4594): the open blockers behind a blocked ticket that nothing blocks, and its own that nothing finishes, read by the agenda.
  "ob1_blocked_roots(text[])",
  "agenda(jsonb, jsonb, integer, boolean, boolean, boolean, jsonb, timestamp with time zone)",
  // 124 (SMD-4162): the agenda again, under a ninth argument (123's eight-argument one above, dropped by 124, kept for a
  // schema reset at 123).
  "agenda(jsonb, jsonb, integer, boolean, boolean, boolean, jsonb, timestamp with time zone, boolean)",
  // 129 (SMD-4192): the agenda under a tenth argument, its order (124's nine-argument one above, dropped by 129, kept
  // for a schema reset before 129).
  "agenda(jsonb, jsonb, integer, boolean, boolean, boolean, jsonb, timestamp with time zone, boolean, text)",
  // 130 (SMD-3306): a thought's subjects as a set — the set door, the set close and the threads' locks in key order; the
  // index goes with thought_facets.
  "record_thought_subjects(uuid, text[], text, text, uuid, text, jsonb)",
  "close_thought_subjects(uuid, uuid[], text)",
  "ob1_thread_lock_keys(text[])",
  // 134 (SMD-1715): the deliverables' writers, read, drift check, rebuild and helpers (those taking or returning a
  // deliverable_events row go with its CASCADE); the facet's triggers and index go with thought_facets.
  "ob1_deliverable_events_guard()",
  "ob1_deliverable_transition_ok(text, text)",
  "ob1_deliverable_lock(uuid)",
  "ob1_deliverable_time(timestamp with time zone)",
  "ob1_deliverable_payload(uuid)",
  "ob1_deliverable_event_check()",
  "ob1_deliverable_facet_kept()",
  "ob1_deliverable_id(text, text)",
  "ob1_deliverable_actor(jsonb, text)",
  "ob1_deliverable_refused(text, text)",
  "ob1_deliverable_json(uuid)",
  "ob1_deliverable_project(uuid)",
  "ob1_deliverable_is_author(uuid, text, uuid)",
  "ob1_deliverable_event_projected()",
  "record_deliverable(text, text, text, jsonb)",
  "verify_deliverable(text, text, text, text, jsonb)",
  "deliverable_history(text)",
  "ob1_deliverable_projection_drift()",
  "ob1_rebuild_deliverable_projection()",
  // 139 (SMD-1723): forgetting — the redaction's diff, the forget's setting,
  // the ledger's guard, the refusal on thoughts, the item test, every text's fingerprints and the call.
  "ob1_audit_redacted_diff(jsonb, text)",
  "ob1_forgetting()",
  "ob1_forgotten_guard()",
  "ob1_refuse_forgotten_text()",
  "ob1_forgetting_item(text)",
  "ob1_forget_fingerprints(uuid)",
  "forget_thought(uuid, jsonb, boolean)",
  "ob1_text_forgotten_at(text)",
  "ob1_forget_leftovers()",
  "ob1_forget_thought_body(uuid, jsonb, boolean)",
  // 151 (SMD-4446): settled parts — the pass's write, the reviewer's decision, the guard on a part's judgement and
  // the lineage row's drop.
  "record_settled_part(uuid, uuid, text, text, text, text, text, text, text, text, jsonb, uuid)",
  "review_settled_part(uuid, text, text, jsonb, boolean, text)",
  // 171 (SMD-4446 PR 3b-1): the decision under one more argument, the time of the decision its caller read. The
  // six-argument form stays listed: a database that stopped before 171 still holds it.
  "review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz)",
  // …and the trigger function that clears an accept's record when a part's status leaves accepted (review pass 1).
  "ob1_clear_part_accept_record()",
  "ob1_keep_part_judgement()",
  "ob1_drop_part_derivation()",
  // 154 (SMD-4446): the pass's removal of a part that is no longer a judgement of its texts. (154 also carries 149's
  // thought_validity, named above.)
  "settle_stale_part(uuid, text, text)",
  // 160 (SMD-4493): an operator's order that ends one caller's listen streams.
  "ob1_listen_order_least_seconds()",
  "ob1_listen_stream_orders_guard()",
  "order_listen_streams_end(text, text, jsonb)",
  // 163 (SMD-4446): the settled parts' listing, where a text says a quote as whole words, and where a part's quote
  // stands in its thought's text.
  "list_settled_parts(text, int, text, timestamptz, uuid, int)",
  "ob1_quote_place(text, text)",
  "ob1_part_quote_place(text, text, boolean)",
  // 164 (SMD-4446): the accepted parts that stand on a thought.
  "settled_parts_on(uuid[], int)",
  // 166 (SMD-4742): the migrator's helpers that carry a function's grants across a change of its signature.
  "ob1_capture_function_acl(integer, text, text[])",
  "ob1_replay_function_acl(regprocedure, text)",
  // 173 (SMD-3896): support records — the writer, the standing read and the reverse lookup. Its view,
  // thought_support_entries, goes with the CASCADE of the two tables it reads, as the community schemas' view does.
  "record_support(uuid, jsonb)",
  "support_of(uuid)",
  "support_dependents(uuid, integer)",
  // 177 (SMD-3897): what correcting a thought touches — the walk and its paged report.
  "thought_impact_walk(uuid, text, integer, integer)",
  "thought_impact(uuid, text, integer, integer, text, integer)",
  // 180 (SMD-5500): coordinator runs — the four trigger functions and retention.
  "ob1_coordinator_runs_guard()",
  "ob1_coordinator_run_closed()",
  "ob1_coordinator_run_inputs_guard()",
  "ob1_coordinator_run_fetched()",
  "prune_coordinator_runs(integer)",
  // 181 (SMD-5472): the sources a forget stripped that stand stripped, run as its owner, and one pair's question, run as its caller.
  "ob1_forget_stripped(uuid, uuid)",
  "ob1_forget_pair_stands(uuid, uuid, timestamp with time zone, uuid)",
  // 184 (SMD-1733): the grounding rule validate_write_event asks.
  "ob1_write_event_grounded(jsonb, boolean)",
];

/**
 * The two catalog reads a COMMENT-asserting section makes, as SQL text: both
 * clients take a string with positional parameters (the schema suite brain's
 * `db.query(text, params)`, Bun's `sql.unsafe(text, params)`), so one spelling serves
 * test-schema and test-upgrade without a query callback. `$1` is the table
 * (cast to regclass), `$2` the column; the row's one field is `c`. Dropped
 * columns keep a pg_attribute row under a mangled name and are excluded.
 * (SMD-1749's third review pass; the first had declined a helper because the
 * clients differ — a constant does not care.)
 */
export const COLUMN_COMMENT_SQL = "SELECT col_description(a.attrelid, a.attnum) AS c FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attname = $2 AND NOT a.attisdropped";
export const TABLE_COMMENT_SQL = "SELECT obj_description($1::regclass, 'pg_class') AS c";
/** The function form: `$1` is a signature text (`name(argtypes)`), cast to regprocedure; the row's one field is `c`. */
export const FUNCTION_COMMENT_SQL = "SELECT obj_description($1::regprocedure, 'pg_proc') AS c";

export type SchemaOptions = {
  /** Vector width to substitute for `{{EMBEDDING_DIM}}`. */
  dim: number;
  /** Model name to substitute for `{{EMBEDDING_MODEL}}`. */
  model: string;
  /** Apply only these migrations, by filename prefix. Defaults to all of them. */
  only?: (name: string) => boolean;
  /**
   * Build the trigram index in 011. Defaults to `DEFAULT_TRGM_INDEX`, so most
   * suites exercise the schema a stock deployment gets. Read from config rather
   * than written as a literal here: SMD-944 flipped that default from off to on
   * and a hardcoded copy would have silently kept the old one, which is the
   * defined-twice failure Daemonic Brain keeps removing.
   */
  trgm?: boolean;
  /** Rows migration 023's call writes: NULL (every row) unless a suite asks for a batch. Pinned so the shell's OB1_BACKFILL_LIMIT cannot change what a suite applies. */
  backfillLimit?: number | null;
  /**
   * The heap size, in pages, under which the routing gate (037; its sample
   * drawn by TID range since 038) does not run before the routing count. The
   * shipped floor (ROUTE_ESTIMATE_MIN_PAGES) is 64 MB of heap; a suite that
   * wants the gate on a table of a few thousand rows applies the last definer
   * with 0 and restores the default afterwards.
   */
  routeEstimateMinPages?: number;
};

/**
 * Substitute the template placeholders. Applying a migration raw fails.
 *
 * Delegates to config.mjs rather than doing its own replacements. The version
 * here was two hardcoded `.replace()` calls, which cannot fail on a variable it
 * does not know about — it leaves `{{TRGM_INDEX}}` in the SQL and Postgres
 * reports a syntax error with no hint where it came from. The shared one throws
 * by name.
 */
export function substitute(sql: string, opts: SchemaOptions): string {
  // chunkContext pinned to the default as trgm is: 013 records it into
  // ob1_config, and a fixture applied bare here and through migrate.ts (whose
  // shell migratorEnv strips) must not disagree by which helper applied it.
  return substituteMigration(
    sql,
    migrationValues({ dim: opts.dim, model: opts.model, trgm: opts.trgm ?? DEFAULT_TRGM_INDEX, chunkContext: DEFAULT_CHUNK_CONTEXT, backfillLimit: opts.backfillLimit ?? null, routeEstimateMinPages: opts.routeEstimateMinPages })
  );
}

/** The deliberate override of the loopback rule below (connect.ts names it), for a suite that spawns another checked script and passes it on. */
export { REMOTE_DB_FLAG };

/**
 * Refuse to drop a database that is not obviously a throwaway.
 *
 * Every suite and bench in this repo resets the schema, and two of them then
 * load internal engineering data into what they cleared. Pointed at anything
 * real by a stale `DATABASE_URL` in a shell, one command destroys that database
 * with no prompt. The check lives in `dropSchema` so every caller that goes
 * through it inherits it; the one eval that drops tables on its own calls it
 * directly.
 *
 * "Throwaway" means LOOPBACK. Not "local enough to skip a credential": the
 * fifth review pass suggested sharing
 * preflight's `isLocalHostname`, which accepts RFC1918 addresses, the container
 * aliases and compose service names, and the sixth caught what that widened —
 * a LAN-hosted stack at 192.168.x.x holding a real database is the documented
 * deployment topology, and a stale DATABASE_URL to it would have been dropped
 * without a prompt. The two questions have different answers. An EMPTY host is
 * refused rather than trusted, override or not: `postgres:///db` goes where
 * PGHOST says, and with PGHOST unset Bun connects to localhost over TCP while
 * libpq takes the unix socket, which can be another server (SMD-2317). IPv6
 * loopback is `[::1]` as WHATWG URL reports it. A
 * libpq-style socket URL (`postgres://u@/db?host=/var/run/...`) does not parse
 * and is refused, override or not; the client does not honour that form
 * either.
 *
 * `OB1_ALLOW_REMOTE_DB=1` is the deliberate override, which is a thing you have
 * to mean. `OB1_EVAL_ALLOW_REMOTE_DB`, the name the eval-local copy used, is no
 * longer read (connect.ts says why); a refusal names it when it is set.
 *
 * The rule is connect.ts's resetRefusal, which tier.ts's --refresh asks too
 * (SMD-2302); this is its refusal for a suite. The URL is asked first, before
 * anything connects; then the server is asked where the connection went
 * (connectedResetRefusal), since an exported PGDATABASE beats the URL's
 * database in Bun's client (SMD-2317). Neither that nor a URL that fails to
 * pin one database is lifted by the override.
 *
 * Async: a caller that did not await it would run its drops while the check
 * was still out. test-connect.ts holds every call in db/ and evals/ to an
 * `await`.
 */
export async function assertThrowawayDatabase(url: string): Promise<void> {
  assertThrowawayUrl(url);
  const probe = new SQL({ url, max: 1 });
  try {
    await assertThrowawayConnection(probe, url);
  } finally {
    await probe.close();
  }
}

/** The rule's URL half, asked before anything connects: exit 2 with the refusal. */
function assertThrowawayUrl(url: string): void {
  const fixed = identityRefusal(url);
  if (fixed !== null) refuseDrop(fixed, false);
  const refusal = resetRefusal(url);
  if (refusal !== null) refuseDrop(refusal, true);
}

/** The rule's connected half, asked on `sql`, the connection about to drop: exit 2 with the refusal. */
async function assertThrowawayConnection(sql: SQL, url: string): Promise<void> {
  const reached = await reachedDatabaseRefusal(sql, url);
  if (reached !== null) refuseDrop(reached, false);
  const socket = await socketRefusal(sql);
  if (socket !== null) refuseDrop(socket, true);
}

/** Print why the schema will not be dropped, and exit 2. `overridable` says whether OB1_ALLOW_REMOTE_DB is the way through. */
function refuseDrop(refusal: string, overridable: boolean): never {
  console.error(
    `  Refusing to drop the schema: ${refusal}.\n\n` +
      `  This command DROPS every table the brain owns in that database. That is\n` +
      `  safe against a throwaway container and destructive against anything else.\n` +
      (overridable
        ? `  Run it under db/with-postgres.sh, name a loopback host explicitly, or set\n` +
          `  OB1_ALLOW_REMOTE_DB=1 if you are certain.`
        : `  OB1_ALLOW_REMOTE_DB does not lift this: it says which database is dropped.`) +
      (process.env[RETIRED_REMOTE_DB_FLAG] !== undefined ? `\n  (${RETIRED_REMOTE_DB_FLAG} is set, and is no longer read: the name is ${REMOTE_DB_FLAG}.)` : "")
  );
  process.exit(2);
}

/**
 * Drop every table and function the schema owns.
 *
 * Separate from applying, because one suite legitimately needs to observe the
 * empty state in between: test-preflight asserts that an un-migrated database
 * exits 1 before it migrates. Composing two exported steps beats an option that
 * exists for a single caller.
 */
export async function dropSchema(url: string): Promise<void> {
  assertThrowawayUrl(url);
  const admin = new SQL({ url, max: 1 });
  try {
    // Asked on this connection, the one that drops, not on a probe of its own.
    await assertThrowawayConnection(admin, url);
    // A kept bench corpus (SMD-1493) is thirty minutes of build behind a
    // marker; a suite run under the same OB1_PG_KEEP name would drop it here
    // with no word. The bench itself never reaches this with a marker present
    // (it reuses or refuses first), so a marker here means another caller.
    if ((await hasKeptCorpus(admin)) && process.env.OB1_DROP_KEPT_CORPUS !== "1") {
      throw new Error(`this database holds a kept bench-hnsw corpus (${BENCH_MARKER}); a schema reset would drop it. Run this suite without OB1_PG_KEEP, or set OB1_DROP_KEPT_CORPUS=1 to drop the corpus deliberately.`);
    }
    for (const t of TABLES) await admin.unsafe(`DROP TABLE IF EXISTS ${t} CASCADE`);
    for (const f of FUNCTIONS) await admin.unsafe(`DROP FUNCTION IF EXISTS ${f}`);
    // The plugins' (SMD-2310): each plugin_<name> schema the migrator made,
    // with its tables, and their ledger. Their roles are the cluster's and
    // stay: a later run finds one and makes no second.
    for (const { nspname } of (await admin`SELECT nspname FROM pg_namespace WHERE starts_with(nspname, 'plugin_')`) as { nspname: string }[]) {
      await admin.unsafe(`DROP SCHEMA ${quoteIdent(nspname)} CASCADE`);
    }
    await admin.unsafe("DROP TABLE IF EXISTS public.plugin_migrations");
    // 014 seeds two database-level settings. They are not schema, so a fresh
    // start must clear them too, or every later run inherits whatever the
    // previous one left. Best effort: only the owner may, and a throwaway
    // container's role is. The RESET names hnsw.* settings, which a
    // non-superuser may touch only once pgvector is loaded in the session —
    // dropping the HNSW indexes above loads it incidentally, but not when the
    // tables were already gone — so load it explicitly first.
    try {
      await admin`SELECT '[1]'::vector`;
      const [{ db }] = await admin`SELECT pg_catalog.current_database() AS db`;
      for (const bound of HNSW_BOUNDS) await admin.unsafe(`ALTER DATABASE ${quoteIdent(db)} RESET ${bound}`);
    } catch {
      /* not the owner of the database, or no pgvector to load — left as found */
    }
  } finally {
    await admin.close();
  }
}

/**
 * Apply the migrations, substituting the templates — bare: 021's evidence
 * backfill reads the real claim table here, the operator's acceptances
 * included, where migrate.ts runs it with a view without them (applyShadowed,
 * SMD-1421). A fixture that plants an acceptance before 021 and applies 021
 * through this gets 021's labels as written, not the migrator's; plant after,
 * or run migrate.ts through runScript, as test-upgrade [7] and [11] do.
 */
export async function applyMigrations(url: string, opts: SchemaOptions): Promise<void> {
  const admin = new SQL({ url, max: 1 });
  try {
    // Same self-heal migrate.ts does: if pgvector is off this session's
    // search_path (test-search-path.ts puts it there deliberately), add its
    // schema so 001's bare `vector({{EMBEDDING_DIM}})` resolves. A no-op on the
    // normal container, where pgvector installs into public.
    await alignVectorSearchPath(admin);
    const files = migrationFiles().filter((f) => opts.only?.(f) ?? true);
    for (const f of files) {
      await admin.unsafe(substitute(readFileSync(join(MIGRATIONS, f), "utf8"), opts));
    }
  } finally {
    await admin.close();
  }
}

/**
 * A row from before 003, or loaded around upsert_thought: NULL fingerprint, the
 * vector and created_at given. test-live [6c] and test-upgrade [6] planted it
 * verbatim (fourth review pass of SMD-1042).
 */
export async function plantLegacyRow(sql: SQL, content: string, vector: string, createdAt: string | null): Promise<string> {
  return (await sql`INSERT INTO thoughts (content, content_fingerprint, embedding, created_at) VALUES (${content}, NULL, ${vector}::vector, ${createdAt}::timestamptz) RETURNING id`)[0].id as string;
}

/**
 * 001's updated_at trigger's state from pg_trigger: 'O' is enabled. A backfill
 * that holds the trigger must leave it so, and three sections asked the
 * catalog the same way.
 */
export async function updatedAtTriggerState(sql: SQL): Promise<string> {
  return String((await sql`SELECT tgenabled AS e FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND tgname = 'thoughts_updated_at'`)[0].e);
}

/**
 * Refuse, exit 2, a database at `url` that already holds thoughts unless
 * OB1_FIXTURE_RESET=1 says so: a check that drops the schema must not take a
 * live brain on a published loopback port, which resetSchema's own guard
 * (loopback, or OB1_ALLOW_REMOTE_DB=1) lets through. `command` names the
 * caller in the refusal. evals/eval-projection-replay.ts's --fixture-check and
 * evals/eval-priority.ts's --seeded call it before resetSchema. heldRefusal is
 * the decision alone, for a check with no database.
 */
export function heldRefusal(held: number, flag: string | undefined, command: string): string | null {
  return held > 0 && flag !== "1"
    ? `the database at DATABASE_URL holds ${held} thought(s) and ${command} DROPS the schema. Point it at a throwaway (../db/with-postgres.sh), or set OB1_FIXTURE_RESET=1 if you mean it.`
    : null;
}

export async function refuseHeldDatabase(url: string, command: string): Promise<void> {
  const probe = new SQL({ url, max: 1 });
  let held = 0;
  try {
    // Two statements: a subquery over a table that does not exist fails at parse time, CASE or no CASE.
    const exists = ((await probe`SELECT (to_regclass('thoughts') IS NOT NULL) AS present`)[0] as { present: boolean }).present;
    held = exists ? Number(((await probe`SELECT count(*)::int AS n FROM thoughts`)[0] as { n: number }).n) : 0;
  } finally {
    await probe.end();
  }
  const refusal = heldRefusal(held, process.env.OB1_FIXTURE_RESET, command);
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
}

/** The common case: drop everything, then apply from scratch. */
export async function resetSchema(url: string, opts: SchemaOptions): Promise<void> {
  await dropSchema(url);
  await applyMigrations(url, opts);
}

/**
 * Move pgvector into `schema`, off the database's default search_path, to
 * reproduce how Supabase and several managed providers ship it (SMD-1247). The
 * throwaway container installs it into `public`, on the path; this relocates it
 * so `to_regtype('vector')` returns NULL for a session that does not add the
 * schema. Call after dropSchema, so no table's column depends on the type mid-move.
 *
 * Leaves the database-level search_path untouched (still `"$user", public`), so
 * a fresh connection genuinely cannot resolve `vector` — that is the condition
 * under test. `restoreVectorToPublic` undoes it, which ci-parity.sh needs since
 * one Postgres is shared across suites.
 */
export async function relocateVectorTo(url: string, schema: string): Promise<void> {
  const admin = new SQL({ url, max: 1 });
  try {
    await admin.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`);
    await admin.unsafe(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`);
    await admin.unsafe(`ALTER EXTENSION vector SET SCHEMA ${quoteIdent(schema)}`);
  } finally {
    await admin.close();
  }
}

/** Undo relocateVectorTo: pgvector back in public, any database search_path we set cleared. */
export async function restoreVectorToPublic(url: string): Promise<void> {
  const admin = new SQL({ url, max: 1 });
  try {
    const [{ db }] = await admin`SELECT pg_catalog.current_database() AS db`;
    await admin.unsafe(`ALTER EXTENSION vector SET SCHEMA public`);
    await admin.unsafe(`ALTER DATABASE ${quoteIdent(db)} RESET search_path`);
  } finally {
    await admin.close();
  }
}

/**
 * The one form `store.ts`'s `isoTimestamp` emits for a finite timestamp —
 * `Date.prototype.toISOString`, always three fraction digits and `Z`. Both
 * store suites assert against this, not a hand-copied regex or `endsWith("Z")`,
 * so the two hold the same contract on the shared normalisers' output.
 */
export const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The vendored servers' stack — the packages integrations/package.json installs
 * for them, one list (SMD-1800): integrations/test-auth.ts's pin guard holds
 * that install to exactly these, and server-portable's and mcp-server's to the
 * same versions (the Kubernetes image's, held exactly, retired: SMD-2288). The
 * integrations reach that install from under it, the recipes through the
 * committed recipes/node_modules link (SMD-1991; in integrations/ since
 * SMD-3747). The v1 MCP pair, `@hono/mcp` and `@modelcontextprotocol/sdk`, left
 * it with SMD-3747: no vendored server on this install imports an MCP package
 * (the Vercel recipe's route has its own). A name added here alone reaches
 * every reader.
 */
export const STACK: readonly string[] = ["hono", "zod"];
/** The v1 MCP packages: in none of the installs integrations/test-auth.ts holds since SMD-2278 (server-portable, mcp-server) and SMD-3747 (integrations); the Vercel recipe's route keeps its own. */
export const RETIRED_V1_MCP: readonly string[] = ["@hono/mcp", "@modelcontextprotocol/sdk"];

/**
 * The MCP stack server-portable runs on since SMD-2278 — stage 1 of the SDK v2
 * migration (docs/mcp-sdk-v2-migration.md). The v1 single package
 * `@modelcontextprotocol/sdk` and the third-party `@hono/mcp` gave way to the v2
 * scoped packages `@modelcontextprotocol/core` + `@modelcontextprotocol/server`;
 * `hono` and `zod` are shared with STACK, and integrations/test-auth.ts's pin guard
 * holds them to the versions integrations/package.json pins. The vendored
 * servers import no MCP package since SMD-3747, so integrations/ installs `hono`
 * and `zod` alone.
 */
export const SERVER_STACK: readonly string[] = ["hono", "zod", "@modelcontextprotocol/core", "@modelcontextprotocol/server"];
/**
 * The v2 packages' pinned versions — the independent truth the drift guard holds
 * server-portable and mcp-server to, the two installs that serve MCP.
 */
export const SERVER_V2_PINS: Readonly<Record<string, string>> = {
  "@modelcontextprotocol/core": "2.4.0",
  "@modelcontextprotocol/server": "2.4.0",
};

/** The environment variable naming the file report() appends each run's counts to (recordCount). */
export const TEST_COUNTS_ENV = "OB1_TEST_COUNTS";

/**
 * One run's counts, as report() records them: the suite by its path from the
 * repo root, the variant its caller names, the CI job it ran in.
 */
export type CountLine = { suite: string; variant: string | null; job: string | null; assertions: number; passed: number; failed: number; skipped: number; docFailed: number };

/**
 * Append this run's counts to the file TEST_COUNTS_ENV names, one JSON line,
 * when it is set: each Brain Checks job that runs suites sets it and uploads the
 * file (check-consistency.ts 50 holds that a job running a suite that imports
 * createAssert sets it, and that a job setting it uploads it and is
 * published), and on a push to main the lines are published to the wiki's
 * Test-counts page (SMD-3614, SMD-3709, SMD-3740).
 * Unset, as a run on a laptop leaves it, nothing is written. One
 * appendFileSync of one short line, so legs that run side by side in one job
 * do not interleave. A failed write is said and leaves the exit code alone:
 * the page names a job whose suites did not report.
 */
function recordCount(counts: Omit<CountLine, "suite" | "job">): void {
  const file = process.env[TEST_COUNTS_ENV];
  if (!file) return;
  try {
    const line: CountLine = { suite: relative(join(import.meta.dir, ".."), Bun.main), job: process.env.GITHUB_JOB ?? null, ...counts };
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  } catch (e) {
    console.error(`  could not record this run's counts in ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * createAssert's assert, its condition narrowed to a boolean. A suite that binds
 * `const ok: BooleanAssert = assert` has tsc refuse a promise left unawaited or a
 * function left uncalled, either of which is truthy and would always pass
 * (SMD-4719: the suites that kept counters of their own took a boolean).
 */
export type BooleanAssert = (cond: boolean, label: string, detail?: unknown) => void;

/**
 * A counting assert. Returned as an object rather than module state so two suites
 * in one process cannot pollute each other's tally — and so `report()` owns the
 * exit code, which every suite was also duplicating.
 */
export function createAssert(): {
  /** A failed row prints `detail` after its label, as JSON; a row that holds
   *  prints its label alone, so a large detail costs nothing on a pass. */
  assert: (cond: unknown, label: string, detail?: unknown) => void;
  /**
   * Record a case that could not run. Distinct from a pass on purpose: a suite
   * that silently counts an unrunnable case as green is worse than one that fails,
   * because it reports confidence it does not have. Only the report line shows it.
   */
  skip: (label: string, reason?: string) => void;
  /** The headline count so far (passed + failed) — a suite reads it to verify
   *  that db/README.md states its own total (SMD-1805). */
  total: () => number;
  /** Cases skipped so far — a suite checks a README total only on a full run. */
  skipped: () => number;
  /**
   * A documentation self-check, counted APART from the headline total so it can
   * verify that number without changing it (SMD-1805). A failure still fails the
   * suite (report() exits non-zero), but it is not one of the `N assertions` the
   * README states — otherwise the check would move the target it reads.
   */
  docCheck: (cond: unknown, label: string) => void;
  /** Print the summary line and exit on it. `variant` names this run among a
   *  suite's runs that count apart — a shard, a width — where its count is
   *  published (recordCount, SMD-3614). */
  report: (variant?: string) => never;
  /**
   * End a run cut short (SMD-5490; stopOnCut calls it): the summary line of the rows so far, a line that says the run
   * was cut and by what, FAIL, and exit `code`, never 0 whatever the rows said. Its counts are not recorded
   * (recordCount): they are no whole run's.
   */
  cut: (why: string, code?: number) => never;
} {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let docFailed = 0;
  const summary = () =>
    `${passed + failed} assertions: ${passed} passed, ${failed} failed` +
    (skipped ? `, ${skipped} skipped` : "") +
    (docFailed ? `; ${docFailed} doc check(s) failed` : "");
  return {
    // db/ci-parity.sh's reached() counts a stopped suite's rows by these marks,
    // and leaves out docCheck's by its "(doc) " (SMD-4366): reword them there too.
    assert(cond: unknown, label: string, detail?: unknown): void {
      if (cond) {
        console.log(`  ✓  ${label}`);
        passed++;
      } else {
        console.error(`  ✗  ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
        failed++;
      }
    },
    skip(label: string, reason?: string): void {
      console.log(`  ·  ${label}${reason ? ` (${reason})` : ""}`);
      skipped++;
    },
    total: () => passed + failed,
    skipped: () => skipped,
    docCheck(cond: unknown, label: string): void {
      if (cond) console.log(`  ✓  (doc) ${label}`);
      else {
        console.error(`  ✗  (doc) ${label}`);
        docFailed++;
      }
    },
    report(variant?: string): never {
      // A suite that names no variant is told apart by its flags (eval-write-path.ts --gate).
      recordCount({ variant: variant ?? (process.argv.slice(2).join(" ") || null), assertions: passed + failed, passed, failed, skipped, docFailed });
      console.log(`\n${"─".repeat(52)}`);
      // Brain Checks' background legs read this line: .github/ci/legs.sh's
      // collect greps it from each leg's log for its closing summary
      // (`^[0-9]+ assertions: `, behind a --stamp leg's +<s>s or not;
      // SMD-4722). db/ci-parity.sh greps it for its rows too. Reword it in
      // both places.
      console.log(summary());
      console.log(failed > 0 || docFailed > 0 ? "FAIL\n" : "PASS\n");
      process.exit(failed > 0 || docFailed > 0 ? 1 : 0);
    },
    cut(why: string, code = 1): never {
      console.log(`\n${"─".repeat(52)}`);
      console.log(summary());
      console.log(`CUT SHORT: ${why}; the rows after the last above did not run`);
      console.log("FAIL\n");
      process.exit(code === 0 ? 1 : code);
    },
  };
}

/** A child process as a suite holds it: Bun.spawn's, or anything with a pid, a kill and an exit. */
export type HeldChild = { readonly pid: number; kill(signal?: number | NodeJS.Signals): void; readonly exited: Promise<unknown> };
/** A supervisor as a suite holds it: a stop that signals its children, and a promise that settles once they are gone. */
export type HeldSupervisor = { stop(signal: "SIGTERM"): void; readonly done: Promise<unknown> };

/**
 * What a suite starts that would outlive it, held until the suite ends (SMD-5490). A suite that ends early — a signal
 * (SIGINT, SIGTERM, SIGHUP: a reader's Ctrl-C, a harness's or CI's timeout, a closed terminal) or a throw or rejection
 * nothing caught — runs no `finally` and stops no child of its own, so before this an entry it had started (`bun
 * index.ts`, a REST core) ran on, holding its port and its passes, and a directory of fixtures stayed in the system's
 * temporary directory; one such entry was found running weeks after its suite had gone. Installed, it:
 * - holds each child handed to `child` until it exits, and each directory handed to `dir` until `removeDir`;
 * - on any of those ends, stops each child still held by SIGKILL (no child can refuse it, and the suite is leaving:
 *   there is no stop of its own to wait for), removes each directory still held, and ends the run through `cut` —
 *   createAssert's, so the tally so far is printed with a line that the run was cut — exiting non-zero (128 and the
 *   signal's number for a signal, 1 for a throw);
 * - says what was thrown first, with its stack, as Bun would have.
 * A rejection or throw that another listener of the suite's own is installed for is that listener's: a row that
 * counts its own (test-mcp.ts's pass whose second question throws) is not cut. A server the suite serves in its
 * own process (Bun.serve) needs no holding: it ends with the process. A child of Bun.spawnSync ends before the
 * suite's next line, and a signal's handler runs only then: hand such a run a `timeout`.
 */
export function stopOnCut(cut: (why: string, code?: number) => never): {
  child: <T extends HeldChild>(proc: T) => T;
  /**
   * A supervisor run in the suite's own process that starts children of its own (coordinator.ts's coordinate()):
   * held until its `done` settles, and at a cut sent its own `stop("SIGTERM")`, which signals each of its children
   * before the suite leaves.
   */
  supervisor: <T extends HeldSupervisor>(sup: T) => T;
  dir: (path: string) => string;
  removeDir: (path: string) => void;
} {
  const children = new Set<HeldChild>();
  const supervisors = new Set<HeldSupervisor>();
  const dirs = new Set<string>();
  let ending = false;
  const end = (why: string, code: number): void => {
    // A second signal, or a throw while ending: the first end is already under way.
    if (ending) return;
    ending = true;
    let stopped = 0;
    for (const s of supervisors) {
      try {
        s.stop("SIGTERM");
        stopped++;
      } catch { /* stopped already */ }
    }
    for (const c of children) {
      try {
        c.kill("SIGKILL");
        stopped++;
      } catch { /* gone already */ }
    }
    let removed = 0;
    for (const d of dirs) {
      try {
        rmSync(d, { recursive: true, force: true });
        removed++;
      } catch (e) {
        console.error(`  could not remove ${d}: ${e instanceof Error ? e.message : "a thrown value"}`);
      }
    }
    cut(`${why}; ${stopped} child process(es) or supervisor(s) it had started stopped, ${removed} directory(ies) it had made removed`, code);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => end(`the run was sent ${signal}`, 128 + (osConstants.signals[signal] ?? 0)));
  }
  const thrownOf = (e: unknown): string => {
    try {
      return e instanceof Error ? (e.stack ?? `${e.name}: ${e.message}`) : String(e);
    } catch {
      return `a thrown ${typeof e} that cannot be printed`;
    }
  };
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    const on = (e: unknown): void => {
      if (process.listeners(event).some((l) => (l as unknown) !== on)) return;
      console.error(`\n${event === "uncaughtException" ? "An uncaught throw" : "An unhandled rejection"}: ${thrownOf(e)}`);
      end(`the run ended at ${event === "uncaughtException" ? "a throw nothing caught" : "a rejection nothing handled"}`, 1);
    };
    process.on(event, on);
  }
  return {
    child<T extends HeldChild>(proc: T): T {
      children.add(proc);
      const drop = () => void children.delete(proc);
      void proc.exited.then(drop, drop);
      return proc;
    },
    supervisor<T extends HeldSupervisor>(sup: T): T {
      supervisors.add(sup);
      const drop = () => void supervisors.delete(sup);
      void sup.done.then(drop, drop);
      return sup;
    },
    dir(path: string): string {
      dirs.add(path);
      return path;
    },
    removeDir(path: string): void {
      rmSync(path, { recursive: true, force: true });
      dirs.delete(path);
    },
  };
}

/**
 * What a condition threw, on the failed row's label: one line, at most 300 characters. It cannot throw itself
 * (review pass 6: it read `message` and called String() bare, so a thrown value with no prototype, one whose
 * toString throws, or an Error whose message is no string made the form throw after its catch, with no row and no
 * tally, in both forms). Review pass 7: `message` is read once. It was read twice, for its type and then for its
 * value, so an Error whose message answers a text and then something else (an accessor, a proxy) passed the test
 * and handed the cut below a value that is no text, outside the guard: both forms threw after their catch again.
 * What the cut is given is a text by its type, whatever was thrown.
 */
const threwWords = (label: string, threw: unknown): string => {
  let said: string;
  try {
    const message: unknown = threw instanceof Error ? threw.message : undefined;
    said = typeof message === "string" ? message : String(threw);
  } catch { said = `a thrown ${typeof threw} that cannot be printed`; }
  return `${label} [threw: ${said.replace(/\s+/g, " ").slice(0, 300)}]`;
};
/**
 * A row whose condition reads into a value that may be of another shape: the condition is given as a function, and
 * one that throws while reading fails the row. Written inside assert()'s argument, the same read throws before
 * assert is called, and the suite ends at a TypeError with no tally and no later row (SMD-4446 PR 3a-2, review pass
 * 4: three passes had each mended such reads with an idiom of their own, in one suite at a time).
 * The condition answers a boolean, and only `true` holds: an async condition is refused by the typecheck, and a
 * promise handed over at run time fails the row (review pass 5: `() => unknown` took a promise as held, so a row
 * written to await passed whatever it found, and its rejection went unhandled). What a condition threw is said
 * after the failed row's label, so a value of another shape is told from one that was read and was wrong.
 * What the form does not hold: a label's own reads, which are an argument and so are read before the form runs, and
 * an awaited call between two rows. A throw there still ends the suite (review pass 6; SMD-4827 would contain one
 * at the section).
 */
export const guarded = (assert: (cond: unknown, label: string) => void) => (cond: () => boolean, label: string): void => {
  let held = false;
  let threw: unknown;
  try { held = cond() === true; } catch (e) { threw = e ?? "nothing"; }
  assert(held, threw === undefined ? label : threwWords(label, threw));
};
/** The same for a condition that awaits: a rejection fails the row, and so does anything it resolves to but `true`. */
export const guardedAwaited = (assert: (cond: unknown, label: string) => void) => async (cond: () => Promise<boolean>, label: string): Promise<void> => {
  let held = false;
  let threw: unknown;
  try { held = (await cond()) === true; } catch (e) { threw = e ?? "nothing"; }
  assert(held, threw === undefined ? label : threwWords(label, threw));
};

/**
 * Where a sharded suite's assertions were made (SMD-3614). test-live and
 * test-preflight run their sections by shard, each section's header asking
 * want(), so an assertion made outside every section runs in every shard and
 * is counted once a shard where a full run counts it once. The README's
 * per-shard counts used to show it, adding up to more than the full run's;
 * with the counts on the wiki, the run sees it itself: want() tells `at()`
 * which header ran last and whether its section runs here, and an assertion
 * made while it does not — after a section another shard runs, or before the
 * first header — is noted, for the suite's [doc] check to fail on. A part
 * every shard runs on purpose ([end]) marks itself with `at(id, true)`. A
 * full run runs every section, so it notes only an assertion before the first
 * header; the shards, which CI runs, see the rest.
 */
export function trackSections(assert: (cond: unknown, label: string) => void): {
  at: (id: string, runs: boolean) => void;
  assert: (cond: unknown, label: string) => void;
  outside: () => readonly string[];
} {
  let last: { id: string; runs: boolean } | undefined;
  const outside: string[] = [];
  return {
    at(id, runs) { last = { id, runs }; },
    assert(cond, label) {
      if (!last?.runs) outside.push(`${last ? `after [${last.id}], which this run skips` : "before the first header"}: ${label.slice(0, 100)}`);
      assert(cond, label);
    },
    outside: () => outside,
  };
}

/**
 * A Request whose `url` is the string given, as Bun hands a handler one built
 * from a `Host` it never checked (`http://x:99999/mcp`, or the bare `/mcp`).
 * Request's own constructor refuses such a URL, so it is stood in for
 * (SMD-2535).
 */
export class RuntimeUrl extends Request {
  constructor(private readonly given: string, init?: RequestInit) { super("http://stand-in.test/", init); }
  override get url() { return this.given; }
}

// Raw HTTP over a socket, for the rows about the Host Bun builds `req.url`
// from: fetch sends a Host of its own (SMD-2535, SMD-2595).

/** What a server sends back to `text` before it closes, or within 3 s; on a socket error, what came so far. */
export function rawExchange(port: number, text: string): Promise<string> {
  return new Promise<string>((resolve) => {
    const sock = connect(port, "127.0.0.1", () => sock.write(text));
    let got = "";
    sock.on("data", (d) => (got += d));
    sock.on("close", () => resolve(got));
    sock.on("error", () => resolve(got));
    setTimeout(() => sock.destroy(), 3_000);
  });
}

/** The request line and Host: HTTP/1.0 with none for `null`, which HTTP/1.1 would make Bun's own 400. */
export function requestHead(method: string, target: string, host: string | null): string[] {
  return [`${method} ${target} HTTP/${host === null ? "1.0" : "1.1"}`, ...(host === null ? [] : [`host: ${host}`])];
}

/**
 * A child's output stream (serveChild's stdout and stderr), drained as it arrives — so
 * a child that writes a lot there is never blocked on a full pipe (review
 * pass 4) — with `until`, which
 * waits for a pattern (or `ms`, or the stream's end) and says whether it came,
 * and `rest`, all of it once the stream ends (SMD-1849 PR 2b: a child's suite
 * waits for the SDK's line, "… go to <origin> over OTLP/HTTP", not a fixed sleep),
 * and `sofar`, what has come yet.
 */
export function watchStream(stream: ReadableStream<Uint8Array>): { until: (pattern: RegExp, ms: number) => Promise<boolean>; rest: () => Promise<string>; sofar: () => string } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let got = "";
  const ended = (async () => {
    for (;;) {
      const read = await reader.read();
      if (read.done) {
        got += decoder.decode();
        return;
      }
      got += decoder.decode(read.value, { stream: true });
    }
  })().catch(() => {});
  return {
    until: async (pattern, ms) => {
      const deadline = Date.now() + ms;
      while (!pattern.test(got) && Date.now() < deadline) {
        if (await Promise.race([ended.then(() => true), Bun.sleep(50).then(() => false)])) break;
      }
      return pattern.test(got);
    },
    rest: async () => {
      await ended;
      return got;
    },
    sofar: () => got,
  };
}

/**
 * Bun's start line for a file's default export, on stdout: `Started development server: http://localhost:<port>`
 * (`Started server:` in production), its newline asked for, so a line read in two pieces is never half a port. It is
 * Bun's own debug line, not an API: a Bun that changes or drops it leaves every child not up, which every row says.
 */
const BUN_START_LINE = /^Started (?:development )?server: \S+:(\d+)\/?\r?\n/m;

/**
 * A child started at PORT 0: its stdout, drained and watched, and the port it bound, as Bun's start line there says,
 * waited for at most `ms`; 0 if the line never comes or the stream ends first. A port picked by binding 0 and freeing
 * it for the child can be taken by another server in between, whose answers then read as the child's (SMD-3263,
 * SMD-3296): a child given PORT 0 binds a port no one else holds.
 */
export async function childPort(proc: { stdout: unknown }, ms: number): Promise<{ port: number; stdout: ReturnType<typeof watchStream> }> {
  const stdout = watchStream(proc.stdout as ReadableStream<Uint8Array>);
  const port = (await stdout.until(BUN_START_LINE, ms)) ? Number(BUN_START_LINE.exec(stdout.sofar())![1]) : 0;
  return { port, stdout };
}

/** The REST core's keyless /health body, and the MCP server's entry's. */
export const REST_HEALTH_BODY = JSON.stringify({ status: "ok" });
export const MCP_HEALTH_BODY = "ok";

/**
 * Whether a server at 127.0.0.1:`port` answers its keyless /health 200 with `body`: its own body, not any 200, which
 * on macOS another process's 127.0.0.1 listener beside the child's dual-stack port could give. A read cut short is a
 * no, never a throw. `fetcher` for a suite that stubs the global fetch (SMD-3296).
 */
export function answersHealth(port: number, body: string, init: RequestInit = {}, fetcher: typeof fetch = fetch): Promise<boolean> {
  return fetcher(`http://127.0.0.1:${port}/health`, init).then((r) => r.text().then((t) => r.ok && t === body)).catch(() => false);
}

/**
 * A loopback address other than 127.0.0.1 that reaches a server listening on
 * every address, as a URL's host (`[::1]`, else `127.0.0.2`), or null where
 * neither does: a row holding that a server listens on 127.0.0.1 alone asks it
 * there, and is refused (SMD-3323). Probed, not assumed: a host without IPv6
 * loopback refuses [::1] whatever the server listens on, so the row would hold
 * nothing; Linux answers 127.0.0.2 on its loopback, macOS answers neither
 * without IPv6 — 127.0.0.2 times out there, a second's wait. The probe's
 * answer is its own token, so another app holding the probe's port on that
 * address does not read as it; and at [::1] neither that app's answer nor a
 * connection it accepts and holds silent or resets reads as no listener: each
 * tries 127.0.0.2, then a fresh port, three probes at most.
 */
export async function secondLoopback(): Promise<string | null> {
  const token = crypto.randomUUID();
  // Up to three probes, each on a port of its own, the next only after another listener answered in the probe's place:
  // a port picked for every address can sit beside another process's listener on [::1] alone (PR 2a review passes 2–3).
  // At [::1] one that accepts and never answers, or resets, is another listener too: a port no one holds there refuses
  // at once, where macOS's 127.0.0.2 times out for no listener at all (PR 2b review passes 2–3).
  for (let attempt = 0; attempt < 3; attempt++) {
    const probe = Bun.serve({ port: 0, fetch: () => new Response(token) });
    let foreign = false;
    try {
      // IPv6 loopback as connect.ts spells a URL's host: its LOOPBACK_HOSTS is the one spelling of the loopback names.
      for (const host of [[...LOOPBACK_HOSTS].find((h) => h.startsWith("[")), "127.0.0.2"]) {
        if (host === undefined) continue;
        const got = await fetch(`http://${host}:${probe.port}/`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.text()).catch((e: Error & { code?: string }) => (host.startsWith("[") && (e.name === "TimeoutError" || e.code === "ECONNRESET") ? "" : null));
        if (got === token) return host;
        if (got !== null) foreign = true;
      }
    } finally {
      probe.stop(true);
    }
    if (!foreign) return null;
  }
  return null;
}

/**
 * What a child at `host` (a URL's host; null where there is none) answers on
 * /health, as a listen row reads it: "the child" for its own `body`, "<status>,
 * another" for any other answer (another app's listener at its port), "timed
 * out" past 2 s, "refused (…)" where nothing listens (SMD-3323).
 */
export function healthAt(host: string | null, port: number, body: string): Promise<string> {
  if (host === null) return Promise.resolve("no address");
  return fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(2_000) })
    .then(async (r) => (r.ok && (await r.text()) === body ? "the child" : `${r.status}, another`), (e: Error) => (e.name === "TimeoutError" ? "timed out" : `refused (${e.name})`));
}

/** A spawned child's exit code and all it said, waited on for at most `ms`; one still running then is killed and reads "still running". */
export async function exitAndOutput(child: { exited: Promise<number>; kill(signal?: number | NodeJS.Signals): void; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array> }, ms = 20_000): Promise<{ code: number | "still running"; said: string }> {
  const code = await Promise.race([child.exited, Bun.sleep(ms).then(() => "still running" as const)]);
  if (code === "still running") child.kill("SIGKILL");
  return { code, said: ((await new Response(child.stdout).text()) + (await new Response(child.stderr).text())).trim() };
}

/**
 * A server entry run as the image runs it (`bun --no-env-file <entry>`), on a
 * port of its own, with `env` beside PATH, HOME, PORT and OB1_LISTEN_HOST and
 * no other: `up` once its /health answers (30 s at most, each poll 1 s, none
 * once it has exited or a signal killed it), `sdk` once it says where its
 * spans go (with `waitForSdk`, 20 s at most — its SDK loaded, not a fixed
 * wait), `stop` its SIGTERM (SIGKILL past 8 s) and then
 * its stdout and stderr together, `kill` for a `finally`. Its port is the one
 * it bound, at PORT 0, as Bun's start line says: a port picked here and freed
 * for it could be taken by another server in between, and a /health answered
 * by that server would read as this child's (SMD-3263, test-rest [12] starts
 * nine at once). The waits are deadlines, not sleeps: nine starts at once on a
 * busy runner are slower than one, and a deadline costs a quick child nothing.
 * The entry must be served by its `export default` and read PORT, as api.ts and
 * mcp-server/index.ts are: one that calls Bun.serve itself prints no start line,
 * and is never up. An entry that reads OB1_LISTEN_HOST, as those two do,
 * listens on 127.0.0.1 alone, not every address: on macOS a port picked for
 * every address can be one another app holds on 127.0.0.1, which then answers
 * the child's /health and requests (SMD-3323); `env` can say otherwise.
 */
export async function serveChild(cwd: string, entry: string, env: Record<string, string>, { waitForSdk = false } = {}): Promise<{ port: number; up: boolean; sdk: boolean; until: (pattern: RegExp, ms: number) => Promise<boolean>; stop: () => Promise<string>; kill: () => void }> {
  const child = Bun.spawn([process.execPath, "--no-env-file", entry], {
    cwd,
    env: withSuiteSlots({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PORT: "0", OB1_LISTEN_HOST: "127.0.0.1", ...env }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const err = watchStream(child.stderr);
  const deadline = Date.now() + 30_000;
  // 0 until the start line comes; never, for a child that exits first.
  const { port, stdout: out } = await childPort(child, deadline - Date.now());
  let up = false;
  while (port > 0 && Date.now() < deadline && child.exitCode === null && child.signalCode === null && !(up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.ok, () => false))) await Bun.sleep(100);
  const sdk = waitForSdk ? await err.until(/ go to \S+ over OTLP\/HTTP/, 20_000) : false;
  let stopped: Promise<string> | undefined;
  return {
    port,
    up,
    sdk,
    // Waits until the child's stderr has said `pattern`, at most `ms`: true once it has (SMD-2902 PR 2).
    until: (pattern, ms) => err.until(pattern, ms),
    stop: () => (stopped ??= (async () => {
      child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), 8_000);
      await child.exited;
      clearTimeout(killer);
      return await out.rest() + await err.rest();
    })()),
    kill: () => child.kill("SIGKILL"),
  };
}

/** One request over a raw socket at `host`, and the status and body it got. */
export async function askRaw(port: number, method: string, target: string, host: string | null, headers: string[] = [], body = ""): Promise<{ status: number; body: string }> {
  const head = [...requestHead(method, target, host), ...headers, "connection: close", `content-length: ${Buffer.byteLength(body)}`];
  const got = await rawExchange(port, `${head.join("\r\n")}\r\n\r\n${body}`);
  return { status: Number(got.split(" ")[1]), body: got.slice(got.indexOf("\r\n\r\n") + 4) };
}

/**
 * A JSON POST whose client leaves mid-upload: the head and `partial` of a
 * 1000-byte body, then the socket dropped after 150 ms. Returns how many
 * requests the server had pending as the client left — one, or a row that
 * reads pendingSettled afterwards holds nothing — or -1 on a socket error.
 */
export function leaveMidUpload(server: { port?: number; pendingRequests: number }, target: string, host: string | null, headers: string[], partial: string): Promise<number> {
  return new Promise<number>((resolve) => {
    const head = [...requestHead("POST", target, host), "content-type: application/json", ...headers, "content-length: 1000"];
    const sock = connect(server.port!, "127.0.0.1", () => { sock.write(`${head.join("\r\n")}\r\n\r\n${partial}`); setTimeout(() => { const pending = server.pendingRequests; sock.destroy(); resolve(pending); }, 150); });
    sock.on("error", () => resolve(-1));
  });
}

/** The server's pending requests once they settle, or after 2 s. */
export async function pendingSettled(server: { pendingRequests: number }): Promise<number> {
  for (let i = 0; i < 40 && server.pendingRequests > 0; i++) await Bun.sleep(50);
  return server.pendingRequests;
}

/**
 * A stub provider's answer that never comes: the request stays open until the
 * client's own deadline (OB1_LLM_TIMEOUT) abandons it. Two things follow for
 * the test: the stub decides WHICH request hangs from its body, since a
 * hanging window would fail a long capture where a hanging whole-content call
 * only degrades it; and the stub is stopped with `stop(true)`, because the
 * handler is still pending when the test ends.
 */
export function neverAnswers(): Promise<never> {
  return new Promise<never>(() => {});
}

/**
 * A stub provider's outage paced by probes, not the clock (SMD-3048): armed
 * with `n`, every request is down and each probe counts one off, and the
 * probe after the last is answered, which ends it. However slow the runner,
 * the outage is probed `n` times while down, and calls stay down until a
 * probe answers. The stub asks `down(isProbe)` of each request; `refused`
 * counts the probes it turned away, for a case's message.
 */
export function probePacedOutage(): { arm(n: number): void; clear(): void; down(isProbe: boolean): boolean; readonly refused: number } {
  let left: number | null = null;
  let refused = 0;
  return {
    arm(n) { left = n; },
    clear() { left = null; },
    down(isProbe) {
      if (left === null) return false;
      if (isProbe && left === 0) {
        left = null;
        return false;
      }
      if (isProbe) {
        left--;
        refused++;
      }
      return true;
    },
    get refused() { return refused; },
  };
}

/**
 * An engine's admit gate the suite holds (db/lease.ts's Admit, SMD-3379 PR
 * 1b): open for its first `openFor` asks, then closed until open() — a closed
 * ask waits, and is rejected when its signal aborts; close() closes it from
 * the next ask. `asked` counts the asks and `waiting` those waiting now.
 */
export function heldGate(openFor: number): { admit: (signal: AbortSignal) => Promise<void>; open(): void; close(): void; readonly asked: number; readonly waiting: number } {
  let asked = 0;
  let isOpen = false;
  const waiting = new Set<() => void>();
  return {
    admit(signal) {
      asked++;
      if (isOpen || asked <= openFor) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const stop = () => { waiting.delete(go); reject(new Error("stopped at the gate")); };
        const go = () => { signal.removeEventListener("abort", stop); waiting.delete(go); resolve(); };
        if (signal.aborted) return stop();
        waiting.add(go);
        signal.addEventListener("abort", stop, { once: true });
      });
    },
    open() {
      isOpen = true;
      for (const go of [...waiting]) go();
    },
    close() {
      isOpen = false;
      openFor = asked;
    },
    get asked() { return asked; },
    get waiting() { return waiting.size; },
  };
}

/** Poll `cond` every 250 ms for up to `ms`: true as soon as it holds, else its last answer. */
export async function pollUntil(cond: () => Promise<boolean>, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; Date.now() < until;) {
    if (await cond()) return true;
    await Bun.sleep(250);
  }
  return cond();
}

/**
 * A TCP relay on the loopback in front of a database URL's server, which a suite cuts and
 * restores to take a server away from one client while the suite's own
 * connection stays up (SMD-2599: a --follow worker outlasting its database).
 * `cut()` destroys every relayed connection and stops listening, so the
 * client's next connect is refused, as a stopped Postgres refuses it;
 * `restore()` listens again on the same port. Works where the suite cannot
 * stop the server itself — CI's service container. `url` is the given
 * database URL with its host and port the relay's.
 */
export async function cuttableRelay(databaseUrl: string): Promise<{ url: string; cut(): Promise<void>; restore(): Promise<void>; close(): Promise<void> }> {
  const target = new URL(databaseUrl);
  const host = target.hostname;
  const port = Number(target.port || 5432);
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connect(port, host);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
      s.on("error", () => { client.destroy(); upstream.destroy(); });
    }
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  const listen = (at: number) => new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(at, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  await listen(0);
  const bound = (server.address() as AddressInfo).port;
  const cut = async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const s of sockets) s.destroy();
    await closed;
  };
  const relayed = new URL(databaseUrl);
  relayed.hostname = "127.0.0.1";
  relayed.port = String(bound);
  return {
    url: relayed.href,
    cut,
    restore: () => listen(bound),
    close: async () => { if (server.listening) await cut(); },
  };
}

/**
 * A child's own environment with the suite's background slots carried in, where it does not name them (SMD-3379
 * PR 2b-2b): the suites run with them off (CI's env, ci-parity.sh's export), and a child given an environment of its
 * own would otherwise run the defaults, holding every local stub's background calls. One that names them keeps its own.
 */
export function withSuiteSlots(env: Record<string, string>): Record<string, string> {
  const suite = process.env.OB1_BACKGROUND_SLOTS;
  return "OB1_BACKGROUND_SLOTS" in env || suite === undefined ? env : { ...env, OB1_BACKGROUND_SLOTS: suite };
}

/**
 * Run a script as a subprocess and collect its exit code with everything it
 * printed, stdout then stderr — so a suite observes the real exit code, and an
 * assertion can read a message whichever stream it went to — and each stream
 * apart, for a check of which one a line went to (SMD-2304). Five suites had
 * written this body (SMD-1024's second review pass counted). `env` replaces
 * the inherited environment when given — but for the suite's background
 * slots, carried in where it does not name them (withSuiteSlots); a caller
 * that wants the parent's plus a few builds that object itself.
 */
export async function runScript(cmd: string[], opts: { cwd: string; env?: Record<string, string> }): Promise<{ code: number; out: string; stdout: string; stderr: string }> {
  // A child given its own environment gets exactly that: Bun loads the cwd's
  // .env into a child for every variable the passed environment lacks — which
  // after a fixture's strip is every OB1_* name, and db/.env is where a
  // migrator-only flag is documented to live — so `--no-env-file` rides on
  // every `bun` spawn that passes an env (review passes, reproduced) — a
  // spawn whose command IS bun, by basename, so a binary spelled by path
  // gets the flag too; a spawn fronted by another program spells it itself.
  const argv = opts.env && basename(cmd[0]) === "bun" ? [cmd[0], "--no-env-file", ...cmd.slice(1)] : cmd;
  const p = Bun.spawn(argv, { ...(opts.env ? { env: withSuiteSlots(opts.env) } : {}), stdout: "pipe", stderr: "pipe", cwd: opts.cwd });
  const stdout = await new Response(p.stdout).text();
  const stderr = await new Response(p.stderr).text();
  // A package the importing file's directory has not installed fails the import where auto-install is off
  // (SMD-2978); the suite's assertions see only the exit code and what is missing from the output, so name it here,
  // once. A bare name only: Bun says "Cannot find module" of a missing relative file too. Colour codes dropped first.
  const m = /^error: Cannot find (?:package|module) '([^']+)' from '([^']+)'/m.exec(stderr.replaceAll(ANSI_SGR, ""));
  if (m && !/^[./]/.test(m[1]) && !missingReported.has(m[0])) {
    missingReported.add(m[0]);
    console.error(`  !! ${basename(cmd.find((a) => /\.[mc]?[jt]s$/.test(a)) ?? cmd[0])}, run from ${opts.cwd}: ${m[0]} — run \`bun install\` in the nearest directory above that file with a package.json`);
  }
  return { code: await p.exited, out: stdout + stderr, stdout, stderr };
}
/** The missing-package lines runScript has printed, so each is printed once a run. */
const missingReported = new Set<string>();
/** A terminal colour sequence, as Bun wraps `error` in under FORCE_COLOR. */
const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * This process's environment with every `OB1_*` variable removed — the allowlist `migratorEnv` and test-bench-reuse.ts
 * build their spawns' shells on — but the suite's background slots, which a suite runs with as it does its PATH
 * (SMD-3379 PR 2b-2b: off in CI and ci-parity.sh).
 */
export function shellWithoutOb1(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("OB1_")) env[k] = v;
  return withSuiteSlots(env);
}

/**
 * The migrator's shell for a fixture: this process's environment with every
 * `OB1_*` variable REMOVED — an allowlist, so a flag the shell happens to
 * carry (a truncation request, a backfill batch, a chunk-context choice 013
 * records into ob1_config) cannot reach the spawned migrator, today's flag or
 * a future one — then the fixture's width, model and trigram choice; the bare
 * apply (`substitute`) pins the same values from the fixture. For running
 * `migrate.ts` through `runMigrator` where a suite or bench wants the ledger
 * the runner keeps — test-upgrade's incremental cases, bench-hnsw.ts's kept
 * corpus — rather than `applyMigrations`' bare apply. (The first draft was a
 * denylist of three names, one of them read by nothing; review pass.)
 */
export function migratorEnv(url: string, opts: Pick<SchemaOptions, "dim" | "model" | "trgm">): Record<string, string> {
  const env = shellWithoutOb1();
  env.DATABASE_URL = url;
  env.OB1_EMBEDDING_DIM = String(opts.dim);
  env.OB1_EMBEDDING_MODEL = opts.model;
  env.OB1_TRGM_INDEX = (opts.trgm ?? DEFAULT_TRGM_INDEX) ? "on" : "off";
  return env;
}

/**
 * `migrate.ts` against a URL, from a shell `migratorEnv` built, with any of its
 * flags — for bench-hnsw's kept corpus and test-upgrade's plain runs; the other
 * suites still spell the spawn for themselves. Exit code and combined output,
 * as runScript gives them.
 */
export function runMigrator(url: string, env: Record<string, string> | undefined, ...flags: string[]): Promise<{ code: number; out: string; stdout: string; stderr: string }> {
  return runScript(["bun", join(HERE, "migrate.ts"), "--url", url, ...flags], { ...(env ? { env } : {}), cwd: HERE });
}

/** The migration files, sorted — the one listing for the bare apply, the ledger comparison and the suites that count them. */
/** The community schemas' directory, `schemas/` beside `db/`. */
export const SCHEMAS_DIR = join(HERE, "..", "schemas");
/**
 * The community SQL files with a prerequisite, in the order it requires:
 * enhanced-thoughts before readwise-books (whose function filters on its
 * source_type column); entity-extraction before typed-reasoning-edges (which
 * alters its edges table). The rest of the files follow alphabetically.
 */
export const SCHEMA_FILES_FIRST: readonly string[] = ["enhanced-thoughts/schema.sql", "readwise-books/schema.sql", "entity-extraction/schema.sql", "typed-reasoning-edges/schema.sql"];
/**
 * Every SQL file under schemas/, as `<dir>/<file>`, SCHEMA_FILES_FIRST first
 * and the rest alphabetical — the order test-schema [40] and test-live [18]
 * apply them in (SMD-1796). Read from the tree, never listed, so a new
 * community schema is applied by both suites the day it lands.
 */
export function communitySchemaFiles(): string[] {
  const rank = (f: string) => (SCHEMA_FILES_FIRST.indexOf(f) === -1 ? SCHEMA_FILES_FIRST.length : SCHEMA_FILES_FIRST.indexOf(f));
  const files: string[] = [];
  for (const d of readdirSync(SCHEMAS_DIR, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const f of readdirSync(join(SCHEMAS_DIR, d.name))) if (f.endsWith(".sql")) files.push(`${d.name}/${f}`);
  }
  return files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/** The repository root, which CONTRIB_SCHEMA_FILES are relative to. */
export const CONTRIB_DIR = join(HERE, "..");
/**
 * The recipe SQL files that create tables or views — the ones `--grant`'s
 * `recipes` group covers (the extensions' went with SMD-2311) — in the order test-schema
 * [50] and test-live [18] apply them, after the community files (SMD-1810).
 * Listed, not walked: recipes/ also holds a psql query layer (`\set`
 * variables), a pg_cron line, two helper functions, a column added to
 * entity-extraction's table and a Neon build of `thoughts` itself, none of
 * which a brain applies as a schema over the migrations; lint-sweep's
 * `views.sql` is one, so it is here. Every `extensions/<name>/schema.sql` would be here ([50]
 * checks; none is left since SMD-2311 made the six plugins), and the order among them is free — no file references another's
 * table — but ops-views.sql reads columns enhanced-thoughts adds to `thoughts`,
 * and its two guarded views exist only over entity-extraction's tables, so
 * the community files must come first.
 */
export const CONTRIB_SCHEMA_FILES: readonly string[] = [
  "recipes/brain-health-monitoring/ops-views.sql",
  "recipes/chatgpt-conversation-import/schema.sql",
  "recipes/life-engine/schema.sql",
  "recipes/lint-sweep/views.sql",
  "recipes/world-model-diagnostic-activation/schema-v2-draft.sql",
];

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/**
 * The migrator's ledger against the tree: `null` where the database has no
 * ledger (its schema was applied bare, or is not this schema), else the names
 * recorded as applied that no file under db/migrations carries. migrate.ts
 * applies what is pending and refuses a file edited since it was recorded, but
 * it never looks for a recorded name it has no file for — a database migrated
 * from another branch's tree looks fully applied to it. A bench reusing a kept
 * corpus asks this first (SMD-1493). A stand-in: SMD-1504 moves the check into
 * migrate.ts, after which this goes.
 */
export async function ledgerStrangers(sql: SQL): Promise<string[] | null> {
  const names = await ledgerNames(sql);
  if (names === null) return null;
  const files = new Set(migrationFiles());
  return names.filter((name) => !files.has(name));
}

/** The names the migrator's ledger records, or `null` where there is no ledger. */
export async function ledgerNames(sql: SQL): Promise<string[] | null> {
  const [{ has }] = await sql`SELECT to_regclass('schema_migrations') IS NOT NULL AS has`;
  if (!has) return null;
  return (await sql`SELECT name FROM schema_migrations ORDER BY name`).map((r: { name: string }) => r.name);
}

/**
 * A ledger recording every migration file as applied, whether it ran or not:
 * the rows `migrate.ts --baseline` wrote, planted directly, for the sections
 * that need a schema older than its ledger, a brain damaged from outside,
 * which the migrations' guards and `--reapply` answer (SMD-3325). The table is
 * the migrator's, in public, where the migrator puts it whatever the path puts
 * first, and each sha its own (migrationSha over the template, read per call),
 * so a plain run reads every file as applied and unchanged; a name already
 * recorded keeps its row. One INSERT for every file. Returns how many rows it
 * added.
 */
export async function plantLedger(url: string): Promise<number> {
  const sql = new SQL({ url, max: 1 });
  try {
    await sql`CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`;
    const rows = migrationFiles().map((name) => ({ name, sha256: migrationSha(readFileSync(join(MIGRATIONS, name), "utf8")) }));
    const added = await sql`
      INSERT INTO public.schema_migrations (name, sha256)
      SELECT name, sha256 FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS r(name text, sha256 text)
      ON CONFLICT (name) DO NOTHING RETURNING name`;
    return added.length;
  } finally {
    await sql.close();
  }
}

/** The DATABASE_URL check every suite opens with. Blank is unset, as connect.ts's databaseUrl has it. */
export function requireDatabaseUrl(script: string): string {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url.trim() === "") {
    console.error(`DATABASE_URL is not set. Try: ../db/with-postgres.sh bun ${script}`);
    process.exit(2);
  }
  return url;
}

/**
 * match_thoughts' own statements, as parameterised SQL. Read from the catalog so
 * it is the DEPLOYED text — EXPLAIN cannot see inside a plpgsql function, and
 * a copy of the body kept here would be the body as someone remembered it. The
 * rewrite is deliberately narrow — the six parameters (four before 020) and the DECLAREd locals
 * — and refuses anything it does not recognise rather than explaining a
 * statement that is not the function's.
 *
 * Shared by db/bench-hnsw.ts (the filtered branches), db/bench-plan.ts and
 * db/test-live.ts [5c] (the unfiltered one), so the three explain the same
 * text under the same rewrite.
 *
 * `route` is the statement that decides between the filtered branches: the
 * capped collection of matching ids that ran on EVERY filtered call until 037
 * gated it. It is a plpgsql SELECT INTO rather than a RETURN QUERY, so it is
 * extracted on its own. `estimate` is 037's gate — the sample of the heap
 * that runs before it on a large heap and decides whether it runs at all —
 * the other SELECT INTO in the body: 037 sampled through TABLESAMPLE SYSTEM,
 * 038 reads eight TID ranges, and both shapes are recognised so a bench's
 * before arm (OB1_BENCH_UPTO=037) explains its estimate too.
 */
export type Branch = "unfiltered" | "walk" | "exact" | "route" | "estimate";

/**
 * The one match_thoughts in `public`, whatever its signature: the benches'
 * "before" arms hold 014's 4-argument function and the shipped schema 020's
 * 6-argument one. Two of them is the ambiguity 020 exists to avoid, and is
 * refused here rather than explained.
 */
export async function matchThoughtsOid(sql: SQL): Promise<number> {
  const rows = await sql.unsafe(
    `SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.proname = 'match_thoughts' AND n.nspname = 'public'`
  );
  if (rows.length !== 1) throw new Error(`${rows.length} match_thoughts functions in public; expected exactly one`);
  return Number(rows[0].oid);
}

/**
 * The deployed match_thoughts' definition and its INPUT argument names, for
 * the rewriters below. proargnames lists the RETURNS TABLE columns too (mode
 * 't'), and `id` is a column in every body, so only the IN modes count.
 */
async function matchThoughtsDef(sql: SQL): Promise<{ def: string; argNames: string[] }> {
  const [{ def, argNames }] = await sql.unsafe(
    `SELECT pg_get_functiondef(p.oid) AS def,
            COALESCE((SELECT array_agg(a.n ORDER BY a.ord) FROM unnest(p.proargnames, p.proargmodes) WITH ORDINALITY AS a(n, m, ord)
                      WHERE a.m IS NULL OR a.m IN ('i', 'b', 'v')), p.proargnames) AS "argNames"
     FROM pg_proc p WHERE p.oid = $1::oid`,
    [await matchThoughtsOid(sql)]
  );
  return { def, argNames: argNames ?? [] };
}

export async function extractBody(sql: SQL, branch: Branch, dim: number, opts: { overrides?: Record<string, string> } = {}): Promise<string> {
  const { def, argNames } = await matchThoughtsDef(sql);
  let block: string | undefined;
  if (branch === "route") {
    // `SELECT array_agg(s.id) INTO v_ids FROM (...) s;` — minus the INTO.
    const m = /SELECT array_agg\(s\.id\) INTO v_ids\s+(FROM \([\s\S]*?\) s);/.exec(def);
    if (!m) throw new Error("match_thoughts has no `SELECT array_agg(s.id) INTO v_ids` routing statement; the bench's rewrite does not apply");
    block = `SELECT array_agg(s.id) ${m[1]}`;
  } else if (branch === "estimate") {
    // The gate's statement: `SELECT <three counts> INTO v_hits, v_hit_pages,
    // v_pages_seen FROM (... TABLESAMPLE SYSTEM (v_pct)) s;` under 037, and
    // `... FROM (<eight distinct blocks>) b LEFT JOIN LATERAL (<one TID range>)
    // p ON true;` under 038 — minus the INTO, either shape. A body from before
    // 037 has none, and says so.
    // Comment lines stripped first: 038's header quotes the statement, and a
    // body that did the same in a comment would have the bench explain the
    // comment (review pass 3).
    const m = /SELECT (count\(\*\) FILTER[\s\S]*?)\s+INTO v_hits, v_hit_pages, v_pages_seen\s+(FROM \([\s\S]*?(?:TABLESAMPLE SYSTEM[\s\S]*?\) s|LEFT JOIN LATERAL \([\s\S]*?\) p ON true));/.exec(def.replace(/^[ \t]*--.*$/gm, ""));
    if (!m) throw new Error("match_thoughts has no sample of the heap in a shape this rewrite recognises — a body from before 037, or a redefinition that re-aliased the statement; the bench's rewrite does not apply");
    block = `SELECT ${m[1]} ${m[2]}`;
  } else {
    // Three RETURN QUERY branches: unfiltered, the exact answer for a thin
    // filter, and the HNSW walk for a broad one. Only the walk tests
    // `metadata @> filter` and LIMITs its candidate CTEs; the exact branch
    // reads the ids the routing statement collected; the unfiltered one does
    // neither.
    const blocks = [...def.matchAll(/RETURN QUERY\s+([\s\S]*?);\s*(?=ELSE|ELSIF|END IF;|END;)/g)].map((x) => x[1]);
    block =
      branch === "walk"
        ? blocks.find((b) => /@>\s*filter/.test(b) && /LIMIT\s+v_fetch/.test(b))
        : branch === "exact"
          ? blocks.find((b) => /ANY \(v_ids\)/.test(b))
          : blocks.find((b) => !/@>\s*filter/.test(b) && !/ANY \(v_ids\)/.test(b));
    if (!block) throw new Error(`match_thoughts has ${blocks.length} RETURN QUERY block(s) and no ${branch} branch; the bench's rewrite does not apply`);
  }
  let body = block;
  // The exact branch reads `v_ids`, which the routing statement fills; splice
  // that statement in so the explained text stands alone — before the locals
  // are substituted, since that statement uses v_exact. As ONE materialized
  // CTE at the head of the branch's WITH, not a scalar subquery per reference:
  // the branch reads v_ids twice (direct and chunked), and two spliced
  // subqueries became two InitPlans that each ran the GIN collection, where
  // the function runs `SELECT … INTO v_ids` once (SMD-1018 review pass).
  const route = /SELECT array_agg\(s\.id\) INTO v_ids\s+(FROM \([\s\S]*?\) s);/.exec(def);
  if (route && /\bv_ids\b/.test(body)) {
    if (!/^\s*WITH\s/.test(body)) throw new Error("the branch that reads v_ids no longer opens with WITH; the bench's rewrite does not apply");
    // The routing statement aliases thought_chunks as `k`, as the exact
    // branch's own chunk probe does; renamed on the way in so a plan reader
    // attributing nodes by alias (bench-hnsw.ts shapeOf) cannot take the
    // routing CTE's EXISTS probe for the branch's (fourth review pass).
    const routeText = route[1].replace(/\bk\b/g, "rk");
    body = body.replace(/^\s*WITH\s/, () => `WITH ob1_ids AS MATERIALIZED (SELECT array_agg(s.id) AS ids ${routeText}), `);
    body = body.replace(/\bv_ids\b/g, () => `((SELECT ids FROM ob1_ids)::uuid[])`);
  }
  // 020's two parameters are $5 and $6; a body from before 020 (a bench's
  // "before" arm) reads neither, and a PREPARE that declares them is still
  // valid, so every explainer passes six arguments.
  return resolveLocals(body, declaredLocals(def), {
    overrides: opts.overrides,
    argNames,
    params: {
      query_embedding: `$1::vector(${dim})`,
      match_threshold: "$2::float",
      match_count: "$3::int",
      filter: "$4::jsonb",
      recency_weight: "$5::float",
      half_life_days: "$6::float",
    },
  });
}

/**
 * Substitute the DECLARE locals and the function's parameters into a piece
 * of its body, so the text stands alone. Replacer FUNCTIONS throughout: a
 * replacement string would interpret `$1`, `$&` or `$$` inside an expression
 * as a pattern, and 014's SQL is one `$$` away from that. Locals may reference
 * earlier locals (v_fetch is built from v_count), so substitute until none
 * remain rather than in one pass. A caller may override a local's expression
 * — bench-hnsw.ts section E lifts `v_exact` to route a broader tier to the
 * exact branch — and the override is substituted where the local was, so
 * nothing downstream is split on a literal. One routine for extractBody and
 * routingAt (third review pass of SMD-1018: two copies had already diverged
 * on overrides and on the leftover check). `argNames` are the function's own
 * (pg_proc.proargnames): a parameter the caller's table does not name — a
 * seventh argument a redefinition adds — is refused here by name, not by the
 * server after the load with "column does not exist" (fourth review pass).
 */
function resolveLocals(text: string, locals: Map<string, string>, opts: { overrides?: Record<string, string>; params: Record<string, string>; argNames: string[] }): string {
  let out = text;
  for (let pass = 0; pass < locals.size + 1; pass++) {
    for (const [name, expr] of locals) out = out.replace(new RegExp(`\\b${name}\\b`, "g"), () => `(${opts.overrides?.[name] ?? expr})`);
  }
  for (const [name, value] of Object.entries(opts.params)) out = out.replace(new RegExp(`\\b${name}\\b`, "g"), () => value);
  const leftover = /\b(v_\w+)\b/.exec(out);
  if (leftover) throw new Error(`unrewritten local ${leftover[1]} in match_thoughts body`);
  for (const arg of opts.argNames) {
    if (!(arg in opts.params) && new RegExp(`\\b${arg}\\b`).test(out)) throw new Error(`match_thoughts parameter ${arg} is read by the extracted text and this rewrite does not name it`);
  }
  return out;
}

/** The PREPARE parameter list every explainer declares — match_thoughts' six arguments since 020, in one place. */
export const preparedSignature = (dim: number) => `(vector(${dim}), float, int, jsonb, float, float)`;

/**
 * 038's probe as the body spells it — every tuple of one block, half-open at
 * the next. test-schema [8e], test-live [5d] and test-upgrade [16] read the
 * installed body for it; one spelling here rather than three that drift.
 */
export const TID_PROBE = /t\.ctid >= \('\(' \|\| b\.blk \|\| ',0\)'\)::tid\s+AND t\.ctid <\s+\('\(' \|\| b\.blk \+ 1 \|\| ',0\)'\)::tid/;

/**
 * 038's sample statement in a body: group 1 the three counts, group 2 the
 * FROM clause from the draw through `) p ON true`. The INTO is left out, so
 * the text runs on its own once the two plpgsql-supplied values are in.
 */
export const SAMPLE_STATEMENT = /SELECT (count\(\*\) FILTER[\s\S]*?)\s+INTO v_hits, v_hit_pages, v_pages_seen\s+(FROM \([\s\S]*?\) p ON true);/;

/**
 * The sample statement read out of an installed body (pg_proc.prosrc) with
 * the page count and the filter substituted as literals — what test-schema
 * [8e] draws with and test-live [5d] times, so neither keeps a copy of the
 * statement (a copy passed every drop-the-mechanism mutant, SMD-1526 review
 * pass 1). Null when the body has no statement of that shape.
 */
export function sampleStatementOf(prosrc: string, pageCount: number, filterJson: string): string | null {
  const m = SAMPLE_STATEMENT.exec(prosrc);
  if (!m) return null;
  return `SELECT ${m[1]} ${m[2]}`.replace(/\bv_pages\b/g, () => String(pageCount)).replace(/\bfilter\b/g, () => `'${filterJson}'::jsonb`);
}


/**
 * The DECLARE block's locals, name → expression text: `name  type words  :=
 * expr;` — the type may be several words (`double precision`, `timestamp with
 * time zone`).
 */
function declaredLocals(def: string): Map<string, string> {
  const declared = /DECLARE([\s\S]*?)BEGIN/.exec(def)?.[1] ?? "";
  const locals = new Map<string, string>();
  for (const line of declared.split("\n")) {
    const d = /^\s*(\w+)\s+[\w ]+?\s*:=\s*(.+);\s*$/.exec(line);
    if (d) locals.set(d[1], d[2]);
  }
  return locals;
}

/**
 * `v_fetch` and `v_exact` as the deployed match_thoughts computes them for a
 * call with this match_count and no recency weight — its own DECLARE
 * expressions, resolved through the locals they read and evaluated by the
 * server. The benches route their tiers by these rather than by a copy of
 * the arithmetic kept in each file: 014 wrote GREATEST(v_fetch * 4, 1000),
 * 020 re-based it on v_base, and a redefinition that raises the floor
 * (SMD-1464) moves every consumer at once (SMD-1018 review pass).
 */
export async function routingAt(sql: SQL, matchCount: number): Promise<{ vFetch: number; vExact: number; vPages?: number; vPct?: number }> {
  const { def, argNames } = await matchThoughtsDef(sql);
  const locals = declaredLocals(def);
  if (!locals.has("v_exact") || !locals.has("v_fetch")) throw new Error("the deployed match_thoughts declares no v_exact / v_fetch; it is not a 014-or-later body");
  // The same substitution the explainers use, with the arguments the benches
  // call with in place of every parameter (the threshold is -1.0 in every
  // bench call; a local that read it would route by the call's value); a
  // parameter a redefinition adds is refused by name in resolveLocals.
  const resolve = (name: string) =>
    resolveLocals(`(${name})`, locals, {
      argNames,
      params: {
        query_embedding: "NULL::vector",
        match_threshold: "-1.0::float",
        match_count: `${matchCount}::int`,
        filter: "'{}'::jsonb",
        recency_weight: "0.0::float",
        half_life_days: "90.0::float",
      },
    });
  // The gate's locals too, where the body declares them, evaluated NOW
  // against this table — the heap's page count (v_pages; 037 and 038, the
  // range 038 draws its blocks from) and 037's sample share (v_pct, the
  // fraction of the heap its TABLESAMPLE read) — so the bench can substitute
  // the values the function's own custom plan sees. Under 037 that was
  // load-bearing: an explainer that substituted the declaring expression
  // (pg_relation_size is volatile) left the planner unable to size the
  // sample scan, which it then priced as the whole heap, past jit_above_cost
  // at ten million rows — ~50 ms of JIT the function never pays (SMD-1463).
  // Under 038 the literal only makes the explained plan the function's; the
  // probes are priced alike whatever the planner knows (SMD-1526).
  const gate = ["v_pages", "v_pct"].filter((name) => locals.has(name));
  const [row] = await sql.unsafe(
    `SELECT ${resolve("v_fetch")}::int AS v_fetch, ${resolve("v_exact")}::int AS v_exact${gate.map((name) => `, ${resolve(name)}::float AS ${name}`).join("")}`
  );
  return {
    vFetch: Number(row.v_fetch),
    vExact: Number(row.v_exact),
    ...(locals.has("v_pages") ? { vPages: Number(row.v_pages) } : {}),
    ...(locals.has("v_pct") ? { vPct: Number(row.v_pct) } : {}),
  };
}

/**
 * Apply match_thoughts' function-level SET clauses to the current transaction,
 * so a statement extracted from its body is planned as the function plans it.
 * proconfig is read as an array and applied through set_config with bound
 * parameters: a joined string split on commas would break the first time a
 * list-valued setting such as `search_path = public, extensions` is added to
 * the function. A plan mode is skipped: the callers exist to show both plans,
 * and a successor that forced one would otherwise hide the other.
 */
export async function applyFunctionSettings(tx: SQL, opts: { scope?: "transaction" | "session" } = {}): Promise<string[]> {
  const entries = await tx.unsafe(`SELECT unnest(proconfig) AS kv FROM pg_proc WHERE oid = $1::oid`, [await matchThoughtsOid(tx)]);
  const applied: string[] = [];
  for (const { kv } of entries as { kv: string }[]) {
    const eq = kv.indexOf("=");
    if (eq < 0) throw new Error(`unexpected proconfig entry ${JSON.stringify(kv)}`);
    if (kv.slice(0, eq) === "plan_cache_mode") continue;
    // Transaction scope (set_config's is_local) is the default and matches
    // SET LOCAL; a caller that PREPAREs once and EXECUTEs many statements
    // outside a transaction asks for session scope and RESETs the names
    // returned here when it is done (bench-hnsw.ts section D).
    await tx.unsafe(`SELECT set_config($1, $2, $3)`, [kv.slice(0, eq), kv.slice(eq + 1), opts.scope !== "session"]);
    applied.push(kv.slice(0, eq));
  }
  return applied;
}

/**
 * PREPARE a statement extracted by `extractBody`, optionally run it once to
 * warm the buffers, EXPLAIN (ANALYZE, BUFFERS) the EXECUTE, DEALLOCATE. The
 * caller has applied the settings it wants on `tx` (applyFunctionSettings, or
 * SET LOCAL for an arm the function does not have) and chooses the plan mode.
 * One body for the four explainers (second review pass), so a change to the
 * EXPLAIN form or the parameter list has one place to land. `args` is the
 * function's six arguments as SQL text — `query, threshold, count, filter,
 * recency_weight, half_life_days` (020); a pre-020 body simply reads the last
 * two of them nowhere.
 *
 * COSTS stays ON. It was OFF for legibility until SMD-1018 found every generic
 * plan at ten million rows carrying 30–110 ms of startup the custom plan of
 * the same shape did not, and could not say why: EXPLAIN prints its JIT
 * summary only when costs are printed, so the one line that would have named
 * the cost was suppressed with them. The estimated cost is also what decides
 * whether JIT fires, so a reader of the plan text needs it. The shape regexes
 * in the explainers match on the node's name and alias, which precede the
 * `(cost=…)` annotation on the line.
 */
export async function explainPrepared(
  tx: SQL,
  opts: { body: string; dim: number; args: string; mode: "force_custom_plan" | "force_generic_plan"; warm?: boolean }
): Promise<{ text: string; ms: number; buffers: number }> {
  await tx.unsafe(`SET LOCAL plan_cache_mode = ${opts.mode}`);
  await tx.unsafe(`PREPARE ob1_explain${preparedSignature(opts.dim)} AS ${opts.body}`);
  if (opts.warm) await tx.unsafe(`EXECUTE ob1_explain(${opts.args})`);
  const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, COSTS) EXECUTE ob1_explain(${opts.args})`);
  await tx.unsafe(`DEALLOCATE ob1_explain`);
  const text = rows.map((r: Record<string, string>) => Object.values(r)[0]).join("\n");
  return { text, ms: Number(/Execution Time: ([\d.]+) ms/.exec(text)?.[1] ?? NaN), buffers: buffersOf(text) };
}

/**
 * Give every `every`-th synthetic thought (content `row N`) one chunk row
 * carrying the parent's own vector, so the chunk CTE has an index to reach and
 * a table to scan. The parent's vector on purpose: the point is rows in the
 * chunk table, not a chunk that out-scores its parent, so a MAX over parent
 * and chunk is the parent's score and every exactness assertion is unaffected.
 * db/bench-plan.ts and db/test-live.ts [5b] both load this shape.
 */
export async function loadChunkRows(sql: SQL, every: number): Promise<void> {
  await sql.unsafe(`INSERT INTO thought_chunks (thought_id, chunk_index, content, embedding)
                    SELECT id, 0, 'chunk', embedding FROM thoughts WHERE substr(content, 5)::int % ${Math.max(1, Math.floor(every))} = 0`);
}

/**
 * Shared buffers the whole statement touched, from EXPLAIN (ANALYZE, BUFFERS)
 * text: the TOP node's `Buffers:` line, hits AND reads. A regex for `hit=`
 * alone under-counts whenever part of the I/O missed shared_buffers — the
 * default 128 MB container cannot hold a 527 MB TOAST relation, so a seq scan
 * there lands mostly in `read=` — and under-counts in the direction that
 * flatters the plan that read less (first review pass).
 */
export function buffersOf(plan: string, node?: RegExp): number {
  // With `node`, that node's own Buffers line (its total across loops) inside
  // the plan tree — `Planning:` and its Buffers line follow the tree — rather
  // than the top node's cumulative one, which counts catalog reads under a
  // cold syscache too (test-schema [8e], review pass 3).
  const scope = node ? new RegExp(`${node.source}[^\\n]*\\n(?:[^\\n]*\\n)*?\\s*(Buffers: [^\\n]*)`).exec(plan.split(/\nPlanning:/)[0])?.[1] ?? "" : plan;
  const m = /Buffers: shared(?: hit=(\d+))?(?: read=(\d+))?/.exec(scope);
  return m ? Number(m[1] ?? 0) + Number(m[2] ?? 0) : 0;
}

/**
 * A vector `dim` wide, 1 at `axis` and 0 elsewhere, in pgvector's text form;
 * test-schema's and test-live's `unit` and test-upgrade's `vec` build theirs
 * with it (SMD-4305). An axis that is not a whole number below `dim` throws,
 * where the two `unit`s' own builders gave text pgvector refused, or the zero
 * vector.
 */
export function oneHot(dim: number, axis: number): string {
  if (!Number.isInteger(axis) || axis < 0 || axis >= dim) throw new RangeError(`oneHot: axis ${axis} is outside a vector ${dim} wide`);
  return `[${Array.from({ length: dim }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
}

/**
 * A seeded PRNG for suites and benches that need reproducible random vectors or
 * text, so the same seed produces the same rows on every machine and in CI.
 * bench-hnsw.ts, test-live.ts and evals/eval-filtered.ts each carried a copy;
 * this is the one. bench-keyword.ts's and bench-trgm.ts's filler and
 * bench-brains.ts's notes are drawn from it too, where each had a generator of
 * its own (SMD-4748).
 *
 * mulberry32, in 32-bit integer arithmetic via Math.imul. The copy this
 * replaced was an LCG written as `s * 1103515245` in doubles: the product
 * passes 2^53, the low bits become rounding artefacts, and the stream collapsed
 * into a 10,466-draw cycle. At 100,000 bench rows that meant ~10,000 distinct
 * vectors, each stored up to ten times, and every "random" query bit-identical
 * to a stored row — exactly the query-is-its-own-nearest-neighbour confound the
 * bench's header says its design avoids. Found by the second review pass; the
 * numbers published before it were re-measured.
 */
export function seededRandom(seed: number): {
  rnd: () => number;
  gauss: () => number;
  unitVector: (dim: number) => number[];
  /** Advance the stream by k draws without producing them — the Weyl step is additive, so this is one multiply. */
  skip: (k: number) => void;
} {
  let a = seed >>> 0;
  const skip = (k: number) => {
    // a += k * 0x6d2b79f5 (mod 2^32). Math.imul takes k through ToInt32, which
    // is the reduction mod 2^32 itself; k is exact below 2^53, far past a
    // hundred million rows' draws.
    a = (a + Math.imul(k, 0x6d2b79f5)) >>> 0;
  };
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => {
    const u = rnd() || 1e-9;
    const v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const unitVector = (dim: number) => {
    const v = Array.from({ length: dim }, gauss);
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  };
  return { rnd, gauss, unitVector, skip };
}
