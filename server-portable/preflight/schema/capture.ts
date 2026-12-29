/**
 * preflight/schema/capture.ts — the vector type, the capture path's functions and privileges, and the fingerprint
 * backfill (SMD-4720): rows of preflight's direct-connection block, moved from preflight.ts. index.ts's run() calls
 * the areas in order over one connection inside preflight.ts's try, so a throw here lands in its catch: the first of
 * DIRECT_CHECKS not yet reported warns with the error, and each later one is skipped as not reached.
 */

import { REAPPLY_COMMAND } from "../../../db/plan-config.mjs";
import { pathFix, quoteIdent, searchPathSchemas } from "../../search-path.ts";
import { readDatabaseFacts } from "../../brain-info.ts";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import { APPLY_061, APPLY_073, REAPPLY, keyRuleHolds } from "./shared.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["vector extension", "atomic capture", "write privileges", "fingerprint backfill"];

/**
 * The "then apply" sentences below are chained, each a sentence with no
 * closing period, and the chain ends once with IN_ORDER (ledgerRemedy):
 * `migrate.ts --reapply` runs every file in order and is the remedy that
 * cannot get this wrong.
 */
const IN_ORDER = " (bun migrate.ts --reapply runs every file in order).";

/**
 * 046 also holds the audit trigger and the refusal trigger (SMD-2115): 046
 * applied by hand alone puts their 046 bodies back — no payload in the
 * capture event, no payload arm in the amendment gate — so every remedy that
 * names 046 names 055 and 060 after it (cold read, SMD-2115's first review
 * pass). 060 last defines the audit trigger; the refusal trigger's last
 * definer is 139 (THEN_139), and 046's upsert_thought and update_thought
 * are 080's and 148's (THEN_073), each named after these: 073's files
 * where 073 stands and the ledger lets a hand apply pass its guard, 139's
 * and 144's where the schema holds what each made (ledgerRemedy). Before
 * SMD-5098 this sentence said 055 last defined the refusal trigger and named
 * nothing after 060, so a remedy followed by hand put back a gate that
 * refuses every forget.
 */
const THEN_055 = " Then apply db/migrations/055_capture_event_payload.sql and db/migrations/060_append_then_project.sql — 055 puts the payload arm in the amendment gate and 060 last defines the audit trigger, which 046 also holds, so 046 alone puts back a trigger that records no payload and a gate with no payload arm";

/**
 * 055 also holds the audit trigger, which 060 last defines (SMD-2116): 055
 * applied by hand alone puts its row-first body back — no check under
 * ob1.projecting — so every remedy that names 055 names 060 after it. 055
 * holds the refusal trigger and 073's three stamp functions too, so 073's
 * files and then 139 and 144 follow, as after 046 (SMD-5098).
 */
const THEN_060 = " Then apply db/migrations/060_append_then_project.sql — it last defines the audit trigger 055 also holds, so 055 alone puts its 055 body back";

/**
 * 060 and 061 also hold the write functions, which 148 (update_thought, on
 * 099's and 088's body and so 073's) and 080 (upsert_thought) last define (SMD-1724,
 * SMD-2539, SMD-2744, SMD-3045, SMD-2298): either applied by hand alone puts its bodies
 * back, which stamp no declared trust on the row — so every remedy that names
 * 060 or 061 names 073, 080 and 148 after it, and so does every remedy that
 * names 046 or 055, which name 060, where 073 stands (SMD-5098).
 */
const THEN_073 = " Then apply db/migrations/073_thought_trust_on_the_row.sql, db/migrations/080_recapture_keep.sql and db/migrations/148_update_thought_settles_tags.sql — 148 last defines update_thought (on 099's and 088's body, and so 073's) and 080 upsert_thought, which 060 and 061 also hold, so one of them applied alone puts its bodies back, which stamp no declared trust";

/**
 * After 055, and after 060 while the gate is behind, the same files and one
 * reason more: 073 last defines ob1_actor_stamp, ob1_actor_stamp_kept and
 * ob1_stamp_actor, which 055 also holds with bodies that write no trust
 * (SMD-1724, SMD-5098).
 */
const THEN_073_AFTER_055 = `${THEN_073}; and 073 last defines the three stamp functions 055 also holds, so 055 alone puts back stamps that write no trust`;

/**
 * 139 last defines the refusal trigger (SMD-1723): 055's body with a third
 * named amendment, the redact arm, under which forget_thought redacts a
 * forgotten thought's audit rows. 008, 046 and 055 also hold it, and any of
 * them applied by hand alone puts back a gate that refuses that UPDATE — so
 * every forget fails, in one transaction, until 139 is applied again. 139
 * holds forget_thought and ob1_forgetting too, which 144 last defines: the
 * first as a SECURITY DEFINER wrapper over 139's body (SMD-1723 PR 2), the
 * second with a cast that cannot raise, where 139's raised 22P02 on an empty
 * setting in every guard that asks (review pass 1). 139 alone puts back a
 * forget that runs as its caller and that reading, so 144 follows it —
 * written to run again after 139, it renames 139's function to its body and
 * builds the wrapper again. Where the schema holds no body 144 renamed, 144
 * was never applied, and the migrator applies it in its turn: the sentence
 * (THEN_139_ALONE) names 139 alone (SMD-5098).
 */
const FORGET_GATE_WHY = "139 last defines the refusal trigger (055's, with the arm under which a forget redacts a forgotten thought's audit rows), which 008, 046 and 055 also hold, so any of them applied alone puts back a gate that refuses that redaction and every forget fails";

const THEN_139 = ` Then apply db/migrations/139_forget_thought.sql and db/migrations/144_forget_thought_definer.sql — ${FORGET_GATE_WHY}; and 144 last defines forget_thought and ob1_forgetting, which 139 also holds, so 139 alone puts back a forget that runs as its caller and a reading of the forget's setting that can raise in every guard that asks`;

const THEN_139_ALONE = ` Then apply db/migrations/139_forget_thought.sql — ${FORGET_GATE_WHY}`;

/**
 * 181 (SMD-5472) last defines forget_thought (144's wrapper, with the support records resting on a forgotten thought
 * listed), support_of, support_dependents and thought_support_entries (173's, reading a source a forget stripped
 * back from the ledger): 144 or 173 applied by hand puts back a body without that. So wherever 181 stands, a remedy
 * that applies 144 or 173 names 181 after it; 139's tail then says what 144 still does (THEN_139_UNDER_181).
 */
const THEN_181 = " Then apply db/migrations/181_forget_and_support.sql — it last defines forget_thought, support_of, support_dependents and thought_support_entries, which 144 and 173 also hold, so 144 or 173 applied alone puts back a forget that names no support record resting on the forgotten thought, or a support reading in which a source a forget stripped from derived_from vanishes";

const THEN_139_UNDER_181 = ` Then apply db/migrations/139_forget_thought.sql and db/migrations/144_forget_thought_definer.sql — ${FORGET_GATE_WHY}; and 144 last defines ob1_forgetting and makes forget_thought run as its owner, which 139 also holds, so 139 alone puts back a forget that runs as its caller and a reading of the forget's setting that can raise in every guard that asks`;

/**
 * 073 also holds upsert_thought, which 080 last defines (SMD-2539), and
 * update_thought, which 148 last defines (SMD-2744, SMD-3045, SMD-2298): 073 applied by hand
 * alone puts its bodies back — upsert_thought's merge a capture-only key's
 * re-capture into the row it lands on, update_thought's answers no stamp, so
 * the reply to a patch naming trust says "merged" again, its unlink takes
 * no review lock and a re-tag that came out the same settles no tags row — so
 * every remedy that names 073 names 080 and 148 after it.
 */
const THEN_080 = " Then apply db/migrations/080_recapture_keep.sql and db/migrations/148_update_thought_settles_tags.sql — they last define upsert_thought and update_thought, which 073 also holds, so 073 alone puts its 073 bodies back, which merge a capture-only key's re-capture into the row it lands on, answer an edit with no stamp, take no review lock for an unlink and settle no re-tag's tags row";

/**
 * 162 last defines six functions earlier files also hold (SMD-3339). Three of
 * those files a remedy names: record_thought_entities (061's, on 141's body),
 * ob1_thought_events_in_order (060's, on 095's) and ob1_audit_redacted_diff
 * (139's). Any of the three applied by hand alone puts its body back — a
 * writer that reads no mention role and gates no REST caller's names, an
 * order that hands a fold the mentions events its projector refuses, a
 * redaction that leaves a mentions event's entity names — so a remedy that
 * names 060, 061 or 139 (042's names 060) names 162 last, where 162 stands
 * (record_thought_mentions) and the ledger, if read, records it. No remedy
 * names the other three's files (052's thought_changes; 016's, 056's and
 * 141's merge_entities and apply_entity_type_gate).
 */
const THEN_162 = " Then apply db/migrations/162_thought_mentions.sql — it last defines record_thought_entities (on 141's body), ob1_thought_events_in_order (on 095's) and ob1_audit_redacted_diff (on 139's), which 061, 060 and 139 also hold, so one of those applied alone puts back a writer that reads no mention role and gates no REST caller's names, an order that hands a fold the mentions events its projector refuses, or a redaction that leaves a mentions event's entity names";

