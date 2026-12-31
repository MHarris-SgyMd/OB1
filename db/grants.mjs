/**
 * grants.mjs — the privileges a connecting role needs, and the SQL that grants
 * and checks them.
 *
 * ROLE_GRANTS, by the role that needs each group, each row naming what
 * introduced the need; the advisory lock `migrate.ts --grant` and login-role.ts
 * take; the groups' order and the retired ones; the capture path's privilege
 * pairs, which preflight reads; and the readers of the list, with the SQL
 * `migrate.ts --grant` issues and verifies.
 *
 * Moved out of config.mjs (SMD-4745), which imports none of it back.
 * grants.mjs imports quoteIdent from plan-config.mjs, so an image that copies
 * it copies plan-config.mjs beside it. Three images copy it, each for code
 * that imports it: the server's (server-portable/Dockerfile) for preflight
 * and for the coordinator's board-sync (sync-linear.ts imports
 * priority-writers.ts), the migrator's (db/Dockerfile) for migrate.ts and
 * login-role.ts, and the orchestration runner's
 * (deploy/orchestration/runner.Dockerfile) for priority-writers.ts.
 */
import { quoteIdent } from "./plan-config.mjs";

/**
 * The table privileges Daemonic Brain's SECURITY INVOKER functions need to run
 * as their caller. Every function 010/012/015 declares is SECURITY INVOKER, so
 * the writes they make — chunk rows, audit rows, work claims, entity rows — run
 * as the connecting role, not the definer, and reach beyond `thoughts`
 * since 007. Upstream never hit this: Supabase's `service_role` holds default
 * privileges on the public schema. A self-hosted role set up from the guide's
 * `GRANT … ON thoughts` alone can capture nothing — its first windowed capture
 * fails on `thought_chunks`, and the audit trigger fails on `thought_audit`.
 *
 * One list, grouped by the role that needs each group, each row naming the
 * migration that introduced the requirement. This is the single spelling:
 * preflight's `write privileges` check reads CAPTURE_WRITES, a plain
 * `migrate.ts --grant` issues every group but NAMED_ONLY_GRANT_GROUPS through
 * grantStatements(), and db/README.md's "Grants for a capturing role" is kept
 * to the same groups — a check-consistency check asserts the README names each
 * table. Check 69 holds each `since` to the files (SMD-2378): a migration's
 * number is a file there, never before the first migration creating the row's
 * object, and a later one names the object outside its comments; a table
 * migrate.ts makes before any migration is "001"; a recipes/ or schemas/
 * directory holds a .sql file creating it.
 *
 * Privileges are the DML a group's functions actually run, no more: SELECT where
 * a function reads, and only the write verbs its statements use.
 */