// 169's remedy sentence: claims.ts's docblock on APPLY_169 says why 042's, 079's and 134's remedies name it after them.
const THEN_169 = " Then apply db/migrations/169_parent_of_link.sql — it last defines thought_facets_validate (on 134's body, so with every facet kind) and consolidation_tickets_linked, which 042, 079 and 134 also hold, so any of them applied alone puts back a validator that refuses every parent_of link a write states, and 042's every link, relation, subject and deliverable facet too, or a link rule with no parent_of, a parent and its child judged as unlinked";

/**
 * 173 last defines thought_facets_validate (on 169's body, with the support
 * kind: SMD-3896). 042, 134 and 169 applied by hand alone each put back a
 * validator that refuses every support record a write states, so wherever a
 * remedy names 169 it names 173 after it, where 173 stands (record_support)
 * and the ledger, if read, records it. 169 then no longer last defines the
 * validator, so its tail says what it still does: THEN_169_UNDER_173.
 */
const THEN_169_UNDER_173 = " Then apply db/migrations/169_parent_of_link.sql — it last defines consolidation_tickets_linked (on 079's body), which 079 also holds, so 079 applied alone puts back a link rule with no parent_of, a parent and its child judged as unlinked; it holds thought_facets_validate too, which 173 last defines";

/**
 * 182 last defines thought_facets_validate and record_support (on 173's bodies, a derived_from source in no set:
 * SMD-5645). 173 applied by hand alone puts back a validator and a writer that refuse such an entry, and so every
 * record the server writes from a capture's derived_from_versions; 042, 134 and 169 put back the validator alone. So
 * wherever a remedy names 173 it names 182 after it, where 182 stands (either body's sentinel, or the ledger) and the
 * ledger, if read, records it, and 173's and 169's tails then say what each still last defines.
 */
const THEN_182 = " Then apply db/migrations/182_derived_from_no_set.sql — it last defines thought_facets_validate and record_support (on 173's bodies, with a derived_from source in no set), which 173 also holds, and 042, 134 and 169 the validator, so any of them applied alone puts back a validator that refuses a derived_from source in no set, and every record the server writes from a capture's derived_from_versions with it";
const THEN_173_UNDER_182 = " Then apply db/migrations/173_support_records.sql — it holds thought_facets_validate and record_support, which 182 last defines";
const THEN_169_UNDER_182 = " Then apply db/migrations/169_parent_of_link.sql — it last defines consolidation_tickets_linked (on 079's body), which 079 also holds, so 079 applied alone puts back a link rule with no parent_of, a parent and its child judged as unlinked; it holds thought_facets_validate too, which 182 last defines";

const THEN_173 = " Then apply db/migrations/173_support_records.sql — it last defines thought_facets_validate (on 169's body, so with every facet kind and the parent_of link), which 042, 134 and 169 also hold, so any of them applied alone puts back a validator that refuses every support record a write states, 042's and 134's every parent_of link too, and 042's every link, relation, subject and deliverable facet";

/**
 * 184 (SMD-1733) last defines validate_write_event, the write event's shape rule upsert_thought and update_thought
 * call, which 046 holds: 046 applied by hand alone puts back a validator without the grounding rule and without its
 * override key: the server still refuses an inferred write resting on nothing, but one the override lets through fails
 * on the unknown key, and a raw SQL writer's inferred write lands ungrounded. So 046's remedy names 184 last, where 184
 * stands (ob1_write_event_grounded) and the ledger, if read, records it.
 */
export const THEN_184 = " Then apply db/migrations/184_grounding_rule.sql — it last defines validate_write_event, which 046 also holds, so 046 applied alone puts back a validator without the grounding rule, under which a write the override lets through fails on a key the shape does not have and a raw SQL writer's inferred write lands with nothing it rests on";

/**
 * 188 (SMD-3895) last defines validate_write_event and ob1_write_event_grounded, on 184's bodies with the acquisition
 * key; ob1_append_thought_event, on 055's with the acquisition column; and the writers that decide whether a write
 * changing nothing is an event, with acquisition a declared one: upsert_thought's inserting forms, update_thought and
 * the audit trigger (187's). 046 and 184 applied by hand alone put back a validator that refuses the key, so every
 * write declaring an acquisition fails; 055 an append that drops it; 060, 061, 073, 080, 148, 179 and 187 a writer that
 * records none for a write changing nothing. So where 188 stands (thought_audit.acquisition) and the ledger, if read,
 * records it, every remedy naming one of those files names 188 after everything, 187 included (chain, below). 187's
 * sentence still says "last": 188 follows it.
 */
export const THEN_188 = " Then apply db/migrations/188_acquisition.sql — it last defines validate_write_event and ob1_write_event_grounded (on 184's bodies, with the acquisition key), ob1_append_thought_event (on 055's, with the acquisition column), upsert_thought, update_thought and the audit trigger (on 187's), each counting an acquisition a declared event, so any of 046, 055, 060, 061, 073, 080, 148, 179, 184 or 187 applied alone refuses every write that declares an acquisition, records none, or records none for a write that changes nothing";
/** The files that hold a body 188 last defines (THEN_188): a remedy naming one names 188 last. */
const HOLDS_188 = /db\/migrations\/(046|055|060|061|073|080|148|179|184|187)_\w+\.sql/;

/**
 * 179 (SMD-2011) last defines the audit trigger and the projector, on 060's bodies with the valid window in the diff
 * and on the row. 060 applied by hand alone puts back a trigger that records no raw write of the window and checks no
 * projection against it, and a projector that writes no window — a fold loses every close. So a remedy that names 060
 * (046's and 055's name it, and 042's delete remedy) names 179 last, where 179 stands (ob1_close_windows) and the
 * ledger, if read, records it.
 */
export const THEN_179 = " Then apply db/migrations/179_valid_window.sql — it last defines the audit trigger and the projector (on 060's bodies, with the valid window), which 060 also holds, so 060 applied alone puts back a trigger that records no raw write of the window and a projector that writes none";

/**
 * 187 (SMD-2011 PR 3) is the last definer of nine functions the files a remedy names also hold: the write functions
 * (021, 025, 046, 060, 061, 073, 080, 148), the audit trigger and the projector (060, 179), and the window's reads (149,
 * 154, 165, 183). Any of them applied by hand alone puts back a body that drops a stated window: a capture or an edit that
 * says when a fact ended lands with none, and is answered none. So a remedy that names one names 187 after everything
 * else, where 187 stands (ob1_window_close) and the ledger, if read, records it. The sentences before it name the last
 * definer up to 187, so this one says whose word holds.
 */
export const THEN_187 = " Then apply db/migrations/187_stated_window.sql, last — it defines upsert_thought, update_thought, the audit trigger, the projector, the window's reads and thought_validity over every file named before it, so one of those applied alone puts back a body that drops the valid window a write states";
/** The migrations whose remedy applies a file that holds one of 187's functions: 042's names 060, and 067's 165. */
const HOLDS_187S = new Set(["021", "025", "042", "046", "055", "060", "061", "067", "073", "080", "148", "149", "154", "165", "179", "183"]);

export async function check(ctx: Context, s: Base) {
  const { add } = ctx;
  const { sql } = s;

  // Before anything reads the schema: can this connection resolve the
  // bare `vector` type at all? pgvector installed into a schema off the
  // search_path — how Supabase and several managed providers ship it
  // (upstream #319) — makes `vector` and `vector_cosine_ops` unresolvable,
  // so every capture and search fails with `type "vector" does not exist`
  // on a database that demonstrably has pgvector. migrate.ts heals its own
  // session; the server's connection is separate, so this is the check
  // that catches the running server and names the persistent fix. A
  // catalog read, not a `SELECT '[1]'::vector` cast: to_regtype returns
  // NULL rather than raising when the type is off the path, so an
  // off-path database reports cleanly here instead of raising into the
  // catch preflight.ts puts around the areas (which the schema-qualified
  // reads that follow avoid for the same reason). First in DIRECT_CHECKS:
  // a connection that fails outright raises here and this name carries
  // the error.
  // The extension's schema resolved once, and whether this role can even
  // see into it: an off-path schema and a schema this role has no USAGE on
  // both make the bare type unresolvable, but only the first is fixed by
  // SET search_path — the second needs a GRANT, so the remedy has to tell
  // them apart.
  const [vec] = await sql`
          SELECT to_regtype('vector') IS NOT NULL AS resolves,
                 v.schema, quote_ident(v.schema) AS schema_ident,
                 CASE WHEN v.schema IS NOT NULL THEN has_schema_privilege(v.schema, 'USAGE') END AS usage,
                 current_user::text AS role, quote_ident(current_user) AS role_ident,
                 current_database()::text AS db, quote_ident(current_database()) AS db_ident,
                 quote_ident(session_user) AS login_ident,
                 current_setting('search_path') AS path, current_setting('server_version_num')::int AS version
            FROM (SELECT (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector') AS schema) v`;
  // The path's fix is the `schema` row's statement, pgvector's schema
  // added (search-path.ts), so the two rows agree on one screen: the
  // login role's setting IN DATABASE, which a plain ALTER ROLE or ALTER
  // DATABASE is outranked by, the role's own path kept, public added
  // once, and the connection string's path replaced where it sets one
  // (SMD-2238). Only when the schema is not on the path already — with
  // no USAGE it may be, and the GRANT alone is the fix.
  const vecSchemas = searchPathSchemas(String(vec.path ?? ""), Number(vec.version));
  const vecOnPath = !!vec.schema && vecSchemas.includes(vec.schema);
  let vecSource: string | null = null;
  if (!vec.resolves && vec.schema && !vecOnPath) {
    try {
      vecSource = ((await sql`SELECT source FROM pg_settings WHERE name = 'search_path'`) as { source: string }[])[0]?.source ?? null;
    } catch { /* unread: the statement stands, with its caveat */ }
  }
  const vecPathFix = () => pathFix({ schemas: vecSchemas, extension: vec.schema, login: vec.login_ident, role: vec.role_ident, db: vec.db_ident, source: vecSource });
  // What the database says about itself, read ONCE through brain-info.ts —
  // the read brain_info and the keyed /health body make (SMD-2041) — so
  // this row and ledger.ts's `migration ledger` and `schema version` report what
  // the tool reports. After the probe above, which carries a refused
  // connection by this check's name.
  // No counts or size: preflight reads neither, and on a large brain
  // they are its startup's cost (review pass 2).
  const facts = await readDatabaseFacts(sql, { stats: false });
  if (vec.resolves) {
    add("vector extension", "ok", `the vector type resolves${facts.pgvector ? ` (pgvector ${facts.pgvector.version} in schema ${facts.pgvector.schema})` : ""}`);
  } else if (!vec.schema) {
    // Not installed here at all — not this check's failure to raise:
    // migration 001 runs CREATE EXTENSION, and data-layer.ts's schema row
    // fails an un-migrated database with the migrate command. A skip, so
    // it does not double as an alarming FAIL on a database about to be built.
    add("vector extension", "skip", "pgvector is not installed in this database — migration 001 creates it, and the schema check covers an un-migrated database");
  } else if (vec.usage === false) {
    add("vector extension", "fail",
        `pgvector is installed in schema "${vec.schema}", but role ${vec.role} has no USAGE on that schema, so the bare type "vector" does not resolve and every capture and search would fail with 'type "vector" does not exist' — SET search_path alone will not help here`,
        `GRANT USAGE ON SCHEMA ${vec.schema_ident} TO ${vec.role_ident};  (as a role that can)${vecOnPath ? "" : vecSource === "client"
                ? `  ${vecPathFix().replace(/^./, (c) => c.toUpperCase())}  Then reconnect.`
                : `  then put it on the path: ${vecPathFix()}  Then reconnect.`}`);
  } else {
    add("vector extension", "fail",
        `pgvector is installed in schema "${vec.schema}", which is not on this connection's search_path (role ${vec.role}, database ${vec.db}) — so the bare type "vector" does not resolve and every capture and search would fail with 'type "vector" does not exist'`,
        // A connection string's path is replaced there, beside its other
        // -c settings; a role's is a setting beside any hnsw.* bounds.
        vecSource === "client"
          ? `${vecPathFix().replace(/^./, (c) => c.toUpperCase())}  Then reconnect.`
          : `Put ${quoteIdent(vec.schema)} on the connection's search_path: ${vecPathFix()}  Then reconnect. This adds a setting beside any hnsw.* bounds, it does not replace them.`);
  }

  // One schema-qualified read of every form, signature and body; no name
  // or type resolved through the session's search_path (to_regprocedure
  // returns NULL where `vector` is out of the path on PG16, and raises
  // on PG15 — into preflight.ts's catch, taking every later check with it).
  // The signature is built from pg_type's names, not regprocedure's
  // text: that text schema-qualifies `vector` when pgvector is off the
  // path (the shape the `vector extension` check above fails), and a
  // pick by it would then have called a present form missing (second
  // review pass, SMD-1250).
  // Whether the 3-argument upsert_thought carries 035's sentinel — set by
  // the `atomic capture` check from the body it reads below, read by the
  // `query log` check in ledger.ts, which run() hands it (cite rows, SMD-1719, are
  // logged only when that body answers `existed`). One detector of 035,
  // not a second grep of the same body (seventh review pass); scoped to
  // the block rather than the module (eighth), and since SMD-4720 to the
  // capture area. A boolean, not a tri-state: the assignment is
  // unconditional once the forms are read, and a throw before it leaves
  // the areas through preflight.ts's catch, which reports the query-log
  // check as not run (ninth).
  let threeArgIs035 = false;
  const forms = (await sql`
          SELECT p.proname || '(' || COALESCE((SELECT string_agg(t.typname, ',' ORDER BY a.n)
                                                 FROM unnest(p.proargtypes) WITH ORDINALITY AS a(o, n)
                                                 JOIN pg_type t ON t.oid = a.o), '') || ')' AS sig,
                 p.prosrc AS src
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'upsert_thought' AND n.nspname = 'public'`) as { sig: string; src: string }[];
  const { UPSERT_TWO_ARG_SHIPPED_RE, UPSERT_THREE_ARG_SHIPPED_RE } = await import("../../../db/plan-config.mjs");
  /** A function's signature from pg_type's names — the same text on every search_path (see `forms` above). */
  const SIG_SQL = `p.proname || '(' || COALESCE((SELECT string_agg(t.typname, ',' ORDER BY a.n) FROM unnest(p.proargtypes) WITH ORDINALITY AS a(o, n) JOIN pg_type t ON t.oid = a.o), '') || ')'`;
  // Which of the migrations that have a ledger-aware remedy the ledger
  // records — read ONCE, in `facts` above, for every later check that asks
  // (014, 019, 020 for the search functions; 023 for the fingerprint
  // backfill). A role without SELECT on the ledger, or no ledger, reads
  // as none. Every recorded name, as its three-digit prefix: the ledger
  // holds a few dozen short rows, and a list of the migrations that have a
  // ledger-aware remedy was one more thing to keep in step (it had drifted
  // from its own comment by the seventh review pass of SMD-1193).
  const ledgerPresent = facts.ledger.present;
  const ledgerRead = ledgerPresent && facts.ledger.names !== null;
  const ledger = new Set((facts.ledger.names ?? []).map((n) => n.slice(0, 3)));
  // Why an unread ledger is unread, in a remedy's words: a refusal is the
  // role's grants; a timeout or a ledger off this role's path is not
  // (review pass 2: every unread ledger was called a missing grant).
  const ledgerUnread = facts.unread.ledger;
  const whyUnread = ledgerUnread === undefined || ledgerUnread.reason === "refused"
    ? "this role cannot read schema_migrations"
    : ledgerUnread.reason === "invisible"
      ? "schema_migrations does not resolve for this role"
      : `schema_migrations could not be read: ${ledgerUnread.message}`;
  /**
   * What the later files named in the 046, 055 and 060 remedies made,
   * read once for ledgerRemedy and the audit events check: 139's table of
   * forgotten thoughts (a table, not a view of that name); the body 144
   * renamed 139's forget_thought to when it made the function a wrapper
   * run as its owner; and whether the refusal trigger carries 139's
   * redact arm, by its sentinel — where the table stands and it does
   * not, an earlier file re-applied by hand put a gate back that refuses
   * every forget (SMD-5098). Read from the catalogs, never through
   * to_regclass or to_regprocedure, which raise for a role with no USAGE
   * on public — a state the checks after this one name, and must reach.
   * And 073's ob1_declared_trust: the 046 and 055 remedies, and the 060
   * remedy while the gate is behind, name 073, 080 and 148 only where
   * 073 stands, since 073's guard refuses a hand apply on a brain before
   * 061 and 080's and 148's need 073 — a brain at 053 whose ledger this
   * role cannot read was told 073 (review pass 1). And whether 162's
   * record_thought_mentions stands, any of 169's three bodies admits
   * parent_of, and 173's record_support stands: the remedies name 162
   * (SMD-3339), 169 (SMD-5218) and 173 (SMD-3896) only where each stands.
   */
  const [laterFiles] = (await sql`
          SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'ob1_declared_trust') AS has073,
                 EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public' AND c.relname = 'thought_forgotten' AND c.relkind IN ('r', 'p')) AS has139,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'ob1_forget_thought_body') AS has144,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'thought_audit_refuse_mutation'
                            AND p.prosrc LIKE '%ob1:audit-amend-redacts-forgotten-only%') AS gate139,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'record_thought_mentions') AS has162,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname IN ('record_source_links', 'thought_facets_validate', 'consolidation_tickets_linked')
                            AND p.prosrc LIKE '%''parent_of''%') AS has169,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'record_support') AS has173,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'ob1_close_windows') AS has179,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'ob1_forget_stripped') AS has181,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname IN ('thought_facets_validate', 'record_support')
                            AND p.prosrc LIKE '%ob1:derived-from-in-no-set%') AS has182,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'ob1_write_event_grounded') AS has184,
                 EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                          WHERE n.nspname = 'public' AND p.proname = 'ob1_window_close') AS has187,
                 EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public' AND c.relname = 'thought_audit' AND a.attname = 'acquisition' AND NOT a.attisdropped) AS has188`) as { has073: boolean; has139: boolean; has144: boolean; gate139: boolean; has162: boolean; has169: boolean; has173: boolean; has179: boolean; has181: boolean; has182: boolean; has184: boolean; has187: boolean; has188: boolean }[];
  /** The refusal trigger is from before 139 where 139's table stands: every forget fails. */
  const gateBehind = laterFiles.has139 && !laterFiles.gate139;
  /**
   * The remedy for a migration a check finds absent: recorded in the
   * ledger, the migrator's re-run (a plain run skips a recorded file);
   * not recorded, or no ledger, apply it; the ledger unreadable to this
   * role, apply it — or, if the ledger records it, the re-run — said as
   * the 023 remedy says it, so an unread ledger is never mistaken for one
   * that does not record the migration.
   */
  const ledgerRemedy = (migration: string, apply: string, reapplied = ""): string => {
    // `reapplied`: what the re-run does that the apply text says of the
    // apply — 046's DROP chain — said again when the ledger records the
    // file and the remedy is the re-run alone (cold read, fourth review
    // pass: the sentence rode the apply text and the re-run lost it).
    if (ledger.has(migration)) return reapplied ? `${REAPPLY} ${reapplied}` : REAPPLY;
    // A later file is named for a hand apply unless the ledger is read
    // and stops before it: the migrator applies it after the file named
    // anyway, and its guard would refuse a hand apply ahead of the files
    // it needs, for the wrong reason (first review pass).
    const byHand = (file: string) => !(ledgerRead && !ledger.has(file));
    // 187 after everything else a remedy names, where the remedy applies a file holding one of its functions (THEN_187).
    const last187 = HOLDS_187S.has(migration) && laterFiles.has187 && byHand("187") ? [THEN_187] : [];
    // 188 after that, where it stands, after any remedy naming a file that holds a body 188 last defines (HOLDS_188), 187
    // among them (SMD-3895).
    // Only where 187 stands too, and the ledger, if read, records it (review pass 5): 188's guard refuses a hand apply
    // without 187, so a remedy naming 188 and not 187 could not be followed.
    const last188 = laterFiles.has188 && byHand("188") && laterFiles.has187 && byHand("187") ? [THEN_188] : [];
    const chain = (...then: string[]) => {
      const named = [...then, ...last187];
      const tail = last188.length > 0 && !named.includes(THEN_188) && [apply, ...named].some((t) => HOLDS_188.test(t)) ? [...named, THEN_188] : named;
      return `${apply}${tail.join(".")}${IN_ORDER}`;
    };
    // 046 and 055 applied by hand alone each put back their bodies of
    // functions later files last define (SMD-2115, SMD-5098): every
    // remedy that names 046 names 055 and 060 after it, one that names
    // 055 names 060, and both name the writers' last definers and the
    // refusal trigger's after those — before the "or, if the ledger…"
    // clause, which is the whole re-apply and needs no second step
    // (second review pass). 139 and 144 are named where the schema
    // holds what each made (laterFiles), as APPLY_067_PARTS names 151:
    // on a brain before 139 its guard would refuse a hand apply, and an
    // unread ledger cannot say which brain this is.
    // 181 after 144 and after 173 (SMD-5472), where it stands: it last defines forget_thought, which 144 holds, and
    // the support reads 173 holds.
    const last181 = laterFiles.has181 && byHand("181") ? [THEN_181] : [];
    const forget = laterFiles.has139 ? (laterFiles.has144 ? (last181.length > 0 ? [THEN_139_UNDER_181, ...last181] : [THEN_139]) : [THEN_139_ALONE]) : [];
    // 073's files likewise where 073 stands, and the ledger, if read,
    // records it (review pass 1: by the ledger alone, an unread one
    // named them on a brain at 053, where 073's guard refuses).
    const writers = byHand("073") && laterFiles.has073;
    // 162 after any remedy naming 060, 061 or 139 (SMD-3339), last but 169:
    // it last defines a function each holds. 046's and 055's remedies name 060.
    const last162 = laterFiles.has162 && byHand("162") ? [THEN_162] : [];
    // 169 after 042, 079 and 134 (SMD-5218): it last defines a function each holds, and after 162, which defines
    // none of them. Any of 169's three bodies standing says it stands (review pass 1: record_source_links alone
    // went with a hand-applied 053).
    // 173 after 169 (SMD-3896): it last defines the validator 042, 134 and 169 hold, so 169's tail then says
    // what 169 still last defines.
    // 182 after 173 and 181 (SMD-5645): it last defines the validator and record_support, so 173's and 169's tails
    // then say what each still last defines. 182 stands where either body carries its sentinel, or the ledger records
    // it: a hand-applied 042, 134 or 169 puts back the validator without it, the very case this names 182 for (review
    // pass 2). And where it stands 173 is named before it, record_support there or not, then 181 (SMD-5472), then 182.
    const has182 = laterFiles.has182 || (ledgerRead && ledger.has("182"));
    const last182 = has182 && byHand("182") ? [THEN_182] : [];
    const last173 = (laterFiles.has173 || last182.length > 0) && byHand("173") ? [last182.length > 0 ? THEN_173_UNDER_182 : THEN_173, ...last181, ...last182] : [];
    const last169 = laterFiles.has169 && byHand("169") ? [last182.length > 0 ? THEN_169_UNDER_182 : last173.length > 0 ? THEN_169_UNDER_173 : THEN_169, ...last173] : [];
    // 179 last, after any remedy that names 060 (SMD-2011; THEN_179 says why): 060's own, 046's, 055's, and 042's
    // delete remedy (THEN_060_DELETE).
    const last179 = laterFiles.has179 && byHand("179") ? [THEN_179] : [];
    // 184 last after 046 alone (SMD-1733): it last defines validate_write_event, which no other file a remedy names
    // holds. 188 (SMD-3895) follows it, and every remedy holding a body 188 carries, at the chain's end (after 187).
    const last184 = laterFiles.has184 && byHand("184") ? [THEN_184] : [];
    const applied = migration === "046" ? chain(THEN_055, ...(writers ? [THEN_073] : []), ...forget, ...last162, ...last179, ...last184)
      : migration === "055" ? chain(THEN_060, ...(writers ? [THEN_073_AFTER_055] : []), ...forget, ...last162, ...last179)
      : migration === "184" && last188.length > 0 ? chain()
      // 055 re-applied by hand over 060 reads as a brain before 060, and
      // 060 holds no refusal trigger: where the gate is from before 139,
      // 060's remedy names 139 and 144 too, or, followed by hand, it
      // leaves every forget failing (SMD-5098). 055 put its stamps back
      // with its gate, so the 073 sentence says so, as after 055 (review
      // pass 2).
      : migration === "060" && gateBehind ? chain(...(writers ? [THEN_073_AFTER_055] : []), ...forget, ...last162, ...last179)
      : (migration === "060" || migration === "061") && (byHand("073") || last162.length > 0 || (migration === "060" && last179.length > 0))
        ? chain(...(byHand("073") ? [THEN_073] : []), ...last162, ...(migration === "060" ? last179 : []))
      : migration === "139" && last162.length > 0 ? chain(...last162)
      // 042's delete-signature remedy names 060 after it (THEN_060_DELETE),
      // and 060 holds ob1_thought_events_in_order (review pass 4).
      : migration === "042" && (last162.length > 0 || last169.length > 0 || last179.length > 0) ? chain(...last162, ...last169, ...last179)
      : (migration === "079" || migration === "134") && last169.length > 0 ? chain(...last169)
      : migration === "169" && last173.length > 0 ? chain(...last173)
      // 144 and 173 themselves (the forget definer row's and the support row's remedies): 181 after each, and 182
      // after 173 (SMD-5645).
      : migration === "173" && (last181.length > 0 || last182.length > 0) ? chain(...last181, ...last182)
      : migration === "144" && last181.length > 0 ? chain(...last181)
      // Likewise 073 before 080: the migrator applies 080 after it on a
      // brain whose ledger stops before 080 (SMD-2539).
      : migration === "073" && byHand("080") ? chain(THEN_080)
      // A remedy of a file holding a body 187 or 188 last defines, which names nothing after it otherwise (SMD-2011, SMD-3895).
      : last187.length > 0 || (last188.length > 0 && HOLDS_188.test(apply)) ? chain() : apply;
    return ledgerRead || !ledgerPresent
      ? applied
      : `${applied} — or, if the ledger already records ${migration} (${whyUnread}): ${REAPPLY.charAt(0).toLowerCase()}${REAPPLY.slice(1)}${reapplied ? ` ${reapplied}` : ""}`;
  };
  /**
   * The write functions' remedy: 073, their last definer — except on a
   * brain whose ledger stops before 061, where 073's guard refuses (it
   * needs 061's lineage writer) and the remedy is 061's file, which the
   * migrator follows with the rest, 073 among them (second review pass).
   */
  const writersRemedy = (apply073: string, reapplied = ""): string =>
    ledgerRead && !ledger.has("061")
      ? ledgerRemedy("061", `${APPLY_061} The migrator applies the files after it, 073, 080 and 148 — the write functions' last definers, and the bodies 148 carries — among them.`)
      : ledgerRemedy("073", apply073, reapplied);
  /**
   * upsert_thought's remedy: 080, its last definer — except where 080's
   * guard would refuse, wanting 073's stamp and fold: on a brain whose
   * ledger stops before 073 the remedy is the writers', and on one whose
   * ledger cannot say, a body from before 073 (`pre073`) names 073 and
   * then 080 (SMD-2539; review pass 1: "Apply 080" alone was refused).
   */
  const captureRemedy = (why: string, pre073: boolean): string =>
    ledgerRead && !ledger.has("073")
      ? writersRemedy(`${APPLY_073} The migrator applies the files after it, 080 — upsert_thought's last definer — among them.`)
      : ledgerRemedy("080", pre073 && !ledgerRead
        ? `Apply db/migrations/073_thought_trust_on_the_row.sql, then db/migrations/080_recapture_keep.sql and db/migrations/148_update_thought_settles_tags.sql${why}`
        : `Apply db/migrations/080_recapture_keep.sql${why}`);
  // By signature, not arity: a vendored bootstrap's upsert_thought(text,
  // vector, jsonb) is a third 3-argument form, and reading whichever the
  // catalog returned first judged a healthy brain by the wrong body
  // (first review pass; SMD-1245's arity-alone finding).
  const three = forms.find((f) => f.sig === "upsert_thought(text,jsonb,vector)");
  const two = forms.find((f) => f.sig === "upsert_thought(text,jsonb)");
  threeArgIs035 = three !== undefined && /ob1:re-capture-writes-no-provenance/.test(three.src);
  // 007/013's 4-argument form — the windowed capture the servers call —
  // is the third form the migrations define; anything else is a
  // vendored file's, and is named.
  const FOUR = "upsert_thought(text,jsonb,vector,jsonb)";
  const others = forms.filter((f) => f !== three && f !== two && f.sig !== FOUR).map((f) => f.sig);
  const andOthers = others.length ? `; ${others.length} other upsert_thought overload(s) (${others.join(", ")}), which no migration defines and the servers never call` : "";
  // The bodies' semantics are declared by sentinels in the bodies
  // themselves (the 014 convention): `ob1:vector-replaces-chunks` (022)
  // — the windows stay while the label vouches for them and go
  // otherwise — `ob1:capture-takes-fingerprint-lock` (033, in BOTH
  // forms) — a capture takes the advisory lock update_thought takes, so
  // a capture and an edit of one text are serialised — and
  // `ob1:re-capture-writes-no-provenance` (035, the 3-argument form) —
  // a re-capture leaves an existing thought's provenance as it is, so
  // no capture can close a supersession loop and none takes the
  // supersession lock. 025 kept 022's sentinel and added the provenance
  // envelope, so 025's body is told from 022's by the clause 022's
  // lacks; and 005's 2-argument body, from before the convention, by the
  // guard 005 added. db/plan-config.mjs holds those two recognisers and
  // test-schema [31] pins them to the bodies they name. Any CREATE OR
  // REPLACE from outside the migrations — an earlier migration by hand,
  // the getting-started guide pasted again, a vendored schema or recipe
  // (SMD-1250) — replaces a body with no error when the signature
  // matches; this is where the operator learns which body is there, and
  // which migration owns it. 080 is the last definer of all three forms
  // (073's 2- and 3-argument bodies and 061's 4-argument one — 046's up
  // to the write, 035's, each with the write event, appending the event
  // first and projecting the row: SMD-2116 — with the trust stamp:
  // SMD-1724 — and a capture-only key's re-capture leaving the row:
  // SMD-2539; the recognisers below still tell every earlier shape,
  // which 080 carries), so 080 is the remedy for every stale state its
  // guard allows — captureRemedy names 073 or 061 where it does not.
  const LOCKED = /ob1:capture-takes-fingerprint-lock/;
  const NO_FILL = /ob1:re-capture-writes-no-provenance/;
  // 060's own sentinel: the body appends the event and projects the row
  // from it. Without it — 046 re-applied by hand, or 060 not yet applied
  // — the row is written first and the trigger describes it (SMD-2116).
  const PROJECTS = /ob1:capture-appends-then-projects/;
  // 061's own sentinel: the body records the tags' lineage row with the
  // write, and the windows' row goes with the windows. Without it — 060
  // re-applied by hand, or 061 not yet applied — a capture's tags are a
  // derived row without lineage, which the `lineage` check fails on
  // (SMD-1731).
  const RECORDS_LINEAGE = /ob1:derivation-recorded-with-its-artifact/;
  // 073's own sentinel: the body folds a payload's metadata.trust into
  // the write event and stamps the new text with the event's trust.
  // Without it — 060 or 061 re-applied by hand — a declared trust never
  // reaches the row and a payload's raise is dropped unfiled (SMD-1724).
  const STAMPS_TRUST = /ob1:write-stamps-trust/;
  // 080's own sentinel, in all three forms: under p_payload.recapture =
  // 'keep' — the server's word for a key that cannot read — a capture
  // that lands on an existing row writes nothing to it but a vector it
  // lacks. Without it — 073 re-applied by hand, or 080 not yet applied
  // — a capture-only key's re-capture merges its metadata and source
  // into another key's thought (SMD-2539).
  const KEEPS = /ob1:recapture-keep-leaves-the-row/;
  // Every 3-argument state before the `keep` rung lacks 073's own
  // sentinel — and a missing form has nothing of 073's either.
  const pre073 = !three || !STAMPS_TRUST.test(three.src);
  const applyLast = (why: string) => captureRemedy(why, pre073);
  // The 2-argument body is judged on its own and said beside whichever
  // 3-argument state fires, so a brain with both replaced hears it once
  // rather than on the run after the first remedy (first review pass).
  // Two stale states: from before 005 (no guard) and from before 033
  // (005's guard, no lock).
  const twoStale = two !== undefined && !UPSERT_TWO_ARG_SHIPPED_RE.test(two.src);
  const twoUnlocked = two !== undefined && !twoStale && !LOCKED.test(two.src);
  // 046's own sentinel: the body sets the write event beside the actor
  // before its INSERT. Without a recogniser, 035 re-applied by hand
  // read as the shipped pair and every event a capture declared was
  // dropped silently (sixth review pass).
  const EVENT_SET = /ob1:capture-sets-write-event/;
  const twoNoEvent = two !== undefined && !twoStale && !twoUnlocked && !EVENT_SET.test(two.src);
  const twoNoProject = two !== undefined && !twoStale && !twoUnlocked && !twoNoEvent && !PROJECTS.test(two.src);
  const twoNoTrust = two !== undefined && !twoStale && !twoUnlocked && !twoNoEvent && !twoNoProject && !STAMPS_TRUST.test(two.src);
  const twoNoKeep = two !== undefined && !twoStale && !twoUnlocked && !twoNoEvent && !twoNoProject && !twoNoTrust && !KEEPS.test(two.src);
  // The 4-argument form — the windowed capture the servers call for a
  // long text — is 080's too; judged last, since every earlier state's
  // remedy is the file that also defines it (SMD-2539).
  const four = forms.find((f) => f.sig === FOUR);
  const fourNoKeep = four !== undefined && !KEEPS.test(four.src);
  const TWO_STALE_WHY = "it does not refuse a non-object payload, the one thing 005 added — so a CREATE OR REPLACE from outside the migrations put another there (the getting-started guide or the fingerprint recipe's Step 2 pasted onto a migrated brain, or a community schema that mirrors columns on write): PostgREST callers by name and the two-step fallback capture through that body, and a double-encoded payload is emptied silently again";
  // Why a body predates the migration that added what it lacks (`stage`:
  // 033 for the lock, 035 for the fill): the ordinary state on a brain
  // whose ledger stops before it — the run before `migrate.ts` — is not
  // a hand re-apply, and the cause must not say it is (SMD-1043's first
  // review pass). With the ledger recording 035, the last definer, a
  // hand re-apply is the only way; with it recording `stage` but not
  // 035, the earlier file was re-applied by hand AND the remedy is still
  // pending, and the cause says both.
  const pre = (stage: string, earlier: string) => {
    // The unapplied files, named: the definers from `stage` through 046
    // — 046 alone when `stage` is 046 or the ledger has it (a brain at
    // 032 lacks 033, 035 and 046).
    const list = (fs: string[]) => fs.length === 1 ? `migration ${fs[0]} is` : `migrations ${fs.slice(0, -1).join(", ")} and ${fs[fs.length - 1]} are`;
    const files = ["033", "035", "046", "060", "061", "073", "080"].filter((f) => f >= stage);
    // A read ledger names only what it does not record (review pass 1:
    // a brain at 079 was told 061 and 073 were not yet applied).
    const unapplied = files.filter((f) => !ledger.has(f));
    return ledger.has("080") ? `${earlier} re-applied by hand puts it back`
      : ledgerRead && ledger.has(stage) ? `${earlier} re-applied by hand puts it back, and ${list(unapplied)} not yet applied`
      : ledgerRead ? `${list(unapplied)} not yet applied`
        : `${list(files)} not yet applied, or ${earlier} was re-applied by hand`;
  };
  const TWO_UNLOCKED_WHY = `it is from before migration 033 (${pre("033", "005")}): it takes no fingerprint lock, so a capture through it racing an edit of the same text raises the unique violation`;
  // 033's and 035's 2-argument bodies are byte-identical, so either
  // re-apply is named (run-it, seventh review pass).
  const TWO_NO_EVENT_WHY = `it is from before migration 046 (${pre("046", "033 or 035")}): it sets no write event beside the actor, so a stance, cites or a window a PostgREST caller declares in the payload reaches no audit row`;
  const TWO_NO_PROJECT_WHY = `it is from before migration 060 (${pre("060", "046")}): it writes the row first and the trigger derives the event after it — the log describes the write, it does not decide it`;
  const TWO_NO_TRUST_WHY = `it is from before migration 073 (${pre("073", "060")}): the trust a capture declares never reaches the row, and a payload's metadata.trust above the key is dropped without being filed`;
  const TWO_NO_KEEP_WHY = `it is from before migration 080 (${pre("080", "073")}): a PostgREST caller's recapture "keep" is not honoured, so its re-capture merges into the row it lands on`;
  // What the 2-argument body is not, and why — said beside whichever
  // 3-argument state fires (`andTwo`), with a missing 3-argument form,
  // or alone.
  const twoNot = twoStale ? "005's" : "080's";
  const twoWhy = twoStale ? TWO_STALE_WHY : twoUnlocked ? TWO_UNLOCKED_WHY : twoNoEvent ? TWO_NO_EVENT_WHY : twoNoProject ? TWO_NO_PROJECT_WHY : twoNoTrust ? TWO_NO_TRUST_WHY : twoNoKeep ? TWO_NO_KEEP_WHY : "";
  const andTwo = twoWhy ? `; and the 2-argument body is not ${twoNot} either — ${twoWhy}` : "";
  if (!three) {
    add("atomic capture", "fail", `${forms.length} upsert_thought overload(s) — the 3-argument form, the atomic capture, is missing${twoWhy ? `; and the 2-argument body present is not ${twoNot} — ${twoWhy}` : ""}${andOthers}`,
        applyLast(" — the last definer of both forms (004 created the 3-argument one; 005, 008, 021, 022, 025, 033, 035, 046, 060, 061, 073 and 080 redefined it, and an earlier file's body alone would drop what every later one added)."));
  } else if (!two) {
    // This server never calls the 2-argument form; PostgREST callers by
    // name and the two-step fallback do. A warning.
    add("atomic capture", "warn", `${forms.length} upsert_thought overload(s) — the 2-argument form is missing; this server does not call it, PostgREST callers by name and the two-step capture fallback do${andOthers}`,
        applyLast(" — the last definer of the 2-argument form as well."));
  } else if (!/ob1:vector-replaces-chunks/.test(three.src)) {
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, but the 3-argument body is from before migration 022 (004, 005, 008 or 021 re-applied by hand without 080 after them): a re-capture that makes no windows — the Edge Function server, or a window that grew — at another model replaces the vector and leaves the previous vector's chunk rows under it, so search finds the thought by windows it no longer has; and it takes no fingerprint lock${andTwo}${andOthers}`,
        applyLast(" — the last definer; 022's or 025's file alone would leave what the later ones added out."));
  } else if (!UPSERT_THREE_ARG_SHIPPED_RE.test(three.src)) {
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, and the 3-argument body carries 022's rule, but it is from before migration 025 (022 re-applied by hand puts it back): a capture that names derived_from or supersedes has them dropped silently, and nothing downstream can tell; and it takes no fingerprint lock${andTwo}${andOthers}`,
        applyLast("."));
  } else if (!LOCKED.test(three.src)) {
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, and the 3-argument body carries 022's rule and 025's envelope, but it is from before migration 033 (${pre("033", "025")}): it takes no fingerprint lock, so a capture racing an edit of the same text raises the unique violation 018 removed for edits, and a re-capture racing a first capture leaves windows nothing vouches for${andTwo}${andOthers}`,
        applyLast("."));
  } else if (!NO_FILL.test(three.src)) {
    // 033's body: locked, and still filling a NULL supersedes on a
    // re-capture without walking the chain, under the brain-wide
    // supersession lock (SMD-1453). The 2-argument body is 033's = 035's.
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, and the 3-argument body carries 022's rule, 025's envelope and the fingerprint lock, but it is from before migration 035 (${pre("035", "033")}): a re-capture naming supersedes fills a NULL pointer without walking the chain, so a dedup can write a two-row loop, and every capture naming supersedes holds the supersession lock through its insert — about 145 a second at 1,024 dimensions whatever the worker count${andTwo}${andOthers}`,
        applyLast("."));
  } else if (!EVENT_SET.test(three.src)) {
    // 035's body: locked, no fill — and no write event. The 2-argument
    // body is 035's too, said beside it through andTwo.
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, and the 3-argument body carries 022's rule, 025's envelope, the fingerprint lock and writes provenance on a first capture only, but it is from before migration 046 (${pre("046", "035")}): the write event a capture declares — stance, cites, the valid window, trust — is dropped silently, so no audit row carries it and every read built on the event shape (SMD-1729) sees a capture that declared nothing${andTwo}${andOthers}`,
        applyLast("."));
  } else if (!PROJECTS.test(three.src)) {
    // 046's body: locked, no fill, the event set — and the row written
    // first, the trigger deriving the event after it. The 2-argument
    // body is 046's too, said beside it through andTwo.
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, and the 3-argument body carries 022's rule, 025's envelope, the fingerprint lock, writes provenance on a first capture only and sets the write event beside the actor, but it is from before migration 060 (${pre("060", "046")}): the row is written first and the trigger derives the event after it — the log describes the write, it does not decide it, and no projected row is checked against its event (SMD-1997, step 2)${andTwo}${andOthers}`,
        applyLast("."));
  } else if (!RECORDS_LINEAGE.test(three.src)) {
    // 060's body: appending then projecting — and recording no lineage
    // for the tags the envelope declares, nor dropping the windows' row
    // with the windows. The 2-argument body is 060's = 061's.
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, and the 3-argument body appends the event first and projects the row (060), but it is from before migration 061 (${pre("061", "060")}): the tags' recipe a capture declares reaches no lineage row and a replaced window set keeps its old row — derived rows without lineage, which the lineage check fails on, and stale rows left behind (SMD-1731)${andTwo}${andOthers}`,
        applyLast("."));
  } else if (!STAMPS_TRUST.test(three.src)) {
    // 061's body: recording lineage — and stamping no declared trust.
    // It calls the 1-argument stamp, so the row takes the key's kind
    // whatever the event declared. The 2-argument body is 060's.
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, and the 3-argument body records the tags' lineage with the write (061), but it is from before migration 073 (${pre("073", "061")}): the trust a capture declares never reaches the row — a page the operator's key declares ingested reads as the operator's — and a payload's metadata.trust above the key is dropped without being filed (SMD-1724)${andTwo}${andOthers}`,
        applyLast("."));
  } else if (!KEEPS.test(three.src)) {
    // 073's body: stamping the declared trust — and merging a capture-only
    // key's re-capture into the row it lands on (SMD-2539).
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present, and the 3-argument body stamps the trust the write declares (073), but it is from before migration 080 (${pre("080", "073")}): a capture-only key's re-capture of text another key wrote merges its metadata and source into that thought and moves its updated_at — an alteration the capture scope rules out (SMD-2539)${andTwo}${andOthers}`,
        applyLast("."));
  } else if (twoWhy) {
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present and the 3-argument body is 080's, but the 2-argument body is not ${twoNot} — ${twoWhy}${andOthers}`,
        applyLast(" — the last definer of the 2-argument form as well."));
  } else if (fourNoKeep) {
    add("atomic capture", "warn",
        `the 2- and 3-argument upsert_thought present and both are 080's, but the 4-argument body — the windowed capture the servers call for a long text — is from before migration 080 (an earlier file's 4-argument body re-applied by hand: 007, 013 or 061): a capture-only key's re-capture of a long text another key wrote replaces that thought's windows (SMD-2539)${andOthers}`,
        applyLast(" — the last definer of the 4-argument form as well."));
  } else {
    add("atomic capture", "ok", `the 2- and 3-argument upsert_thought present, both shipped — the 3-argument body (080's) carries 022's rule, so a re-capture's windows stay only while the label vouches for them, 025's provenance envelope, the fingerprint lock, so a capture and an edit of one text are serialised, and writes provenance on a first capture only, so no capture can close a supersession loop, and both carry the write event (046) and append it first, projecting the row from it (060); the 3-argument body records the tags' lineage with the write (061); both stamp the trust the write declares, never above the key (073); every form leaves a row a capture-only key re-captures as it is, but for a vector it lacks (080); the 2-argument body (080's) refuses a non-object payload (005) and takes the lock${andOthers}`);
  }

  // The privileges the capture path's SECURITY INVOKER writers need to run
  // as their caller, checked as one set: every windowed capture INSERTs —
  // and since 022, on a re-capture the label does not vouch for, DELETEs —
  // thought_chunks, every edit with content replaces those rows, and 008's
  // trigger INSERTs thought_audit on every capture, edit and delete. So a
  // role granted `thoughts` alone, as the guide's grant step gives, fails
  // its first windowed capture on thought_chunks and its first capture of
  // any kind on the audit trigger. CAPTURE_WRITES is db/grants.mjs's list,
  // the one shared with `migrate.ts --grant` and db/README.md's grants
  // section. Schema-qualified and gated on presence: the text form of
  // has_table_privilege RAISES for a relation it cannot see, so a table
  // absent before its migration is skipped, not failed. Its own
  // boundary all the same (SMD-2062), as the other rows that read a
  // table rather than the catalog have: a read here that raises anyway —
  // to_regclass('public.…') does for a role with no USAGE on public —
  // is this row's warning, not every later check's skip. The role's
  // name is the vector probe's, outside it: the isolation check's
  // remedy names it too.
  const { role, role_ident: ident } = vec as { role: string; role_ident: string };
  const { CAPTURE_WRITES, EXTRACTION_TRIGGER_WRITES } = await import("../../../db/grants.mjs");
  try {
    // 016's enqueue trigger fires AFTER INSERT OR UPDATE OF content on
    // thoughts and runs as the calling role. It reads ob1_config on EVERY
    // capture — unconditionally, before it even looks at the key — and, while
    // entity_extraction_key is set, upserts a thought_work_claims row. So the
    // trigger's mere presence makes SELECT on ob1_config a hard capture-path
    // requirement, and a set key adds thought_work_claims SELECT/INSERT/UPDATE
    // (the upsert reads the conflict: SMD-3306 PR 5, review pass 2). The
    // trigger is read via pg_trigger (tgrelid = to_regclass, so an absent
    // thoughts matches nothing rather than raising); the key inside CASE
    // guards, so has_table_privilege — which raises for a relation it cannot
    // see — is reached only when the trigger, hence 006's ob1_config, exists.
    // 113's subject-pool trigger (SMD-3306) has 016's shape: its own
    // ob1_config read on every capture, and a work-claim upsert while
    // ob1_config.subject_pool_key names a pool.
    const [{ triggerPresent, poolTriggerPresent, canReadConfig }] = (await sql`
            SELECT EXISTS (SELECT 1 FROM pg_trigger
                            WHERE tgrelid = to_regclass('public.thoughts')
                              AND tgname = 'thoughts_entity_extraction' AND NOT tgisinternal) AS "triggerPresent",
                   EXISTS (SELECT 1 FROM pg_trigger
                            WHERE tgrelid = to_regclass('public.thoughts')
                              AND tgname = 'thoughts_subject_pool' AND NOT tgisinternal) AS "poolTriggerPresent",
                   CASE WHEN to_regclass('public.ob1_config') IS NOT NULL
                        THEN has_table_privilege('public.ob1_config', 'SELECT') ELSE false END AS "canReadConfig"`) as
      { triggerPresent: boolean; poolTriggerPresent: boolean; canReadConfig: boolean }[];
    // Read the keys in their own statement, run only when the role can SELECT
    // ob1_config — an uncorrelated `(SELECT … FROM ob1_config)` in the query
    // above would become an InitPlan Postgres evaluates regardless of any
    // CASE guard, raising `permission denied` for a role without that SELECT
    // and taking every later check down with it. When a trigger is present
    // but the role cannot read the keys, extraction and the subject pool are
    // treated as off — but ob1_config SELECT is still required below (the
    // triggers read it), so the role is refused for that, not blessed. Schema-qualified, as the
    // privilege it is gated on was tested: a bare ob1_config resolves
    // through the role's search_path, and a role that may read the table
    // without public on its path read "relation does not exist" (SMD-2062).
    let ek: string | null = null;
    let sk: string | null = null;
    if (canReadConfig) {
      const rows = (await sql`SELECT key, value FROM public.ob1_config WHERE key IN ('entity_extraction_key', 'subject_pool_key')`) as { key: string; value: string | null }[];
      ek = rows.find((r) => r.key === "entity_extraction_key")?.value ?? null;
      sk = rows.find((r) => r.key === "subject_pool_key")?.value ?? null;
    }
    const extracting = triggerPresent && canReadConfig && typeof ek === "string" && ek !== "";
    const pooling = poolTriggerPresent && canReadConfig && typeof sk === "string" && sk !== "";
    // What the 016 and 113 triggers add to the capture path when present:
    // their ob1_config read always, the work-claim upsert while extraction is
    // on or a subject pool is named.
    const conditional = triggerPresent || poolTriggerPresent
      ? [{ table: "ob1_config", privilege: "SELECT", since: "016" }, ...(extracting || pooling ? EXTRACTION_TRIGGER_WRITES : [])]
      : [];
    // 046's audit trigger reads ob1_agents as the caller; 025's does not. The
    // capture set lists the SELECT (db/README.md's table, --grant), and the
    // check requires it only while the body that reads it is installed — a
    // brain still at 044 under this server writes without it, and the
    // `audit events` check says so (second review pass). Read from pg_proc
    // by its sentinel, as the capture-body checks read theirs.
    // Since 055 the rule (and its sentinel) live in ob1_append_thought_event,
    // which the trigger calls; a brain before 055 has it in the trigger.
    const auditBodies = (await sql`
            SELECT p.proname AS name, p.prosrc AS src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname IN ('thoughts_write_audit', 'ob1_append_thought_event')`) as { name: string; src: string }[];
    const auditReadsAgents = keyRuleHolds(String(auditBodies.find((b) => b.name === "thoughts_write_audit")?.src ?? ""), String(auditBodies.find((b) => b.name === "ob1_append_thought_event")?.src ?? ""));
    // SELECT on thought_audit is asked of a brain with 055's append: its
    // INSERT ... RETURNING reads the row it inserts (and since 060 the
    // trigger's check and the projector read the event). Before 055 the
    // trigger inserted with no RETURNING, so a brain without the function
    // is not told to grant it — as ob1_agents is gated on 046's body.
    const auditReturns = auditBodies.some((b) => b.name === "ob1_append_thought_event");
    const required = [...CAPTURE_WRITES.filter((w) =>
      (w.table !== "ob1_agents" || auditReadsAgents)
      && (w.table !== "thought_audit" || w.privilege !== "SELECT" || auditReturns)), ...conditional];
    const reqTables = required.map((w) => w.table);
    const reqPrivs = required.map((w) => w.privilege);
    const privRows = (await sql`
            WITH req AS (
              SELECT tbl, priv
                FROM unnest(${sql.array(reqTables, "TEXT")}::text[], ${sql.array(reqPrivs, "TEXT")}::text[]) AS r(tbl, priv)
            ), present AS (
              SELECT DISTINCT tbl, to_regclass('public.' || tbl) IS NOT NULL AS ok FROM req
            )
            SELECT req.tbl, req.priv, present.ok AS present,
                   CASE WHEN present.ok THEN has_table_privilege('public.' || req.tbl, req.priv) END AS granted
              FROM req JOIN present USING (tbl)`) as { tbl: string; priv: string; present: boolean; granted: boolean | null }[];
    const grantState = new Map(privRows.map((r) => [`${r.tbl} ${r.priv}`, r.granted]));
    const presentTables = new Set(privRows.filter((r) => r.present).map((r) => r.tbl));
    if (!presentTables.has("thoughts")) {
      add("write privileges", "skip", "not checked — thoughts does not exist (before migration 001)");
    } else {
      // Present tables only, in `required` order (SELECT, INSERT, …), so a
      // GRANT reads the way the guide writes one and names only what is
      // missing — never what the role already holds. Keyed by table, so a
      // table's privileges land in one entry (de-duplicated).
      const missingByTable = new Map<string, string[]>();
      const heldByTable = new Map<string, string[]>();
      for (const w of required) {
        if (!presentTables.has(w.table)) continue;
        const target = grantState.get(`${w.table} ${w.privilege}`) ? heldByTable : missingByTable;
        const into = target.get(w.table) ?? [];
        if (!into.includes(w.privilege)) into.push(w.privilege);
        target.set(w.table, into);
      }
      const absent = reqTables.filter((t, i) => reqTables.indexOf(t) === i && !presentTables.has(t));
      const triggerMiss = (triggerPresent || poolTriggerPresent) && (missingByTable.has("ob1_config") || missingByTable.has("thought_work_claims"));
      // What would fail, by what is missing: the capture path's writers
      // for any capture-path table, and — 042's guard reads and writes
      // thought_facets as the caller on every delete — every delete of a
      // thought for that one, said separately so an operator whose
      // capture succeeds is not told the check was wrong (seventh pass).
      const PROJECTION = ["ob1_ticket_head", "ob1_superseded_by"];
      const GATE = "ob1_source_gate";
      const captureMiss = [...missingByTable.keys()].some((t) => t !== "thought_facets" && t !== GATE && !PROJECTION.includes(t));
      // 046's audit trigger reads the key's kind from ob1_agents as the caller
      // on every write that carries an actor — captures, edits AND deletes
      // — so that one is named with the trigger (SMD-1730).
      const agentsMiss = missingByTable.has("ob1_agents");
      // 055's append reads the audit row it inserts (INSERT ... RETURNING)
      // and since 060 the audit trigger's check and the projector read the
      // event, as the caller on every function-borne write (SMD-2116); the
      // snapshot trigger writes ob1_embedding_snapshot as the caller on
      // every write of a vector.
      const auditReadMiss = (missingByTable.get("thought_audit") ?? []).includes("SELECT");
      const snapshotMiss = missingByTable.has("ob1_embedding_snapshot");
      // 061's vector-lineage trigger and the write functions record
      // derivations as the caller on every capture and edit — and delete
      // a replaced set's or a cleared vector's row (SMD-1731).
      const lineageMiss = missingByTable.has("derivations");
      const fails: string[] = [];
      if (captureMiss) fails.push((triggerMiss
        ? (poolTriggerPresent
          ? "a windowed capture, an edit with content, 008's audit trigger, or 016's and 113's enqueue triggers — which as the caller read ob1_config on every capture, and upsert a work claim while entity extraction is enabled or a subject pool is named —"
          : "a windowed capture, an edit with content, 008's audit trigger, or 016's enqueue trigger — which as the caller reads ob1_config on every capture, and upserts a work claim while entity extraction is enabled —")
        : "a windowed capture, an edit with content, or 008's audit trigger")
        + (agentsMiss ? " (046's audit trigger reads ob1_agents as the caller on every capture, edit and delete that carries an actor)" : "")
        + (auditReadMiss ? " (055's ob1_append_thought_event reads the audit row it inserts — INSERT … RETURNING — and since 060 the audit trigger's check and the projector read the event, as the caller on every capture, edit and delete through the functions)" : "")
        + (snapshotMiss ? " (060's snapshot trigger writes ob1_embedding_snapshot as the caller on every capture or edit that carries a vector)" : "")
        + (lineageMiss ? " (061's vector lineage trigger and the write functions record derivations as the caller on every capture and edit, and drop a replaced set's row)" : ""));
      if (missingByTable.has("thought_facets")) fails.push("every delete of a thought (042's citation guard reads and writes thought_facets as the caller)");
      // 179's queue trigger inserts the thought whose window may move, as the caller, on every pointer write (SMD-2011).
      if (missingByTable.has("ob1_window_queue")) fails.push("a write that sets, moves or clears a supersedes pointer, a delete of a thought that holds one or that one names, and an edit that states or clears an end of a valid window, or a start beside one (179's queue trigger inserts into ob1_window_queue as the caller)");
      // 068's triggers reconcile the node_state projection as the caller on
      // a write of a ticket row or a pointer, and node_lifecycle() reads it:
      // a plain capture returns before touching it (SMD-2256).
      const projectionMiss = PROJECTION.flatMap((t) => missingByTable.get(t) ?? []);
      if (projectionMiss.length) {
        // Split by privilege (first review pass): SELECT alone keeps every
        // lifecycle read working. Any of the four missing breaks the writes
        // that move a key, a status, a watermark or a pointer — the
        // triggers read the tables too (second review pass) — and SELECT
        // missing breaks the reads as well.
        fails.push((projectionMiss.includes("SELECT") ? "every lifecycle read (node_lifecycle, node_state, search_thoughts' prefer_current) and " : "")
          + "a write that moves an issue key, a ticket's status or watermark, or a supersedes pointer — a capture naming supersedes, and a delete of a ticket row or of any thought something supersedes, included"
          + " (068's triggers keep the node_state projection as the caller)");
      }
      // 071's triggers keep node_state's gate as the caller on a source
      // row's write (a delete of a sourced thought included, through its
      // cascade) and on a status move between known and unknown; the
      // dependency reads read it. A plain capture and an edit that moves
      // no status between those two return before touching it (SMD-2267).
      const gateMiss = missingByTable.get(GATE) ?? [];
      if (gateMiss.length) {
        fails.push((gateMiss.includes("SELECT") ? "the reads of node_state's dependency columns that reach the gate (graph-centrality --startable and --decay-blocked, node_dependencies()' gates, a keyed read of sourced or linked thoughts, a generic plan) and " : "")
          + "the writes that keep the gate — a source row's insert, move or delete (a structured pass, and a delete of a thought that has one) and a status_type moving between a known and an unknown one, each needing some of these"
          + " (071's triggers keep node_state's gate as the caller)");
      }
      const why = ` — so ${fails.join(", and ")} would fail`;
      if (missingByTable.size) {
        const phrase = [...missingByTable].map(([t, ps]) => `${ps.join(", ")} on ${t}`).join("; ");
        const grants = [...missingByTable].map(([t, ps]) => `GRANT ${ps.join(", ")} ON ${t} TO ${ident};`).join("  ");
        add("write privileges", "fail",
            `this connection's role (${role}) is missing privileges the capture path's writers need, run as their caller: ${phrase}${why}`,
            grants);
      } else {
        const held = [...heldByTable].map(([t, ps]) => `${ps.join("/")} on ${t}`).join(", ");
        const note = extracting || pooling
          ? ` — ${[extracting ? "entity extraction is enabled" : "", pooling ? "a subject pool is named" : ""].filter(Boolean).join(" and ")}, so the enqueue ${extracting && pooling ? "triggers'" : "trigger's"} work-claim writes are included`
          : "";
        add("write privileges", "ok",
            `${role} holds the capture path's privileges — ${held}${note}${absent.length ? ` (${absent.join(", ")} not yet present)` : ""} (the agent, worker and extraction grants are documented and granted separately — see db/README.md)`);
      }
    }
  } catch (e) {
    // The row's add is its last statement, so a raise here found it unreported.
    add("write privileges", "warn", `could not verify: ${(e as Error).message}`, "The check reads pg_trigger, pg_proc, ob1_config and the capture path's tables in schema public.");
  }

  // 003's missing half (023). A thought without a fingerprint whose key
  // no row holds is a capture doubled in waiting: ON CONFLICT cannot
  // see a NULL, so a capture of that text inserts a second row and
  // search returns both. backfill_content_fingerprints() writes such
  // rows — at 023, and again after a load that inserted into thoughts
  // directly — and the remedy is that one statement, as the table's
  // owner (it holds the updated_at trigger). A NULL row whose key
  // another row holds — a twin, or a stale key — is the state 018
  // leaves after a pass, and stays. A stale key on a row that HAS one
  // doubles on capture too, and is not read here: finding it means
  // hashing every fingerprinted row on every start. The EXISTS stops
  // at the first pending row, so a brain before 023 answers at once;
  // after it the NULL rows are few. Presence first, from the catalog:
  // the table or the column missing must be a skip, and a reference
  // to either in the same statement would raise instead. Its own
  // boundary: a throw here must not report as `atomic capture`.
  try {
    const [t] = (await sql`
            SELECT to_regclass('public.thoughts') IS NOT NULL AS present,
                   EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass('public.thoughts')
                            AND a.attname = 'content_fingerprint' AND NOT a.attisdropped) AS has_column,
                   EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                            WHERE p.proname = 'content_fingerprint_of' AND n.nspname = 'public') AS hash_fn,
                   EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                            WHERE p.proname = 'backfill_content_fingerprints' AND n.nspname = 'public') AS backfill_fn,
                   (SELECT pg_get_userbyid(c.relowner)::text FROM pg_class c WHERE c.oid = to_regclass('public.thoughts')) AS owner`) as
      { present: boolean; has_column: boolean; hash_fn: boolean; backfill_fn: boolean; owner: string | null }[];
    if (!t.present || !t.has_column) {
      add("fingerprint backfill", "skip", `not checked — ${t.present ? "thoughts.content_fingerprint does not exist (before migration 003)" : "thoughts does not exist"}`);
    } else if (!t.hash_fn) {
      add("fingerprint backfill", "skip", "not checked — content_fingerprint_of does not exist (before migration 016)");
    } else {
      // Since 023 the rows without a key have their own partial index
      // (ob1_fp_backfill_idx), so this is an index walk; before it, a
      // pass over the heap, as `schema`'s row count is. The hash behind
      // "pending" is 17 µs a row, so both are bounded to 10,001 NULL
      // rows — a start costs the same on a brain with a million twins as
      // on one with ten — and past the bound the ok says what it did not
      // read. The number is for the message only.
      const [{ nulls: nullsRaw, pending }] = (await sql`
              WITH b AS (SELECT content FROM public.thoughts WHERE content_fingerprint IS NULL LIMIT 10001)
              SELECT (SELECT count(*)::int FROM b) AS nulls,
                     EXISTS (
                       SELECT 1 FROM b x
                        WHERE NOT EXISTS (SELECT 1 FROM public.thoughts h WHERE h.content_fingerprint = public.content_fingerprint_of(x.content))
                     ) AS pending`) as { nulls: number; pending: boolean }[];
      const capped = Number(nullsRaw) > 10000;
      const nulls = capped ? "more than 10,000" : String(nullsRaw);
      const waiting = `${nulls} thought(s) without a fingerprint, at least one whose text no row holds`;
      if (Number(nullsRaw) === 0) {
        add("fingerprint backfill", "ok", "no thought is missing a fingerprint (a stale key on a row that has one is not read here)");
      } else if (pending && !t.backfill_fn) {
        // Ledger-aware, as reembed.ts is for 021: a ledger can say 023
        // while the function is absent (dropped from outside the
        // migrations), and "apply 023" would be a loop — the migrator
        // skips a ledgered file.
        const byHand = `re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — which re-runs every migration in one transaction (OB1_BACKFILL_LIMIT bounds 023's call as on a first apply; stop the server and any worker first).`;
        add("fingerprint backfill", "warn",
            `${waiting}: a capture of that text inserts a second row, since 003's conflict target cannot see a NULL`,
            ledger.has("023")
              ? `The ledger says 023 but backfill_content_fingerprints is absent: ${byHand}`
              : ledgerRead || !ledgerPresent
                ? "Apply db/migrations/023_content_fingerprint_backfill.sql."
                : `Apply db/migrations/023_content_fingerprint_backfill.sql — or, if the ledger already records 023 (${whyUnread}), ${byHand}`);
      } else if (pending) {
        // Which rows these are cannot be read here: a batched upgrade
        // still running, or a load around upsert_thought since 023.
        add("fingerprint backfill", "warn",
            `${waiting} — 023's call has not reached them (a batched upgrade still running, or rows loaded around upsert_thought since): a capture of that text inserts a second row`,
            `As ${t.owner ?? "the table's owner"}: SELECT backfill_content_fingerprints(); — or, keeping each lock short, SELECT backfill_content_fingerprints(10000); until it returns 0, each call its own transaction.`);
      } else {
        add("fingerprint backfill", "ok", capped
          ? "more than 10,000 thought(s) without a fingerprint; of 10,001 sampled, none is waiting — each shares its text with the row that holds it (a twin, or a stale key); the rest were not read, and SELECT backfill_content_fingerprints() settles them if any is (it writes nothing when none is) — reembed.ts --status lists the groups"
          : `${nulls} thought(s) without a fingerprint, each sharing its text with the row that holds it (a twin, or a stale key) — reembed.ts --status lists the groups`);
      }
    }
  } catch (e) {
    add("fingerprint backfill", "warn", `could not verify: ${(e as Error).message}`, "The check reads thoughts, pg_proc and pg_class.");
  }
  return { SIG_SQL, facts, gateBehind, ident, laterFiles, ledger, ledgerPresent, ledgerRead, ledgerRemedy, ledgerUnread, threeArgIs035, whyUnread, writersRemedy };
}

/** What later areas read of this one's: check()'s return, which index.ts's run() spreads over the base. */
export type Out = Awaited<ReturnType<typeof check>>;