export const ROLE_GRANTS = Object.freeze({
  // The server's own connection. Every item is unconditional on the core path —
  // a windowed capture, an edit with content, a search, a delete — so a role
  // missing any of these fails a capture outright, and preflight refuses it.
  capture: Object.freeze([
    Object.freeze({ table: "thoughts",       privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "001" }),
    Object.freeze({ table: "thought_chunks", privileges: Object.freeze(["SELECT", "INSERT", "DELETE"]),           since: "007" }),
    // 055's ob1_append_thought_event reads the audit row it inserts (INSERT
    // ... RETURNING needs SELECT on the returned column) on every write, so
    // SELECT has been a hard capture privilege since 055 — this list had no
    // row for it from 055 to 058, and a role granted then could not write at
    // all (run-it, SMD-2116's fourth review pass); since 060 the audit
    // trigger's check and the projector read the event too. INSERT alone
    // before 055 (008).
    Object.freeze({ table: "thought_audit",  privileges: Object.freeze(["SELECT", "INSERT"]),                      since: "008" }),
    // 042's guard runs as the caller on EVERY delete of a thought: it reads the
    // citations that name the row and, detaching, writes them. A role without
    // these cannot delete any thought, cited or not.
    Object.freeze({ table: "thought_facets", privileges: Object.freeze(["SELECT", "UPDATE"]),                     since: "042" }),
    // 153's subject-key repository (SMD-3887): 153's record_thought_subjects,
    // run as the caller, reads the operator's setting to scope a bare pr: or
    // version: key it writes, and the thread read resolves a bare key by it
    // (SMD-3887 PR 3b-1). Read only; the setter's writes are the structure
    // group's.
    Object.freeze({ table: "subject_repo_settings", privileges: Object.freeze(["SELECT"]),                        since: "153" }),
    // 179's queue trigger (SMD-2011) runs as the caller on every write that
    // sets, moves or clears a supersedes pointer, and on a delete of a row
    // holding one or named by one (and, since 187, on an edit that moves a
    // stated end, or a start beside one): it inserts the thought whose window
    // may move. A write that moves no window returns before the INSERT, so a role
    // without it still captures and edits, and those writes alone fail. 179
    // carries it to every role inserting into thoughts. INSERT alone: the
    // pass, not the writer, reads and deletes.
    Object.freeze({ table: "ob1_window_queue", privileges: Object.freeze(["INSERT"]),                             since: "179" }),
    // 046's audit trigger runs as the caller on EVERY write that carries an
    // actor: it reads the key's kind from ob1_agents (by id, else by name). A
    // role without SELECT there fails every capture, edit and delete inside the
    // trigger — so SELECT is hard here, while the writes resolve_agent makes
    // stay soft, in `server` below (SMD-1730, first review pass).
    Object.freeze({ table: "ob1_agents",     privileges: Object.freeze(["SELECT"]),                               since: "046" }),
    // 060's snapshot trigger runs as the caller on EVERY write of a vector,
    // a label or a key: it upserts the row's vector under its key. A role
    // without these fails every capture that carries a vector inside the
    // trigger — so the writes are hard here (SMD-2116).
    Object.freeze({ table: "ob1_embedding_snapshot", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "060" }),
    // 061's lineage rows are written as the caller on EVERY capture and edit:
    // the vector trigger upserts (and, a vector cleared, deletes) the vector's
    // row; the write functions upsert the windows' and the tags' rows and
    // delete a replaced set's. A role without these fails EVERY capture and
    // every content edit inside the trigger — a vectorless capture too, since
    // the trigger drops the vector's row when none is carried; a tags-only
    // edit that moves no vector touches the table only under the extractor's
    // recipe (run-it, third review pass; fourth) — so all four are hard here
    // (SMD-1731). The workers' passes write through the same table, and
    // a plain --grant issues every group but `runs` (180).
    Object.freeze({ table: "derivations",   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "061" }),
    // 068's triggers run as the caller on every write of a row carrying an
    // issue key or a supersedes pointer, and reconcile the node_state
    // projection; node_lifecycle() and node_state() read it. A role without
    // these cannot write a ticket row or a pointer, nor read a lifecycle
    // (SMD-2256).
    Object.freeze({ table: "ob1_ticket_head",   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "068" }),
    Object.freeze({ table: "ob1_superseded_by", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "068" }),
    // 071's triggers run as the caller on every write of a source row (a
    // delete of a thought that has one included, through the cascade) and on
    // every status move between a known and an unknown status_type, and keep
    // node_state's gate; node_dependencies()' gates and the dependency
    // columns read it. A role without these cannot make those writes nor
    // read those columns; a delete of an unsourced thought, an edit that
    // moves no status and a re-record that changes only the canonical need
    // none of it (SMD-2267).
    Object.freeze({ table: "ob1_source_gate",   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "071" }),
    // 139's refusal on thoughts reads the ledger of forgotten texts on every
    // capture and every edit of a text (SMD-1723): after 139 a role without
    // it cannot write a thought at all, the ledger empty or not.
    Object.freeze({ table: "thought_forgotten", privileges: Object.freeze(["SELECT"]), since: "139" }),
  ]),
  // The server's soft extras, beyond the hard capture set: preflight reads its
  // own `ob1_config` as this role, and `resolve_agent` (010, SECURITY INVOKER)
  // attributes a write when a key is presented — and it UPSERTs both agent
  // tables (last_used_at, and registering an agent/key), so SELECT alone leaves
  // it raising. Since 054 a known key's lookup writes only when stale or on a
  // scope change, so a missing UPDATE can show up minutes after a start that
  // looked fine (a registration still needs it at once). A capture tolerates
  // all of this (SELECT on ob1_agents excepted, which 046's trigger made hard
  // — above): the resolve step is caught
  // (agents.ts) and attribution degrades, and preflight only warns on the
  // config read. Documented and granted, not enforced — but granted with the
  // writes `resolve_agent` actually makes, so attribution works when it lands.
  server: Object.freeze([
    Object.freeze({ table: "ob1_config",     privileges: Object.freeze(["SELECT"]),                    since: "006" }),
    Object.freeze({ table: "ob1_agents",     privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "010" }),
    Object.freeze({ table: "ob1_agent_keys", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "010" }),
    // capture_thought reads a target's capture row when a capture-only key names
    // `supersedes` (SMD-1298): that key may replace only what it wrote. Soft as
    // the rest of this group — a role without it is refused THAT pointer, with
    // this grant named, and captures on (second review pass: the capture group
    // holds INSERT alone, and the read failed under the documented role).
    Object.freeze({ table: "thought_audit",  privileges: Object.freeze(["SELECT"]),                    since: "008" }),
    // search_thoughts' opt-in prefer_current calls 059's search_thoughts_current,
    // which reads 058's node_state(), which reads the source rows (SMD-2255).
    // Soft as the rest of this group — without it that search is refused with
    // this grant named, and every other search runs.
    Object.freeze({ table: "thought_sources", privileges: Object.freeze(["SELECT"]),                   since: "053" }),
    // brain_info (and so keyed /health and GET /v1/brain) counts the proposal
    // queue, list_supersession_proposals lists it, and preflight's proposals
    // row reads it, all as the server's role (SMD-2680); and
    // review_supersession_proposal decides one (SMD-3338) through 029's
    // SECURITY INVOKER review function, which updates the row as the caller.
    // Soft as the rest of this group — without SELECT brain_info reports the
    // queue unread, preflight's proposals row names this grant and the listing
    // tool is refused; without UPDATE a decision is refused, the MCP reply
    // naming this grant (REST's FAILED carries Postgres's words); a capture and
    // every other read go on. Recording a proposal
    // stays the worker group's (INSERT).
    Object.freeze({ table: "supersession_proposals", privileges: Object.freeze(["SELECT", "UPDATE"]), since: "029" }),
    // A settled part (SMD-4446) is listed and decided as a proposal is, by
    // 151's SECURITY INVOKER review_settled_part, which updates the row as
    // the caller. The server reads the table for these, listed and not counted
    // (the count fell out of step with the list twice): list_settled_parts,
    // through 163's listing, which runs as the caller and reads thoughts, the
    // proposals and ob1_agents too (SMD-4446 PR 3a-2); the brain's record, which counts the
    // queue for brain_info, keyed /health and preflight's settled parts row
    // (PR 3a-3); fetch and the search and list pages, through 164's read of the
    // accepted parts standing on a thought, which runs as the caller and reads
    // thoughts too (PR 3c);
    // preflight's lineage census and its proposals row; and
    // thought_validity, which takes a part's lineage row by its part (154)
    // and marks a thought with its accepted parts through 164's read (165,
    // PR 3c-3). The decision is review_settled_part's (SMD-4446 PR 3b-2,
    // through 171's function, which runs as the caller), and 151 carries this
    // grant to the roles that hold the proposals' (SELECT and UPDATE both) so
    // it needs no grant of its own. An accept reads both thoughts' texts, which is
    // the capture group's SELECT on `thoughts`: with this group alone a
    // reject is made and an accept refused there. Recording a part stays the
    // worker group's (INSERT, DELETE).
    Object.freeze({ table: "settled_parts",          privileges: Object.freeze(["SELECT", "UPDATE"]), since: "151" }),
    // brain_info reads what became of the findings board-sync posted to the
    // board (SMD-2682). Soft as the rest: without it the Findings row says
    // the table is not readable by this role, and nothing else changes.
    Object.freeze({ table: "board_findings_posted", privileges: Object.freeze(["SELECT"]),           since: "087" }),
    // An operator's orders that end one caller's listen streams (160, SMD-4493):
    // `POST /v1/callers/standing` reads each name's latest order at every pass
    // of an MCP server, and `end_listen_streams` writes one through
    // order_listen_streams_end, which runs as the caller and reads the table
    // too. Soft as the rest: without SELECT the pass is answered with no order
    // and the REST core says so in a line, and the operation faults; without
    // INSERT the operation faults, and its hint names this grant. 160 carries
    // SELECT to a role that reads ob1_agent_keys already, and INSERT to one
    // that inserts there.
    Object.freeze({ table: "listen_stream_orders", privileges: Object.freeze(["SELECT", "INSERT"]), since: "160" }),
    // forget_thought (SMD-1723) runs as its owner since 144, which revoked it
    // from PUBLIC: EXECUTE is all a role needs to forget, and the stores it
    // reaches stay the owner's. Soft as the rest of this group — without it
    // the operation is refused with this grant named, and preflight's
    // `forget definer` row says so; every other write goes on. 144 carries
    // it from 139's function to the wrapper; a role granted before 144
    // needs `--grant` again.
    Object.freeze({ function: "forget_thought(uuid, jsonb, boolean)", privileges: Object.freeze(["EXECUTE"]),  since: "144" }),
    // Preflight's `forgotten` row reads every store forget_thought reaches through 144's ob1_forget_leftovers, which
    // runs as its owner too: the query log, the priority and item tables need no read grant of this role's. Soft:
    // without it the row says it could not verify.
    Object.freeze({ function: "ob1_forget_leftovers()", privileges: Object.freeze(["EXECUTE"]),  since: "144" }),
  ]),
  // A worker role — reembed.ts, consolidate.ts, extract-entities.ts — claims and
  // releases work, upserts its job key into `ob1_config` (reembed's
  // --switch-model, extract's key), and, for consolidate.ts, records and
  // resolves proposals in `supersession_proposals` (029's SECURITY INVOKER
  // record/accept functions run as the caller). Its judged relations (084)
  // are written with the structure group's INSERT on `thought_facets` and the
  // capture group's UPDATE and derivations writes; a role without the
  // structure group stores none, and the pass says so.
  worker: Object.freeze([
    Object.freeze({ table: "thought_work_claims",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "015" }),
    // SELECT too: reembed reads the model and its job keys before it writes them, which the server group's SELECT used to cover — and a role given the worker group for that alone would take the server group's key writes with it (SMD-2289 review pass 1).
    Object.freeze({ table: "ob1_config",             privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]),           since: "006" }),
    Object.freeze({ table: "supersession_proposals", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]),          since: "029" }),
    // The pass's settled parts (SMD-4446; consolidate.ts writes them since
    // decide version 6): 151's record_settled_part and review_settled_part run as the
    // caller, as 029's do, and rebuild_derived sets a part stale as it does
    // a proposal. DELETE, which the proposals' row above lacks: a part's row
    // is one judgement, so the write deletes an undecided row that is stale
    // or pending at other texts and records the new judgement as another
    // row, where 063 rewrites a stale proposal in place.
    Object.freeze({ table: "settled_parts",          privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "151" }),
    // 179's window pass (SMD-2011), which db/sleep.ts runs: ob1_close_windows
    // takes queued rows FOR UPDATE SKIP LOCKED (a row lock needs UPDATE) and
    // deletes them, and queues a thought again when another transaction holds
    // its row. Its event and projection are the capture group's writes. 179
    // carries these to every role deleting work claims.
    Object.freeze({ table: "ob1_window_queue",       privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "179" }),
    // 063's rebuild_derived (SMD-1732), run by db/rebuild.ts or by SMD-1723's
    // forget: the forget arm removes the snapshot rows at a leaving thought's
    // fingerprints — the one DELETE on 060's table, and this file's arm of the
    // forgetting rule. In the worker group, not capture, so no server role
    // granted before 063 fails preflight's write privileges over it; SMD-1723
    // decides the capture group when forget lands on the server.
    Object.freeze({ table: "ob1_embedding_snapshot", privileges: Object.freeze(["DELETE"]),                              since: "063" }),
    // The migrator's own ledger, which reembed reads on every start to name
    // the migration a brain is missing: without it every pass under a
    // --grant role stopped at "permission denied for table
    // schema_migrations" (SMD-2289, measured as the orchestration runner's
    // role). The ledger is the migrator's, there before 001.
    Object.freeze({ table: "schema_migrations",      privileges: Object.freeze(["SELECT"]),                              since: "001" }),
  ]),
  // The entity-extraction worker, additionally, writes the entity graph — and
  // so does a structured pass (`source:` mentions). UPDATE on the mention and
  // edge rows was missing until SMD-2216: 016's merge_entities re-points
  // mentions with one, and since 053 record_thought_entities UPSERTs both
  // tables (INSERT … ON CONFLICT DO UPDATE, the structured-wins rule), which
  // Postgres checks UPDATE for each time the statement runs, conflict or none
  // — so every call failed under a --grant role — and 056's
  // apply_entity_type_gate() re-points mentions as merge_entities does when a
  // retype merges. `since` dates each row by its table's first requirement
  // (016); the edges' UPDATE is 053's.
  extraction: Object.freeze([
    Object.freeze({ table: "ob1_entities",     privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "016" }),
    Object.freeze({ table: "thought_entities", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "016" }),
    Object.freeze({ table: "ob1_entity_edges", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "016" }),
    // A long thought's answered windows, kept across a claim that does not
    // finish (093, SMD-2694): read at a claim, written per window and per hard
    // stop through 093's functions (an upsert, so UPDATE too), deleted at a
    // succeeded release. Without it the worker keeps nothing and says so once.
    Object.freeze({ table: "extraction_progress", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "093" }),
    // An entity's priority statements, closed when the pass prunes it (136,
    // SMD-3711): the delete trigger runs as this role, closing each open
    // statement on a deleted entity and re-projecting it. 116's guard lets the
    // role close a statement, never write or reopen one. Without these the
    // trigger skips, and the statements stay open for
    // ob1_close_orphan_priorities(). The SELECT also lets the role's prunes
    // spare an entity with an open statement (141, SMD-4241); without it they
    // prune as before.
    Object.freeze({ table: "priority_assertions", privileges: Object.freeze(["SELECT", "UPDATE"]), since: "136" }),
    Object.freeze({ table: "priority_current",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "136" }),
  ]),
  // A structured pass — sync-linear.ts, the ingest adapters' structure step
  // (ingest-structure.ts) — additionally records the thought's source row and
  // its links (053): record_thought_source upserts `thought_sources` and, on a
  // take, deletes the old holder's row and closes its links; record_source_links
  // inserts `link` facets (capture's SELECT, UPDATE on thought_facets cover the
  // reads and the closing). It records its mentions through
  // record_thought_entities, so it needs `extraction` as well (SMD-2216).
  // graph-centrality.ts's dependency read (--startable, --decay-blocked) is
  // 058's node_state(), which reads `thought_sources` too, so a reader running
  // it needs SELECT on it — this group's, or the server group's since 059
  // (SMD-2255); its default modes read node_lifecycle() — `thoughts` and,
  // since 068, `ob1_ticket_head`, both the capture group's (SMD-2074,
  // SMD-2256).
  structure: Object.freeze([
    Object.freeze({ table: "thought_sources", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "053" }),
    Object.freeze({ table: "thought_facets",  privileges: Object.freeze(["INSERT"]),                               since: "053" }),
    // 153's subject-key repository (SMD-3887): a subject writer reads the
    // operator's setting to scope its keys (record_thought_subjects since 153,
    // for the sweep and every subject pass), and the operator's setter writes
    // it and maps the standing keys, as a writer of subjects.
    Object.freeze({ table: "subject_repo_settings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]),  since: "153" }),
    // board-sync's findings step (SMD-2681, db/board-findings.ts) records what
    // it posted: read for the cap and "not posted again", inserted after Linear
    // answers. Never updated or deleted — a failed post rolls the claim back.
    Object.freeze({ table: "board_findings_posted", privileges: Object.freeze(["SELECT", "INSERT"]),             since: "087" }),
    // …and reads the proposal queue it posts from (review pass 2: through the
    // server group it also took UPDATE on ob1_agent_keys, for one SELECT).
    Object.freeze({ table: "supersession_proposals", privileges: Object.freeze(["SELECT"]),                     since: "029" }),
    // The thought's own import as a verified upstream entry (190, SMD-3895 PR
    // 2): ingest-structure.ts keeps it after the source row
    // (record_import_upstream), closing any writer's that no longer matches,
    // the backfill's included. Soft: without it the entry is
    // not written, under a savepoint, and the structure stands.
    Object.freeze({ table: "thought_upstreams", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]),     since: "190" }),
  ]),
  // The opt-in query log (034, SMD-1295): the server writes one row per search
  // and one per follow-up touch, but ONLY when OB1_QUERY_LOG=on. INSERT is all
  // the server does; prune_query_log runs as the owner. Granted so a self-hosted
  // role can turn the flag on and have it work — but off by default and not read
  // by preflight (it cannot see a server env flag), so unlike the capture set a
  // role missing this INSERT is not refused, only reported by the `query log`
  // check as "log off; grant needed if you enable it".
  querylog: Object.freeze([
    Object.freeze({ table: "query_log", privileges: Object.freeze(["INSERT"]), since: "034" }),
  ]),
  // The durable async job registry (069, SMD-2318): the server writes a row per
  // long-running job as the in-memory registry moves it along (INSERT on start,
  // UPDATE on each state change, SELECT for the poll's read-back), and the owner
  // or a scheduler prunes terminal rows with prune_jobs (DELETE). Like the query
  // log, the surface degrades without it — no durable store means the async job
  // handles fall back to the in-memory registry (SMD-2273), so a role missing
  // this grant is not refused, only less durable. The dogfood server connects as
  // owner and is unaffected.
  jobs: Object.freeze([
    Object.freeze({ table: "jobs", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "069" }),
  ]),
  // The page store (064, SMD-1812): a page is a thought (its id, its render as
  // the content — written through the capture group's functions, so a role
  // that writes pages holds `capture` too), and the sections, their pending
  // drafts and their revisions are these three tables, written only through
  // upsert_page, write_page_section, accept_page_section and
  // release_page_section, reject_page_section, lock_page_section, delete_page_section
  // (SECURITY INVOKER, PUBLIC's EXECUTE as every core function but 118's release, 144's two and 166's two). No DELETE
  // on pages (a page goes with its thought's delete, the capture group's) or
  // on the revisions (they go with their section's cascade, which runs as the
  // tables' owner); DELETE on page_sections, since delete_page_section deletes
  // the row as the caller. The revisions take INSERT alone, and a trigger
  // refuses UPDATE, a DELETE while the section stands, and TRUNCATE, for the
  // owner too. The identity column needs no sequence grant (test-schema [59]
  // measures it).
  pages: Object.freeze([
    Object.freeze({ table: "pages",                  privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "064" }),
    Object.freeze({ table: "page_sections",          privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "064" }),
    Object.freeze({ table: "page_section_revisions", privileges: Object.freeze(["SELECT", "INSERT"]),           since: "064" }),
  ]),
  // Work claims (115, SMD-3597): who holds a ticket, or one piece of it, under
  // a lease. Written only through claim_work, renew_work_claim and
  // release_work_claim (SECURITY INVOKER, PUBLIC's EXECUTE), read through
  // list_work_claims. No DELETE: an ended claim stays as history. The holder's
  // kind is read from ob1_agents, the capture group's SELECT. Soft: a role
  // without it is refused the claim calls, naming the table, and every read's
  // claimed label (SMD-3599) says its claims could not be read; nothing else.
  // The per-holder cap (140, SMD-3606): claim_work reads work_claim_cap_settings
  // on every new claim (SELECT), and set_work_claim_cap writes it (INSERT,
  // UPDATE), the trigger holding the write to an operator key by its agent id —
  // as the priority group holds priority_weight_settings (132).
  // Whose move a claim is (158, SMD-4596): set_work_claim_waiting adds a stamp
  // to work_claim_waits (INSERT) and ob1_work_claim_waiting reads the newest
  // (SELECT). No UPDATE or DELETE: a stamp is history, and the trigger refuses
  // both for the owner too.
  // Ticket approvals (174, SMD-5000): approve_ticket adds an approval and closes
  // the decider's open one (INSERT, UPDATE: the trigger refuses any change but
  // a window's close), withdraw_ticket_approval closes them (UPDATE), and
  // ticket_approvals reads them (SELECT). approval_deciders is SELECT alone, so
  // no server role can name a decider: declare_approval_decider is the
  // operator's, by psql. The copy is read from thought_sources and a key's
  // revocation from ob1_agent_keys, the server group's SELECTs.
  // Ticket text provenance (176, SMD-5001): record_ticket_text adds a record
  // and closes the writer's open one of the same text (INSERT, UPDATE: the
  // trigger refuses any change but a window's close), withdraw_ticket_text
  // closes one (UPDATE), and ticket_text_provenance, approve_ticket and
  // ticket_approvals read them (SELECT). A cited thought's trust is read from
  // thoughts, the server group's SELECT.
  claims: Object.freeze([
    Object.freeze({ table: "work_claims", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "115" }),
    Object.freeze({ table: "work_claim_cap_settings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "140" }),
    Object.freeze({ table: "work_claim_waits", privileges: Object.freeze(["SELECT", "INSERT"]), since: "158" }),
    Object.freeze({ table: "ticket_approvals", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "174" }),
    Object.freeze({ table: "approval_deciders", privileges: Object.freeze(["SELECT"]), since: "174" }),
    Object.freeze({ table: "ticket_text_provenance", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "176" }),
  ]),
  // A closed ticket's claims (118, SMD-3600): board-sync's role ends every
  // unreleased claim on a ticket the brain records as settled, through
  // release_closed_ticket_claims — a core function whose EXECUTE is not
  // PUBLIC's. It reads ob1_ticket_head, thoughts and ob1_agents, the capture
  // group's SELECTs. Soft: board-sync without it says so once per run and the
  // claims stay until their holders release them.
  closedclaims: Object.freeze([
    Object.freeze({ function: "release_closed_ticket_claims(text, boolean, jsonb)", privileges: Object.freeze(["EXECUTE"]), since: "118" }),
    Object.freeze({ table: "work_claims", privileges: Object.freeze(["SELECT", "UPDATE"]), since: "118" }),
  ]),
  // Priority assertions (116, SMD-3663): who said an item matters, how much,
  // by when. Written only through assert_priority and clear_priority
  // (SECURITY INVOKER, PUBLIC's EXECUTE), read through priority_of and
  // priority_history. No DELETE on the assertions: a trigger refuses it and
  // every UPDATE but closing a window. The projection is replaced and
  // removed. priority_sources is SELECT alone, so no server role can
  // declare a source: declare_priority_source is the operator's, as
  // set_agent_kind. SELECT on ob1_entities too, which only the extraction
  // group grants otherwise: assert_priority checks an entity exists. (A
  // thought and a ticket's head are the capture group's.) SELECT on
  // open_items and open_item_events since 117: assert_priority checks an
  // open item exists, and whether a capture-only key opened it. Since 132
  // (SMD-4193 PR 2), the operator's weights: every effective priority reads
  // the standing row of priority_weight_settings, and set_priority_weights
  // ends it and writes the next (INSERT and UPDATE; its trigger refuses a
  // DELETE, and the function admits an operator key alone). SELECT on
  // thought_sources since 133 (SMD-4127): a ticket and its own rows are one
  // item to the writers and the reads, so every call on a thought or a ticket
  // asks which ticket's row a thought is; 133 grants it to the roles holding
  // the group already. Since 142 (SMD-3671), priority_findings: the review's
  // scan writes, moots and prunes findings and an operator's decision updates one;
  // 142 grants it to the roles holding the group already. Soft: a role without the group is refused the
  // priority calls, naming the table, and nothing else.
  priority: Object.freeze([
    Object.freeze({ table: "priority_assertions", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "116" }),
    Object.freeze({ table: "priority_current",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "116" }),
    Object.freeze({ table: "priority_sources",    privileges: Object.freeze(["SELECT"]), since: "116" }),
    Object.freeze({ table: "priority_weight_settings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "132" }),
    // The priority review's findings (142, SMD-3671): the scan writes and moots them, an operator's decision updates one.
    Object.freeze({ table: "priority_findings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "142" }),
    Object.freeze({ table: "ob1_entities",        privileges: Object.freeze(["SELECT"]), since: "016" }),
    Object.freeze({ table: "open_items",          privileges: Object.freeze(["SELECT"]), since: "117" }),
    Object.freeze({ table: "open_item_events",    privileges: Object.freeze(["SELECT"]), since: "117" }),
    Object.freeze({ table: "thought_sources",     privileges: Object.freeze(["SELECT"]), since: "053" }),
  ]),
  // Open items (117, SMD-3665): a to-do, a commitment or a plugin's task, its
  // status and its history. Written only through open_item, update_item,
  // set_item_status, propose_item_close and decide_item_close (SECURITY
  // INVOKER, PUBLIC's EXECUTE), read through open_item_history. No UPDATE or
  // DELETE on the events: a trigger refuses them. The projection is replaced,
  // and a rebuild removes a row no event made. A proposal is updated only to
  // be decided, once. A thought's existence and capturer are the capture
  // group's. Soft: a role without the group is refused the item calls,
  // naming the table, and nothing else.
  items: Object.freeze([
    Object.freeze({ table: "open_item_events",          privileges: Object.freeze(["SELECT", "INSERT"]), since: "117" }),
    Object.freeze({ table: "open_items",                privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "117" }),
    Object.freeze({ table: "open_item_close_proposals", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "117" }),
  ]),
  // Deliverables (134, SMD-1715): a unit of agent output tied to a spec, with a
  // checkpoint and a status. Written only through record_deliverable and
  // verify_deliverable (SECURITY INVOKER, PUBLIC's EXECUTE), read through
  // deliverable_history. No UPDATE or DELETE on the events: a trigger refuses
  // them. The `deliverable` facet is their projection, written and replaced,
  // so INSERT on thought_facets, which only the structure group grants
  // otherwise; Postgres grants it per table, so a role holding this group
  // writes any facet kind, as one holding structure does. A thought's
  // existence, its KEY SHARE locks and its author (thought_audit) are the
  // capture group's SELECT and UPDATE. Soft: a role without the group is
  // refused the deliverable calls, naming the table, and nothing else.
  deliverables: Object.freeze([
    Object.freeze({ table: "deliverable_events", privileges: Object.freeze(["SELECT", "INSERT"]), since: "134" }),
    // The trigger draws each event's seq under the deliverable's lock, by nextval, which an identity's implicit draw
    // does not need (review pass 2).
    Object.freeze({ sequence: "deliverable_events_seq_seq", privileges: Object.freeze(["USAGE"]), since: "134" }),
    Object.freeze({ table: "thought_facets",     privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "042" }),
    // 153 (SMD-3887) carries SELECT on the subject-key repository to every role reading or writing thought_facets, this
    // group's among them, so a role provisioned from this list holds what one carried at the upgrade does (review pass 2).
    // Its INSERT and UPDATE are the structure group's alone: a deliverables writer never sets the repository.
    Object.freeze({ table: "subject_repo_settings", privileges: Object.freeze(["SELECT"]), since: "153" }),
  ]),
  // Support records (173, SMD-3896): what a derived thought rests on, how each
  // source bears on it and which sets of them suffice. Written through
  // record_support, read through support_of, support_dependents and the
  // thought_support_entries view (SECURITY INVOKER, PUBLIC's EXECUTE). The
  // record is a `support` facet, closed, written and named when a new one
  // replaces it: SELECT, INSERT and UPDATE on thought_facets, the INSERT only
  // the structure and deliverables groups grant otherwise (Postgres grants it
  // per table, so a role holding this group writes any facet kind, as one
  // holding either of those does). The read's states: SELECT on
  // ob1_superseded_by and thought_forgotten, which the capture group holds too,
  // listed so the group stands beside capture or not. A view needs its own
  // SELECT. A thought's existence and its KEY SHARE locks are the capture
  // group's. The server calls these since SMD-3896 PR 2 (the `support`
  // argument, thought_support and thought_dependents), and preflight's
  // `support` row checks the group. Soft: a role holding capture without it
  // (and neither structure nor deliverables, whose INSERT covers the record's
  // write) fails update_thought's support alone, naming the table; a capture's
  // or an edit's record is not written, the thought standing (its reply's
  // support UNAVAILABLE); nothing else fails, the two reads answering, as
  // capture holds every table they read. The db/ writers of SMD-3896 PR 3:
  // board-sync's and the importer's roles hold structure, so they need it not;
  // bio-profile's role does, unless it holds structure or deliverables.
  support: Object.freeze([
    Object.freeze({ table: "thought_facets",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "042" }),
    // 153 (SMD-3887) carries SELECT on the subject-key repository to every role reading or writing thought_facets.
    Object.freeze({ table: "subject_repo_settings", privileges: Object.freeze(["SELECT"]), since: "153" }),
    Object.freeze({ table: "ob1_superseded_by", privileges: Object.freeze(["SELECT"]), since: "068" }),
    Object.freeze({ table: "thought_forgotten", privileges: Object.freeze(["SELECT"]), since: "139" }),
    Object.freeze({ view: "thought_support_entries", privileges: Object.freeze(["SELECT"]), since: "173" }),
    // Upstream entries (190, SMD-3895 PR 2): written by capture_thought's and
    // update_thought's `upstreams` after the thought, closed by the next set or
    // withdraw_upstream, read by thought_upstreams; every read's `moved` mark
    // reads the thought's own source row. Soft as the record: without it the entries are
    // not written (the reply's upstreams UNAVAILABLE), the thought standing.
    Object.freeze({ table: "thought_upstreams", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE"]), since: "190" }),
    Object.freeze({ table: "thought_sources",   privileges: Object.freeze(["SELECT"]), since: "053" }),
  ]),
  // Coordinator runs (180, SMD-5500): the REST core's alone. It opens and
  // closes each run (coordinator_runs), keeps an open run's input and its
  // handle (coordinator_run_inputs), and deletes closed runs past retention
  // through prune_coordinator_runs (SECURITY INVOKER, PUBLIC's EXECUTE): the
  // four DML verbs on both. No other group grants either table, so no other
  // role reads a run's input. A plain `--grant` leaves this group out
  // (NAMED_ONLY_GRANT_GROUPS): the REST core's role is granted it by
  // `--groups … ,runs`. Nothing is carried to a role granted before 180: the
  // REST core uses them only for runs (SMD-5501), and nothing opens a run
  // outside the suites until SMD-5503. Preflight's `runs` row names the group
  // where a run or coordinate key is listed and the role lacks it; a REST
  // core whose role lacks what a close needs sweeps nothing, and says so once
  // (SMD-5501 PR 2). The identity `seq` needs no sequence grant.
  runs: Object.freeze([
    Object.freeze({ table: "coordinator_runs",       privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "180" }),
    Object.freeze({ table: "coordinator_run_inputs", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "180" }),
  ]),
  // The community schemas under schemas/ (SMD-1796), applied by hand beside the
  // migrations. Upstream's files granted these to Supabase's `service_role`
  // (and enabled RLS with a policy for it) — a role that does not exist on plain
  // Postgres, so the first GRANT stopped each file there. Those statements are
  // gone from the files; this group is what replaces them, so the one grant
  // path knows the community tables too. `since` names the file, not a
  // migration. The privileges are the ones upstream gave its service role
  // (GRANT ALL read as the four DML verbs; append-only tables keep SELECT,
  // INSERT), plus the two things Supabase's default privileges hid: a
  // BIGSERIAL column needs USAGE on its sequence (an identity column does not —
  // test-schema [40] measures both), and a function REVOKEd FROM PUBLIC needs
  // an EXECUTE. Functions upstream left executable by PUBLIC are not listed:
  // EXECUTE is PUBLIC's by default. thought-work-claims adds nothing a grant
  // could cover (015 already created what it creates); thought-audit's table is
  // 008's, listed here for the SELECT upstream gave beside `capture`'s INSERT.
  // Presence is per object, not per file: the two rows whose tables a
  // migration also creates (thought_audit, thought_entities) are therefore
  // issued on every migrated brain, community schema applied or not — so the
  // audit row adds only the SELECT upstream gave (the operator reading its own
  // audit log; nothing under schemas/ reads the table — the first review pass
  // caught the claim that author-session-id's readers do: they read `thoughts`),
  // and the mention row is kept to exactly what `extraction` already grants, so
  // the merge widens nothing. A `view` row is a SELECT on a view: GRANT and
  // to_regclass take a view as a table, but DROP TABLE does not, so it is its
  // own kind and grantedTables() leaves it out (test-support's drop list).
  community: Object.freeze([
    // schemas/thought-audit (008's table, and author-session-id.sql's view over `thoughts` — a view needs its own SELECT)
    Object.freeze({ table: "thought_audit", privileges: Object.freeze(["SELECT", "INSERT"]), since: "schemas/thought-audit" }),
    Object.freeze({ view: "thought_provenance", privileges: Object.freeze(["SELECT"]), since: "schemas/thought-audit" }),
    // schemas/per-agent-identity (the SECURITY DEFINER lookup is REVOKEd FROM PUBLIC)
    Object.freeze({ table: "openbrain_agents",  privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/per-agent-identity" }),
    Object.freeze({ table: "agent_memory_keys", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/per-agent-identity" }),
    Object.freeze({ function: "lookup_agent_memory_key(text)", privileges: Object.freeze(["EXECUTE"]), since: "schemas/per-agent-identity" }),
    // schemas/entity-extraction (upstream's `entities`/`edges`, not 016's ob1_* tables; three bigserial ids;
    // `thought_entities` is the one name the two share — on a migrated brain the file's IF NOT EXISTS
    // leaves 016's table, so this row is `extraction`'s privileges exactly — a row issued on every
    // migrated brain must not widen what 016's own group grants; since SMD-2216 gave `extraction` UPDATE,
    // that is also upstream's GRANT ALL)
    Object.freeze({ table: "entities",                privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ table: "edges",                   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ table: "thought_entities",        privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ table: "entity_extraction_queue", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ table: "consolidation_log",       privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/entity-extraction" }),
    Object.freeze({ sequence: "entities_id_seq",          privileges: Object.freeze(["USAGE", "SELECT"]), since: "schemas/entity-extraction" }),
    Object.freeze({ sequence: "edges_id_seq",             privileges: Object.freeze(["USAGE", "SELECT"]), since: "schemas/entity-extraction" }),
    Object.freeze({ sequence: "consolidation_log_id_seq", privileges: Object.freeze(["USAGE", "SELECT"]), since: "schemas/entity-extraction" }),
    // schemas/typed-reasoning-edges (bigserial id; the upsert RPC is REVOKEd FROM PUBLIC)
    Object.freeze({ table: "thought_edges", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/typed-reasoning-edges" }),
    Object.freeze({ sequence: "thought_edges_id_seq", privileges: Object.freeze(["USAGE", "SELECT"]), since: "schemas/typed-reasoning-edges" }),
    Object.freeze({ function: "thought_edges_upsert(uuid, uuid, text, numeric, integer, text, timestamptz, timestamptz, jsonb)", privileges: Object.freeze(["EXECUTE"]), since: "schemas/typed-reasoning-edges" }),
    // schemas/crm-person-tiers
    Object.freeze({ table: "crm_persons",         privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/crm-person-tiers" }),
    Object.freeze({ table: "crm_person_mentions", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/crm-person-tiers" }),
    // schemas/readwise-books (upstream granted the table nothing — its integration wrote it through Supabase's default privileges)
    Object.freeze({ table: "readwise_books", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "schemas/readwise-books" }),
    // schemas/provenance-chains and its two merges retired with their recipe: migration 025 owns derivation (SMD-2142).
  ]),
  // The recipe SQL files a brain applies as a schema — five files creating
  // tables or views, applied by hand as each README says (SMD-1810; the list
  // is test-support's CONTRIB_SCHEMA_FILES). Upstream granted most of these
  // TO service_role (lint-sweep's views nothing) and ENABLEd RLS on most with
  // policies on auth.uid(); all cut. No function is REVOKEd FROM PUBLIC (none
  // is SECURITY DEFINER, and there is no PostgREST here to expose one), so
  // EXECUTE stays PUBLIC's and no function row is needed. ob-graph,
  // repo-learning-coach and work-operating-model-activation retired (SMD-2920,
  // SMD-2923); adaptive-capture-classification's four tables went with its
  // move to the adaptive-capture plugin, whose tables are its own (SMD-3320).
  // Every id is a uuid or text: no sequence rows. The privileges are
  // upstream's own for its roles.
  recipes: Object.freeze([
    // recipes/brain-health-monitoring/ops-views.sql (seven views; the last two exist only where schemas/entity-extraction is applied, and are skipped until then; the ingestion summary retired with schemas/smart-ingest, SMD-2690)
    Object.freeze({ view: "ops_source_volume_24h",       privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_recent_thoughts",         privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_enrichment_gaps",         privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_type_distribution",       privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_sensitivity_distribution", privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_stalled_entity_queue",    privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    Object.freeze({ view: "ops_graph_coverage",          privileges: Object.freeze(["SELECT"]), since: "recipes/brain-health-monitoring" }),
    // recipes/chatgpt-conversation-import (user_id a plain nullable uuid now; upstream's referenced auth.users)
    Object.freeze({ table: "chatgpt_conversations", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/chatgpt-conversation-import" }),
    // recipes/life-engine
    Object.freeze({ table: "life_engine_habits",    privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_habit_log", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_checkins",  privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_briefings", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_evolution", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    Object.freeze({ table: "life_engine_state",     privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/life-engine" }),
    // recipes/lint-sweep/views.sql (seven read-only views over thoughts; the last two are guarded — on content_fingerprint and thought_entities, both the migrations' — so all seven exist on a migrated brain)
    Object.freeze({ view: "lint_orphans_by_tag",           privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_over_tagged",              privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_empty_content",            privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_very_long",                privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_low_signal",               privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_exact_duplicates",         privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    Object.freeze({ view: "lint_high_importance_isolated", privileges: Object.freeze(["SELECT"]), since: "recipes/lint-sweep" }),
    // recipes/world-model-diagnostic-activation/schema-v2-draft.sql (a draft its README's V1 does not apply; listed so applying it is one --grant away)
    Object.freeze({ table: "world_model_assessments",   privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/world-model-diagnostic-activation" }),
    Object.freeze({ table: "world_model_boundary_flows", privileges: Object.freeze(["SELECT", "INSERT", "UPDATE", "DELETE"]), since: "recipes/world-model-diagnostic-activation" }),
  ]),
});

/** The advisory lock (`pg_advisory_xact_lock(hashtext(GRANT_LOCK))`) every `migrate.ts --grant` and `db/login-role.ts` take, so two at once in one database queue rather than deadlock or collide on "tuple concurrently updated" over the same catalog rows (SMD-2289). */
export const GRANT_LOCK = "ob1:grants";

/** The order groups are issued and documented in; a plain `migrate.ts --grant <role>` issues them all but NAMED_ONLY_GRANT_GROUPS. */
export const ROLE_GRANT_GROUPS = Object.freeze(["capture", "server", "worker", "extraction", "structure", "querylog", "jobs", "pages", "claims", "closedclaims", "priority", "items", "deliverables", "support", "runs", "community", "recipes"]);
/**
 * Groups a plain `migrate.ts --grant <role>` leaves out, issued only when
 * `--groups` names them. `runs` (180, SMD-5500) holds a run's input (brain
 * content) and a bearer run id, which only the REST core's role may read: the
 * repo tells operators to grant every other role with a plain `--grant`, so
 * the plain grant must not carry it (SMD-5500 review pass 1).
 */
export const NAMED_ONLY_GRANT_GROUPS = Object.freeze(["runs"]);
/** The groups a plain `migrate.ts --grant <role>` issues: ROLE_GRANT_GROUPS, in order, less NAMED_ONLY_GRANT_GROUPS. */
export const PLAIN_GRANT_GROUPS = Object.freeze(ROLE_GRANT_GROUPS.filter((g) => !NAMED_ONLY_GRANT_GROUPS.includes(g)));
/**
 * Groups a release removed, each with why: `migrate.ts --groups` refuses one by
 * name rather than as an unknown word. `sleep` was the sleep scheduler's read
 * of query_log (SMD-2678), retired in 2.0.0 with the search's wake (SMD-3315).
 * `extensions` granted the tables of the learning path's extension schemas,
 * retired in 2.0.0 when the six became plugins (SMD-2311).
 */
export const RETIRED_GRANT_GROUPS = Object.freeze({
  sleep: "retired in 2.0.0: a search no longer wakes the sleep scheduler, which reads no query_log (SMD-3315)",
  extensions: "retired in 2.0.0: the six extensions are plugins, each with its tables in its own schema under its own role, which --grant never touches (SMD-2311)",
});

/**
 * The (table, privilege) pairs the core capture/edit/search path needs
 * unconditionally — preflight's `write privileges` refusal set. Flattened from
 * ROLE_GRANTS.capture so the check and the docs cannot disagree.
 */
export const CAPTURE_WRITES = Object.freeze(
  ROLE_GRANTS.capture.flatMap((g) =>
    g.privileges.map((p) => Object.freeze({ table: g.table, privilege: p, since: g.since }))),
);

/**
 * The (table, privilege) pairs 016's entity-extraction enqueue trigger adds to
 * the capture path — but only while `ob1_config.entity_extraction_key` is set.
 * That trigger fires `AFTER INSERT OR UPDATE OF content ON thoughts`, runs as the
 * calling role (SECURITY INVOKER), and upserts a `thought_work_claims` row
 * (`INSERT … ON CONFLICT DO UPDATE`, which reads the conflict and sets seven
 * columns) — so once extraction is enabled, every capture and content-edit
 * needs SELECT, INSERT and UPDATE there, even for a role that never runs a
 * worker (SMD-3306 PR 5, review pass 2: INSERT and UPDATE alone were
 * refused). 113's subject-pool trigger (SMD-3306) adds the same pairs while
 * `ob1_config.subject_pool_key` names a pool. Preflight folds these into the
 * `write privileges` check exactly while either key is set; a brain that sets
 * neither never needs them. `thought_work_claims` is 015's; the requirement is
 * 016's trigger and 113's.
 */
export const EXTRACTION_TRIGGER_WRITES = Object.freeze([
  Object.freeze({ table: "thought_work_claims", privilege: "SELECT", since: "016" }),
  Object.freeze({ table: "thought_work_claims", privilege: "INSERT", since: "016" }),
  Object.freeze({ table: "thought_work_claims", privilege: "UPDATE", since: "016" }),
]);

/**
 * A ROLE_GRANTS row's object: the one of `table`, `view`, `sequence` or
 * `function` it names, with its kind. A function is named with its argument
 * types, as GRANT and to_regprocedure take it (SMD-1796).
 */
export function grantObjectOf(row) {
  if (row.table) return { kind: "table", name: row.table };
  if (row.view) return { kind: "view", name: row.view };
  if (row.sequence) return { kind: "sequence", name: row.sequence };
  if (row.function) return { kind: "function", name: row.function };
  throw new Error(`ROLE_GRANTS row names no table, view, sequence or function: ${JSON.stringify(row)}`);
}
/** Every object named across the given groups (default: all), in group/list order, de-duplicated by name: [{ kind, name }]. */
export function grantedObjects(groups = ROLE_GRANT_GROUPS) {
  const seen = new Set();
  const out = [];
  for (const g of groups) for (const row of ROLE_GRANTS[g] ?? []) { const o = grantObjectOf(row); if (!seen.has(o.name)) { seen.add(o.name); out.push(o); } }
  return out;
}
/**
 * Every ROLE_GRANTS row, in group/list order, NOT de-duplicated:
 * `{ group, kind, name, privileges }`. Where grantedObjects() merges by name to
 * answer "is this object documented at all", this keeps an object's rows apart,
 * because db/README.md documents privileges per group and an object can appear
 * in more than one with a different set (`ob1_config`: SELECT in `server`,
 * SELECT/INSERT/UPDATE in `worker`; `thought_audit`: SELECT and INSERT in
 * `capture` and `community`, SELECT alone in `server`). check-consistency's
 * privilege comparison reads it (SMD-1471).
 */
export function grantRows(groups = ROLE_GRANT_GROUPS) {
  const out = [];
  for (const g of groups) for (const row of ROLE_GRANTS[g] ?? []) {
    const o = grantObjectOf(row);
    out.push({ group: g, kind: o.kind, name: o.name, privileges: [...row.privileges] });
  }
  return out;
}
/** Every table named across the given groups (default: all), in group/list order, de-duplicated. */
export function grantedTables(groups = ROLE_GRANT_GROUPS) {
  return grantedObjects(groups).filter((o) => o.kind === "table").map((o) => o.name);
}
/** Every view named across the given groups (default: all), in order, de-duplicated. */
export function grantedViews(groups = ROLE_GRANT_GROUPS) {
  return grantedObjects(groups).filter((o) => o.kind === "view").map((o) => o.name);
}
/** Every sequence named across the given groups (default: all), in order, de-duplicated. */
export function grantedSequences(groups = ROLE_GRANT_GROUPS) {
  return grantedObjects(groups).filter((o) => o.kind === "sequence").map((o) => o.name);
}
/** Every function (with argument types) named across the given groups (default: all), in order, de-duplicated. */
export function grantedFunctions(groups = ROLE_GRANT_GROUPS) {
  return grantedObjects(groups).filter((o) => o.kind === "function").map((o) => o.name);
}
/**
 * One statement telling which of `objects` (grantedObjects()' shape) exist in
 * `public`, as rows { kind, name, present } in the order given — tables and
 * sequences through to_regclass, functions through to_regprocedure (which takes
 * the argument types as the row spells them). The same text runs under Bun's
 * SQL (`migrate.ts --grant`) and test-schema [40]'s brain, so the two cannot
 * disagree on what "present" means. Names are ROLE_GRANTS' own literals,
 * quoted as SQL strings all the same.
 */
export function grantPresenceSql(objects) {
  const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
  if (objects.length === 0) return `SELECT NULL::text AS kind, NULL::text AS name, false AS present WHERE false`;
  const values = objects.map((o, i) => `(${i}, ${lit(o.kind)}, ${lit(o.name)})`).join(", ");
  return `SELECT kind, name,
       CASE WHEN kind = 'function' THEN to_regprocedure('public.' || name) IS NOT NULL
            ELSE to_regclass('public.' || name) IS NOT NULL END AS present
  FROM (VALUES ${values}) AS v(ord, kind, name) ORDER BY ord`;
}
/**
 * GRANT statements giving `role` exactly the privileges the given groups need
 * (default: ROLE_GRANT_GROUPS, every group; a plain `migrate.ts --grant`
 * passes PLAIN_GRANT_GROUPS, which leaves out NAMED_ONLY_GRANT_GROUPS).
 * Pass `present` (a Set of object names that exist — tables, views, sequences
 * and functions alike, the names as the rows spell them) to skip what a
 * partially-migrated database or an unapplied community schema lacks; omit it to emit everything. The role is
 * quoted; the schema USAGE grant is the caller's to add (a schema, not a
 * table). One GRANT per object, its privileges combined, in group/list order.
 */
export function grantStatements(role, { groups = ROLE_GRANT_GROUPS, present = null } = {}) {
  const ident = quoteIdent(role);
  const out = [];
  for (const { kind, name, privileges } of mergedGrants(groups, present)) {
    const privs = privileges.join(", ");
    // A view is granted as a table is (GRANT takes either without a keyword); a
    // sequence's name is a plain identifier; a function's carries its argument
    // list, which GRANT ... ON FUNCTION takes as written.
    out.push(kind === "table" || kind === "view" ? `GRANT ${privs} ON ${name} TO ${ident};` : `GRANT ${privs} ON ${kind.toUpperCase()} ${name} TO ${ident};`);
  }
  return out;
}
/**
 * The groups' rows merged per object — [{ kind, name, privileges }] in
 * group/list order, privileges in a stable order. An object can appear in
 * more than one group with different privileges (ob1_config: SELECT in
 * `server`, SELECT/INSERT/UPDATE in `worker`; thought_audit: SELECT and INSERT
 * in `capture`, SELECT in `server`), so the role gets one GRANT combining
 * them. `present` (object names) drops what a database lacks. Shared by
 * grantStatements and grantVerifySql so what is granted and what is checked
 * are one list (SMD-1796, third review pass).
 */
export function mergedGrants(groups = ROLE_GRANT_GROUPS, present = null) {
  const ORDER = ["USAGE", "SELECT", "INSERT", "UPDATE", "DELETE", "EXECUTE"];
  const byName = new Map();
  for (const g of groups) {
    for (const row of ROLE_GRANTS[g] ?? []) {
      const o = grantObjectOf(row);
      if (present && !present.has(o.name)) continue;
      const entry = byName.get(o.name) ?? { kind: o.kind, set: new Set() };
      for (const p of row.privileges) entry.set.add(p);
      byName.set(o.name, entry);
    }
  }
  return [...byName].map(([name, { kind, set }]) => ({ kind, name, privileges: ORDER.filter((p) => set.has(p)) }));
}
/**
 * One statement asking whether `role` now holds every privilege in `merged`
 * (mergedGrants()' shape), plus USAGE on schema public: rows { kind, name,
 * privilege, held } in order. Why it exists: a GRANT issued by a role that
 * holds the privilege itself but not WITH GRANT OPTION — the server's own
 * role, say, set up by an earlier --grant and now used to grant a worker —
 * does not fail; Postgres answers `WARNING: no privileges were granted` and
 * the statement succeeds having done nothing, a notice the driver does not
 * surface. Only a grantor with no privilege at all gets 42501. So `--grant`
 * runs this after its GRANTs, in the same transaction, and rolls back naming
 * what was not granted (SMD-1796, third review pass — measured in PGlite: a
 * role with SELECT alone "grants" INSERT to another and has_table_privilege
 * says false). has_table_privilege takes a view as a table; a function is
 * named with its argument types, as the row spells them.
 */
export function grantVerifySql(role, merged) {
  const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const rows = [{ kind: "schema", name: "public", privilege: "USAGE" }];
  for (const { kind, name, privileges } of merged) for (const privilege of privileges) rows.push({ kind, name, privilege });
  const values = rows.map((r, i) => `(${i}, ${lit(r.kind)}, ${lit(r.name)}, ${lit(r.privilege)})`).join(", ");
  return `SELECT kind, name, privilege,
       CASE kind
         WHEN 'schema'   THEN has_schema_privilege(${lit(role)}, name, privilege)
         WHEN 'sequence' THEN has_sequence_privilege(${lit(role)}, 'public.' || name, privilege)
         WHEN 'function' THEN has_function_privilege(${lit(role)}, 'public.' || name, privilege)
         ELSE                 has_table_privilege(${lit(role)}, 'public.' || name, privilege)
       END AS held
  FROM (VALUES ${values}) AS v(ord, kind, name, privilege) ORDER BY ord`;
}
