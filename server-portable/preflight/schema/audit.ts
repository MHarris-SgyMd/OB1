/**
 * preflight/schema/audit.ts — the audit trail and its events, lineage, and agent identity (SMD-4720): rows of
 * preflight's direct-connection block, moved from preflight.ts. index.ts's run() calls the areas in order over one
 * connection inside preflight.ts's try, so a throw here lands in its catch: the first of DIRECT_CHECKS not yet
 * reported warns with the error, and each later one is skipped as not reached.
 */

import { type PartsStanding, consolidatePassKey, partsClaimsFor, partsStanding } from "../../consolidate-decide.ts";
import { REAPPLY_COMMAND } from "../../../db/plan-config.mjs";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";
import { APPLY_046, APPLY_060, APPLY_061, PART_DECISIONS_FILE, WINDOW_READS_FILE, keyRuleHolds } from "./shared.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["audit trail", "audit events", "grounding rule", "acquisition", "lineage", "agent identity"];

/**
 * The audit events check's finding where 139's table stands and the refusal
 * trigger lacks 139's redact arm (its sentinel), and its remedy: 139, then
 * 144 where 144's renamed body stands (SMD-5098). 055 re-applied by hand
 * reads as a brain before 060, and 060 holds no refusal trigger, so its
 * remedy named none; and a gate put back with every other body shipped read
 * as healthy before this.
 */
const PRE139 = "the refusal trigger's body is from before 139 (055, 046 or an earlier file re-applied by hand): it refuses the UPDATE with which a forget redacts the forgotten thought's audit rows, so every forget fails";

const APPLY_139 = "Apply db/migrations/139_forget_thought.sql.";

const APPLY_139_144 = "Apply db/migrations/139_forget_thought.sql, then db/migrations/144_forget_thought_definer.sql — 144 last defines forget_thought and ob1_forgetting, which 139 also holds, so 139 alone puts back a forget that runs as its caller and a reading of the forget's setting that can raise in every guard that asks.";

/** 139 then 144 where 181 stands (SMD-5472): 181 last defines forget_thought, which 144 holds, so it follows. */
const APPLY_139_144_181 = "Apply db/migrations/139_forget_thought.sql, then db/migrations/144_forget_thought_definer.sql — 144 last defines ob1_forgetting and makes forget_thought run as its owner, which 139 also holds, so 139 alone puts back a forget that runs as its caller and a reading of the forget's setting that can raise in every guard that asks. Then apply db/migrations/181_forget_and_support.sql — it last defines forget_thought, which 144 also holds, so 144 alone puts back a forget that names no support record resting on the forgotten thought.";

const APPLY_055 = "Apply db/migrations/055_capture_event_payload.sql.";

const APPLY_063 = "Apply db/migrations/063_rebuild_derived.sql.";

const APPLY_066 = "Apply db/migrations/066_lineage_excludes_candidates.sql.";

const APPLY_067 = "Apply db/migrations/067_pass_settles_stale.sql, then db/migrations/150_rebuild_requeues_tags.sql — 150 last defines rebuild_derived (on 067's body), so 067 alone puts back a body that requeues no stale tags row.";

const APPLY_110 = "Apply db/migrations/110_listing_pages.sql.";

const APPLY_079 = "Apply db/migrations/079_linked_tickets_not_paired.sql.";

/**
 * 063 also holds rebuild_derived, derivation_descendants and
 * ob1_record_derivation, which the settled parts' file last defines
 * (SMD-4446: rebuild_derived on 150's body, which is 067's with the tags'
 * arm): 063 re-applied by hand puts all three back, and 067 applied alone
 * after it leaves them knowing no part — a moved text sets no pending part
 * stale, and the lineage writer refuses the kind, so a part's write fails —
 * and requeueing no stale tags row. So where the parts' table stands, 067's
 * remedy names that file after it, in place of 150, whose body it carries.
 * On a brain from before the file the remedy is APPLY_067's, and the
 * migrator applies the file in its turn: its guard would refuse a hand
 * apply ahead of 114. The stale parts' file is named after it (review pass
 * 2): 151 applied by hand writes its three catalog comments as it first had
 * them, naming no removal of a part, and that file amends them.
 *
 * That file also defines thought_validity, and the partly settled file
 * defines it last (SMD-4446 PR 3c-3). So where 164's read of the parts
 * standing on a thought is there, the chain ends at the partly settled file
 * (APPLY_067_MARK; review pass 1 of PR 3c-3: the chain ended at the stale
 * parts' file, and following it left a validity read without the mark, which
 * preflight's own validity row, reading the function's presence, called ok).
 * Between 151 and 164 it ends where it did: the partly settled file's guard
 * would refuse a hand apply ahead of 164, and the migrator applies it in turn.
 */
// The two chains from their pieces (review pass 3 of PR 3c-3: the second retyped the first but for a file and a clause).
const APPLY_067_CHAIN = "Apply db/migrations/067_pass_settles_stale.sql, then db/migrations/151_settled_parts.sql, then db/migrations/154_stale_parts.sql";

const APPLY_067_WHY = " — 151 last defines rebuild_derived (on 150's body, and so 067's), derivation_descendants and ob1_record_derivation, which 063 also holds, so 067 alone leaves bodies that requeue no stale tags row and know no settled part: a moved text sets no pending part stale and a part's write is refused; ";

const APPLY_067_COMMENTS = "154 amends three catalog comments 151 writes, which 151 alone leaves naming no removal of a part";

const APPLY_067_RERUN = " (bun migrate.ts --reapply runs every file in order).";

// Between 151 and 164 the chain ends at 154. So it does on a brain past 164 whose read of the parts was dropped, which
// the schema alone cannot tell from it: there the ledger records 165, and 154 by hand would put back a validity read
// without the mark (review pass 3 of PR 3c-3). The last sentence says which remedy is that brain's.
const APPLY_067_PARTS = `${APPLY_067_CHAIN}${APPLY_067_WHY}and ${APPLY_067_COMMENTS}${APPLY_067_RERUN} Where the ledger records 165, 154 by hand leaves a validity read without the partly settled mark: take that re-run.`;

const APPLY_067_MARK = `${APPLY_067_CHAIN}, then db/migrations/165_partly_settled.sql${APPLY_067_WHY}${APPLY_067_COMMENTS}; and 165 last defines thought_validity, which 154 also defines, so 154 applied by hand leaves a validity read without the partly settled mark until 165 follows it${APPLY_067_RERUN}`;

// shared.ts's docblock on PART_DECISIONS_FILE says why this sentence follows 151.
const THEN_PART_DECISIONS = ` Then apply db/migrations/${PART_DECISIONS_FILE}: it last defines review_settled_part, under one more argument, and 151 applied by hand makes its six-argument form again beside that one, where a decision called with six arguments or fewer is refused as not unique.`;

// SMD-2011 PR 2a: where 183's window read stands (ob1_windows_of), the chain's 165 is no longer thought_validity's last
// definer, and 165 applied by hand puts back a read without the valid window: there the chain's sentence says 165
// defines it, not last defines it, and this sentence follows.
const THEN_WINDOW_READS = ` Then apply db/migrations/${WINDOW_READS_FILE}: it last defines thought_validity (165's read, with the valid window beside the validity state), so 165 applied by hand leaves a read without the window.`;

/**
 * 067's by-hand remedy, by what the schema holds: the parts' table (151), 164's read of the parts standing on a
 * thought, the part decisions' form of the decision, and 183's window read.
 */
const apply067 = (hasParts: boolean, hasPartsOn: boolean, hasPartDecisions: boolean, hasWindows: boolean): string =>
  (!hasParts ? APPLY_067 : `${hasPartsOn ? (hasWindows ? APPLY_067_MARK.replace("165 last defines thought_validity", "165 defines thought_validity") : APPLY_067_MARK) : APPLY_067_PARTS}${hasPartDecisions ? THEN_PART_DECISIONS : ""}${hasPartsOn && hasWindows ? THEN_WINDOW_READS : ""}`);

/** The most capture rows without content the `audit events` census derives one by one; above it the line says "at least" and the pass is the remedy (SMD-2115). */
const PAYLOAD_CENSUS_BOUND = 2000;

export async function check(ctx: Context, s: Base & Pick<CaptureOut, "gateBehind" | "laterFiles" | "ledgerRemedy">): Promise<void> {
  const { add, env, resolvedEmbed } = ctx;
  const { accessKeys, sql, gateBehind, laterFiles, ledgerRemedy } = s;
  /**
   * The audit trail, treated as fatal for the same reason migration 004 is:
   * without it the server runs and captures succeed, and the only symptom
   * is history that was never recorded. Audit cannot describe events that
   * predate it, so serving unaudited for a week is a week that can never
   * be reconstructed — worse than a crashloop, which is at least visible.
   *
   * Checking the TRIGGER rather than the table: the table alone would pass
   * while nothing wrote to it.
   */
  const audit = await sql`
          SELECT count(*)::int AS c FROM pg_trigger
          WHERE tgname = 'thoughts_audit' AND NOT tgisinternal`;
  if (Number(audit[0].c) >= 1) add("audit trail", "ok", "thoughts_audit trigger present");
  else add("audit trail", "fail", "the thoughts_audit trigger is missing — mutations would go unrecorded",
           "Apply db/migrations/008_thought_audit.sql.");

  /**
   * 046's event shape (SMD-1730): the columns the log of record carries
   * beyond 008's and 010's; the trigger body that derives actor_kind and
   * trust from the key and stamps the event (its sentinel); the refusal
   * trigger's one lawful amendment (its sentinel). The columns are FATAL
   * as the trail is: 046's upsert_thought and update_thought fire a
   * trigger that INSERTs into them, so without them every write through
   * this server fails. An older body over the columns is a WARN: writes
   * go through and every row records an unknown kind and no event — the
   * backfill fills the kind later, the event is lost. 055's payload
   * (SMD-2115): the trigger body that carries a capture's content and an
   * update's key move (its sentinel) — an older body over 055's schema is
   * a WARN of the same kind: the log cannot rebuild what those rows
   * describe, the payload backfill fills the captures later, the key
   * moves are lost. Then the census: keys nobody has classified and rows
   * waiting on one, and capture rows still without content, with the
   * remedy — a WARN, since NULL is the honest value until the operator
   * says; a capture row nothing derives for (its thought gone without a
   * tombstone) is named in the ok line, not a warning to carry forever.
   */
  try {
    const EVENT_COLUMNS = ["actor_kind", "trust", "origin", "stance", "cites", "valid_from", "valid_until", "backfilled_at"];
    // The eight names spelled into the query, not bound as an array: Bun's
    // SQL binds a JS array to ANY() as one text value (SMD-1803's trap).
    // From pg_attribute, which shows every role the columns:
    // information_schema shows a role none of a table it holds no
    // privilege on, and told a reader to re-apply 046 (SMD-2238).
    const evCols = (await sql`
            SELECT a.attname AS c FROM pg_attribute a
              JOIN pg_class r ON r.oid = a.attrelid JOIN pg_namespace n ON n.oid = r.relnamespace
            WHERE n.nspname = 'public' AND r.relname = 'thought_audit' AND a.attnum > 0 AND NOT a.attisdropped
              AND a.attname IN ('actor_kind', 'trust', 'origin', 'stance', 'cites', 'valid_from', 'valid_until', 'backfilled_at')`) as { c: string }[];
    const missingCols = EVENT_COLUMNS.filter((c) => !evCols.some((r) => r.c === c));
    const bodies = (await sql`
            SELECT p.proname AS name, p.prosrc AS src
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname IN ('thoughts_write_audit', 'thought_audit_refuse_mutation', 'ob1_append_thought_event')`) as { name: string; src: string }[];
    const trigSrc = String(bodies.find((b) => b.name === "thoughts_write_audit")?.src ?? "");
    const refuseSrc = String(bodies.find((b) => b.name === "thought_audit_refuse_mutation")?.src ?? "");
    // 046's rule — the kind from the key, never the payload — stands in
    // ob1_append_thought_event since 055 and in the trigger before it;
    // the trigger names the sentinel either way, so the rule is read
    // where it lives, not where it is mentioned (cold read, SMD-2115's
    // first review pass).
    const appendSrc = String(bodies.find((b) => b.name === "ob1_append_thought_event")?.src ?? "");
    const keyRule = keyRuleHolds(trigSrc, appendSrc);
    const [{ tableThere }] = (await sql`SELECT to_regclass('public.thought_audit') IS NOT NULL AS "tableThere"`) as { tableThere: boolean }[];
    if (!tableThere) {
      // No table: nothing here predates 046 in particular, and the `audit
      // trail` check above has already refused for 008 (fourth review pass).
      add("audit events", "skip", "not checked — thought_audit is missing; the audit trail check names 008");
    } else if (missingCols.length && keyRule) {
      // 046's trigger INSERTs into the columns: dropped from under it, every
      // capture, edit and delete fails in the trigger.
      add("audit events", "fail",
          `thought_audit lacks ${missingCols.length} of 046's eight columns (${missingCols.join(", ")}) while the audit trigger is 046's, which writes them — every capture, edit and delete would fail in the trigger`,
          ledgerRemedy("046", APPLY_046));
    } else if (missingCols.length) {
      // A brain from before 046 under this server: 025's trigger writes 008's
      // and 010's columns, the servers send no event, so every write goes
      // through — recording no kind, trust, door or event (first review pass:
      // the first draft called this a failure it is not).
      add("audit events", "warn",
          `thought_audit lacks ${missingCols.length} of 046's eight columns (${missingCols.join(", ")}) — the brain predates migration 046: writes go through, and every row records no kind, trust, door or event until it is applied`,
          ledgerRemedy("046", APPLY_046));
    } else if (!keyRule) {
      add("audit events", "warn",
          "the columns are there but the audit trigger's body is from before 046 (025 or an earlier file re-applied by hand): every write records an unknown kind, no door and no event — the backfill can fill the kind and the door later, the event is lost",
          ledgerRemedy("046", APPLY_046));
    } else if (!/ob1:audit-amend-fills-null-only/.test(refuseSrc)) {
      add("audit events", "warn",
          "the refusal trigger's body is from before 046 (008 re-applied by hand): every UPDATE of thought_audit is refused, the backfill's included, so rows written before a key was classified can never gain their kind",
          ledgerRemedy("046", APPLY_046));
    } else {
      // 055's sentinel (SMD-2115): the body that carries a capture's
      // content and an update's key move. Without it — 055 not yet
      // applied (a brain at 053 under this server), or 046 re-applied
      // by hand over 055 — writes go through, the kind and the event
      // are recorded, and the log cannot rebuild what these rows
      // describe: the payload backfill fills the captures later, the
      // key moves are lost for good. Said BESIDE the census, not instead
      // of it (cold read, first review pass: the first draft's rung sat
      // in this ladder and a brain at 053 lost its kind census), and the
      // payload census below is skipped on such a brain, whose schema
      // has no ob1_capture_payload to derive with.
      const pre055 = !/ob1:capture-event-carries-content/.test(trigSrc);
      const PRE055 = "the audit trigger's body is from before 055 (migration 055 not yet applied, or 046 re-applied by hand): a capture records no content and an update no key move, so the log alone cannot rebuild those thoughts — backfill_thought_payloads fills the captures later, the key moves are lost";
      // 060's sentinel (SMD-2116): the trigger that checks a projected
      // row against its event under ob1.projecting. Without it — 060 not
      // yet applied, or 055 re-applied by hand over it — the trigger
      // derives the event after every write and checks nothing; the
      // write functions of 060, if they stand, would append an event
      // the trigger then appended AGAIN from the projected row (the
      // atomic capture check names their body). Said beside the census
      // as 055's rung is.
      const pre060 = !pre055 && !/ob1:projection-checked-against-its-event/.test(trigSrc);
      const PRE060 = "the audit trigger's body is from before 060 (migration 060 not yet applied, or 055 re-applied by hand): it derives the event after the write and checks no projected row against its event — with 060's write functions standing, every function-borne write would be recorded twice (SMD-1997, step 2)";
      // The census names what waits, not only how many: the names the
      // waiting rows carry that no classified key answers to (the
      // set_agent_kind the remedy asks for), and the rows whose key IS
      // classified since and want only the backfill (run-it, first review
      // pass: a brain with 9,008 waiting rows and no unclassified key was
      // told to classify "<label>").
      // One pass over the waiting rows — 046's partial index on them, by
      // name — resolving each as the backfill does (by id, else by name,
      // through ob1_registry_kind), so "waiting only on the backfill" is
      // what the backfill would fill (second review pass: three scans,
      // and a by-name count that promised a fill the id refused).
      // Grouped by writer before the lookup, so the cost is one resolution
      // per distinct (id, name) pair, not per waiting row; and an
      // unclassified key counts only while it still holds an unrevoked
      // key — a key retired through revoke_agent_key (010) can never write
      // again and must not keep the warning lit (third review pass).
      const [census] = (await sql.unsafe(`
              WITH waiting AS (
                SELECT a.canonical_agent_id AS agent, a.actor_name AS name, count(*)::int AS n
                  FROM thought_audit a
                 WHERE a.actor_kind IS NULL AND (a.actor_name IS NOT NULL OR a.canonical_agent_id IS NOT NULL)
                 GROUP BY 1, 2),
              -- A row with an id and no name is named by the registry's label
              -- for that id, which set_agent_kind takes; only an id the
              -- registry has no row for is named as the id (seventh review
              -- pass: the remedy said set_agent_kind('<label>') and showed a uuid).
              resolved AS (
                SELECT COALESCE(w.name, (SELECT g.label FROM ob1_agents g WHERE g.canonical_agent_id = w.agent), 'agent ' || w.agent::text) AS name,
                       w.n, ob1_registry_kind(w.agent, w.name) IS NOT NULL AS fillable
                  FROM waiting w),
              -- An unclassified key: a registry row with no kind, an unrevoked
              -- digest, and no write of its own that resolves by name — a key
              -- renamed in the env and pre-classified under its new name keeps
              -- its old row unclassified when 010's rename meets label_conflict,
              -- while every write it makes resolves through the name (fifth
              -- review pass); 010's agent index makes the row read cheap.
              unclassified AS (
                SELECT g.label FROM ob1_agents g
                 WHERE g.kind IS NULL
                   AND EXISTS (SELECT 1 FROM ob1_agent_keys k WHERE k.canonical_agent_id = g.canonical_agent_id AND k.revoked_at IS NULL)
                   -- The names first, then the lookup once per name, not once
                   -- per row (sixth review pass: a key with a million writes
                   -- probed the registry a million times). OFFSET 0 is the
                   -- fence: without it the planner pushes the STABLE lookup
                   -- down through the DISTINCT onto every row — the sixth
                   -- pass's rewrite changed nothing until measured (run-it,
                   -- seventh review pass: 1.7 s → 0.17 s at a million rows).
                   AND NOT EXISTS (SELECT 1 FROM (SELECT DISTINCT a.actor_name
                                                    FROM thought_audit a
                                                   WHERE a.canonical_agent_id = g.canonical_agent_id AND a.actor_name IS NOT NULL
                                                  OFFSET 0) d
                                    WHERE ob1_registry_kind(NULL, d.actor_name) IS NOT NULL))${pre055 ? "" : `,
              -- 055's payload (SMD-2115): the capture rows still without
              -- content, read through 055's partial index on exactly them —
              -- empty on a brain whose pass has run and whose every capture
              -- derives — bounded, ordered as the
              -- index is so the planner takes it with stale statistics too
              -- (run-it, first review pass: a seq scan the first start after
              -- the migration), and each one derived as the backfill derives
              -- it, so the line can say how many the pass would fill and how
              -- many nothing derives for (a thought gone without a tombstone:
              -- named, not a warning carried on every start). Above the bound
              -- the derivation is skipped and the count says "more than".
              payload AS (
                SELECT a.thought_id, a.created_at, a.seq
                  FROM thought_audit a
                 WHERE a.action = 'capture' AND NOT COALESCE(a.diff ? 'content', false)
                   AND jsonb_typeof(COALESCE(a.diff, '{}'::jsonb)) = 'object'
                 ORDER BY a.created_at, a.seq
                 LIMIT $1),
              derivable AS (
                SELECT count(*)::int AS n
                  FROM payload p CROSS JOIN LATERAL ob1_capture_payload(p.thought_id, p.created_at, p.seq) d
                 WHERE d.content IS NOT NULL AND (SELECT count(*) FROM payload) <= $2)`}
              SELECT (SELECT count(*)::int FROM unclassified) AS unclassified,
                     (SELECT string_agg(label, ', ' ORDER BY label) FROM unclassified) AS labels,
                     COALESCE(sum(n), 0)::int AS awaiting,
                     COALESCE(sum(n) FILTER (WHERE fillable), 0)::int AS fillable,
                     (SELECT string_agg(nm, ', ' ORDER BY nm) FROM (SELECT DISTINCT name AS nm FROM resolved WHERE NOT fillable LIMIT 8) s) AS unnamed,
                     ${pre055 ? "0 AS payload, 0 AS recoverable" : "(SELECT count(*)::int FROM payload) AS payload, (SELECT n FROM derivable) AS recoverable"}
                FROM resolved`, pre055 ? [] : [PAYLOAD_CENSUS_BOUND + 1, PAYLOAD_CENSUS_BOUND])) as Record<string, unknown>[];
      const unclassified = Number(census.unclassified), awaiting = Number(census.awaiting), fillable = Number(census.fillable);
      const payload = Number(census.payload), recoverable = Number(census.recoverable);
      const overBound = payload > PAYLOAD_CENSUS_BOUND;
      // What the payload census says beside the kind census, and its remedy.
      const payloadClause = overBound
        ? `more than ${PAYLOAD_CENSUS_BOUND.toLocaleString("en-US")} capture event(s) carry no content (written before migration 055, or under a re-applied 046)`
        : `${payload} capture event(s) carry no content (written before migration 055, or under a re-applied 046)${payload > recoverable ? `, ${payload - recoverable} of them with nothing to derive from — the thought gone without a tombstone` : ""}${payload > 0 && recoverable > 0 ? ` — ${recoverable} of them the payload backfill fills` : ""}`;
      const payloadFinding = payload > 0 && (overBound || recoverable > 0);
      const PAYLOAD_REMEDY = "As the owner (the pass amends thought_audit), SELECT backfill_thought_payloads(); fills them from the first content-moving update, the tombstone or the live row, and reports any row nothing derives for (db/README.md).";
      const PAYLOAD_REMEDY_THEN = "Then, as the owner (the pass amends thought_audit), SELECT backfill_thought_payloads(); fills the capture events written before 055 from the first content-moving update, the tombstone or the live row, and reports any row nothing derives for (db/README.md).";
      const apply055 = ledgerRemedy("055", APPLY_055);
      const THEN_APPLY_055 = ` Then, ${apply055.charAt(0).toLowerCase()}${apply055.slice(1)}`;
      const apply060 = ledgerRemedy("060", APPLY_060);
      const THEN_APPLY_060 = ` Then, ${apply060.charAt(0).toLowerCase()}${apply060.slice(1)}`;
      // 139's redact arm (SMD-5098): where 139's table stands and the
      // refusal trigger lacks it, every forget fails. Said beside every
      // finding, as 055's and 060's rungs are. The 055 and 060 remedies
      // name 139 already (ledgerRemedy), so only the arms whose remedy
      // names neither add 139's own (apply139).
      const GATE = gateBehind ? `; and ${PRE139}` : "";
      const apply139 = ledgerRemedy("139", laterFiles.has144 ? (laterFiles.has181 ? APPLY_139_144_181 : APPLY_139_144) : APPLY_139);
      const THEN_APPLY_139 = gateBehind ? ` Then, ${apply139.charAt(0).toLowerCase()}${apply139.slice(1)}` : "";
      if (unclassified > 0 || awaiting > 0) {
        const needsKinds = unclassified > 0 || Boolean(census.unnamed);
        // The payload census's finding — or the pre-055 body — rides the
        // same line, message AND remedy (cold read, first review pass: the
        // first draft appended the remedy and dropped the clause).
        add("audit events", "warn",
            `${unclassified} key(s) with no kind${unclassified ? ` (${census.labels})` : ""} and ${awaiting} audit row(s) naming a key with no kind${census.unnamed ? ` (names: ${census.unnamed})` : ""}${fillable ? `, ${fillable} of them naming a key classified since — waiting only on the backfill` : ""} — every write through an unclassified key is recorded with actor_kind and trust unknown, which every read built on them will say${pre055 ? `; and ${PRE055}` : pre060 ? `; and ${PRE060}${payload > 0 ? `; and ${payloadClause}` : ""}` : payload > 0 ? `; and ${payloadClause}` : ""}${GATE}`,
            // The backfill is the owner's call: its pass holds a share lock on
            // ob1_agents, which needs UPDATE there (seventh review pass: the
            // remedy read as a plain SELECT and a connector role following it
            // met a permission error that looked like a grant bug). A name
            // shaped `agent <uuid>` is an id the registry has no row for.
            (needsKinds
              ? "For each name: SELECT set_agent_kind('<label>', '<operator | agent | ingested>'); then, as the owner (the pass amends thought_audit and locks ob1_agents), SELECT backfill_thought_audit_events(); fills the rows already written (db/README.md)."
              : "As the owner (the pass amends thought_audit and locks ob1_agents), SELECT backfill_thought_audit_events(); fills them — every key they name is classified (db/README.md).")
            + (/(^|, )agent [0-9a-f-]{36}/.test(String(census.unnamed ?? "")) ? " A name shaped `agent <uuid>` is an id the registry has no row for: set_agent_kind cannot reach those rows, and they stay unknown." : "")
            + (pre055 ? THEN_APPLY_055 : pre060 ? `${THEN_APPLY_060}${payloadFinding ? ` ${PAYLOAD_REMEDY_THEN}` : ""}` : `${payloadFinding ? ` ${PAYLOAD_REMEDY_THEN}` : ""}${THEN_APPLY_139}`));
      } else if (pre055) {
        add("audit events", "warn", `046's event shape present and every key classified, but ${PRE055}${GATE}`, ledgerRemedy("055", APPLY_055));
      } else if (pre060) {
        add("audit events", "warn", `046's event shape present and every key classified, 055's payload in the capture event, but ${PRE060}${payloadFinding ? `; and ${payloadClause}` : ""}${GATE}`,
            `${ledgerRemedy("060", APPLY_060)}${payloadFinding ? ` ${PAYLOAD_REMEDY_THEN}` : ""}`);
      } else if (payloadFinding) {
        // Every key classified, and captures the log cannot rebuild yet
        // (SMD-2115): the pass is the remedy, and it says what it filled.
        add("audit events", "warn",
            `046's event shape present and every key classified, but ${payloadClause}; the log alone cannot rebuild those thoughts until it runs${GATE}`,
            `${PAYLOAD_REMEDY}${THEN_APPLY_139}`);
      } else if (gateBehind) {
        add("audit events", "warn",
            `046's event shape present and every key classified, 055's payload in every capture event and 060's check on every projected row, but ${PRE139}`,
            apply139);
      } else {
        add("audit events", "ok", `046's event shape present — the columns, the trigger that derives the kind from the key, the one lawful amendment — and every key classified; 055's payload in every capture event${payload > 0 ? ` that has one — ${payload} with nothing to derive it from (the thought gone without a tombstone; the fold names them)` : ""}; 060's check on every projected row`);
      }
    }
  } catch (e) {
    const msg = (e as Error).message;
    // The census SELECTs thought_audit and ob1_agents; the hard capture set
    // grants INSERT on the one and SELECT on the other, so a role granted
    // exactly that set cannot run it — not a warning about the brain
    // (second review pass, run-it): the community group's SELECT, which
    // --grant issues, is what lets this role read the log it writes.
    if (/permission denied/i.test(msg)) {
      // The table the denial names, not a guess: thought_audit's SELECT is
      // the community group's, ob1_agents' the capture group's since 046
      // (run-it, third review pass: the remedy named the wrong one).
      const denied = /permission denied for table (\w+)/i.exec(msg)?.[1] ?? "thought_audit";
      // The group each table the census reads belongs to, as db/grants.mjs's
      // ROLE_GRANTS has them (fifth review pass: ob1_agent_keys is the
      // server group's, and was sent to the community group).
      // thoughts joined the census with 055 (ob1_capture_payload reads the
      // live row); the fallback is a whole clause, not a fragment (run-it,
      // SMD-2115's first review pass: "— a row of, which").
      const group = denied === "ob1_agents" ? "the capture group's row since 046"
        : denied === "ob1_agent_keys" ? "the server group's row"
        : denied === "thought_audit" ? "the community group's row"
        : denied === "thoughts" ? "the capture group's row since 001, read by the payload census since 055"
        : denied === "ob1_config" ? "the server group's row since 006, read by the payload census since 055 (the boundary from which seq is exact)"
        : "a row of the grants table";
      add("audit events", "skip", `not checked — this role cannot read the census (${msg}); the shape is checked, the waiting keys are not`,
          `GRANT SELECT ON ${denied} TO <the connector's role>; — ${group}, which migrate.ts --grant issues (db/README.md, Grants for a capturing role).`);
    } else {
      add("audit events", "warn", `could not verify: ${msg}`, "The check reads pg_attribute, pg_proc, ob1_agents and thought_audit.");
    }
  }

  /**
   * The grounding rule (184, SMD-1733): validate_write_event refuses a write that declares its content inferred with
   * nothing it rests on (UNGROUNDED). 184's validator calls ob1_write_event_grounded; 046 re-applied by hand puts its
   * own validator back, which does not and knows no allow_ungrounded: the server still refuses an inferred write that
   * rests on nothing, but one the override lets through fails on the unknown key, and a raw SQL writer's inferred
   * write lands ungrounded (review pass 1: the row said every inferred write lands). A warning. 184's validator without
   * its function, a failure (review pass 3). Before 184, a skip.
   */
  {
    const g = await sql.unsafe(`
            SELECT to_regprocedure('public.ob1_write_event_grounded(jsonb, boolean)') IS NOT NULL AS has_184,
                   (SELECT p.prosrc LIKE '%ob1_write_event_grounded%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.validate_write_event(jsonb)')) AS asks`)
      .then((r) => (r as { has_184: boolean; asks: boolean | null }[])[0], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    if (g instanceof Error) {
      add("grounding rule", "warn", `could not verify: ${g.message}`, "The check reads validate_write_event in pg_proc; the message says why it failed.");
    } else if (g.asks === null) {
      add("grounding rule", "skip", "not checked — validate_write_event does not exist (the audit events row names 046)");
    } else if (!g.has_184 && g.asks) {
      // 184's validator stands and its rule's function does not (review pass 3): every write carrying an event — a
      // trust, a stance — fails calling it.
      add("grounding rule", "fail", "validate_write_event is 184's but ob1_write_event_grounded does not exist: every write that carries a write event (a trust or a stance) fails calling it",
          ledgerRemedy("184", "Apply db/migrations/184_grounding_rule.sql."));
    } else if (!g.has_184) {
      add("grounding rule", "skip", "not checked — ob1_write_event_grounded does not exist (migration 184 not applied): a write the override (allow_ungrounded) lets through fails on a key the event's shape does not have");
    } else if (!g.asks) {
      add("grounding rule", "warn", "validate_write_event is 046's where 184 stands: a re-applied 046 put it back, so a write the override (allow_ungrounded) lets through fails on a key the event's shape does not have, and a raw SQL writer's inferred write lands with nothing it rests on",
          ledgerRemedy("184", "Apply db/migrations/184_grounding_rule.sql."));
    } else {
      add("grounding rule", "ok", "validate_write_event refuses a write that declares its content inferred and names nothing it rests on (UNGROUNDED), save one that says it may stand without (allow_ungrounded)");
    }
  }

  /**
   * How a thought's content was obtained (188, SMD-3895): thought_audit.acquisition, which validate_write_event takes,
   * ob1_write_event_grounded holds to the grounding rule where it is inferred, and ob1_append_thought_event writes.
   * Each was a body a by-hand 046, 055 or 184 puts back without it: the validator's refuses every write that declares
   * an acquisition, the rule's lets an inferred acquisition land with nothing it rests on, the append's records none.
   * And the writers that decide whether a write changing nothing is an event (upsert_thought's inserting forms,
   * update_thought, the audit trigger), each counting acquisition a declared event since 188 (187's bodies carried):
   * one a by-hand 060, 061, 073, 080, 148, 179 or 187 put back records none for such a write (review pass 1). A warning naming each one put back.
   * Before 188 (no column), a skip.
   */
  {
    const a = await sql.unsafe(`
            SELECT (SELECT p.prosrc LIKE '%acquisition%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.validate_write_event(jsonb)')) AS validates,
                   (SELECT p.prosrc LIKE '%acquisition%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.ob1_write_event_grounded(jsonb, boolean)')) AS grounds,
                   (SELECT p.prosrc LIKE '%acquisition%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.ob1_append_thought_event(uuid, text, text, jsonb, jsonb)')) AS appends,
                   (SELECT string_agg(w.name, ', ' ORDER BY w.ord) FROM (VALUES
                       (1, 'upsert_thought(text, jsonb)', 'public.upsert_thought(text, jsonb)'),
                       (2, 'upsert_thought(text, jsonb, vector)', 'public.upsert_thought(text, jsonb, vector)'),
                       (3, 'update_thought', 'public.update_thought(uuid, text, jsonb, vector, jsonb, timestamptz, jsonb, text, jsonb, jsonb, jsonb)'),
                       (4, 'the audit trigger', 'public.thoughts_write_audit()')) AS w(ord, name, sig)
                     LEFT JOIN pg_proc p ON p.oid = to_regprocedure(w.sig)
                    WHERE p.oid IS NULL OR p.prosrc NOT LIKE '%''actor_kind'', ''acquisition''], false)%') AS writers_without`)
      .then((r) => (r as { validates: boolean | null; grounds: boolean | null; appends: boolean | null; writers_without: string | null }[])[0], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    if (!laterFiles.has188) {
      add("acquisition", "skip", "not checked — thought_audit has no acquisition column (migration 188 not applied): a write that declares how its content was obtained is refused on a key the event's shape does not have");
    } else if (a instanceof Error) {
      add("acquisition", "warn", `could not verify: ${a.message}`, "The check reads validate_write_event, ob1_write_event_grounded and ob1_append_thought_event in pg_proc; the message says why it failed.");
    } else if (a.validates && a.grounds && a.appends && a.writers_without === null) {
      add("acquisition", "ok", "a write may declare how its content was obtained (observed, reported, copied, inferred or unknown), recorded on its audit event; an inferred one is held to the grounding rule");
    } else {
      // Each body put back without it, by what it does (a missing function reads as one put back: the rows above name it).
      const lost = [
        ...(a.validates ? [] : ["validate_write_event refuses every write that declares an acquisition, on a key the event's shape does not have"]),
        ...(a.grounds ? [] : ["ob1_write_event_grounded lets an inferred acquisition land with nothing it rests on"]),
        ...(a.appends ? [] : ["ob1_append_thought_event records no acquisition a write declares"]),
        ...(a.writers_without === null ? [] : [`${a.writers_without} record${a.writers_without.includes(",") ? "" : "s"} no acquisition a write changing nothing declares`]),
      ];
      add("acquisition", "warn", `thought_audit.acquisition stands (188) but a re-applied file put back a body without it: ${lost.join("; ")}`,
          ledgerRemedy("188", "Apply db/migrations/188_acquisition.sql."));
    }
  }

  /**
   * Lineage (061, SMD-1731): every derived artifact has a row in
   * `derivations` — the chunk sets, the extractions under each key, the
   * proposals, the vectors. A derived row without one is the fault the
   * epic names (SMD-1729: "an event and its lineage row commit
   * together"), and this is where it is caught: a producer's body from
   * before 061 (re-applied by hand), or a raw writer of the artifact
   * tables. Every SOURCE read is bounded — the first 10,001 rows of each
   * artifact table, whatever their order — and past the bound the ok
   * headline says "read" and the line says the rest were not; a missing
   * row past the bound is not seen (a designed limit, said). The probe
   * side is the lineage table's unique index, or a hash of the kind's
   * rows when the planner prefers it — 26 ms at 24,000 lineage rows,
   * 136 ms at 500,000 (run-it, second review pass) — so a start's cost
   * follows the lineage table, not the artifact tables. (Bounding the
   * RESULT, the first shape, read every table whole on a healthy brain,
   * where nothing matches — cold read, first review pass.) The tags are
   * counted as coverage, not failed: nothing on a
   * row from before 061 says the extractor tagged it, and the file
   * backfilled none. Stale rows (the input's text moved since) are what
   * rebuild_derived (063, SMD-1732) re-derives or hands to the workers;
   * counted, not failed — as are the rows it has marked for a re-run. A
   * lineage row whose ARTIFACT is gone while its thought stands (a raw
   * delete of windows or mentions, a vector cleared under a replay) is
   * the other direction, which 061 did not read and 063's rebuild
   * deletes: a WARN naming `db/rebuild.ts --orphans` (SMD-1732).
   */
  try {
    const [tab] = (await sql`SELECT to_regclass('public.derivations') IS NOT NULL AS present, to_regclass('public.page_sections') IS NOT NULL AS pages`) as { present: boolean; pages: boolean }[];
    if (!tab.present) {
      add("lineage", "fail",
          "the derivations table is missing — every derived artifact (a chunk set, an extraction, a proposal, a vector, the extractor's tags) is written with no record of what it was computed from or how, so nothing can tell a stale one from a current one or re-derive it (SMD-1731)",
          ledgerRemedy("061", APPLY_061));
    } else {
      const BOUND = 10001;
      // Every producer's body: the 3- and 4-argument upsert_thought (the
      // 2-argument form records nothing and is not asked), update_thought,
      // the two record functions and the vector trigger's — six, each
      // carrying 061's sentinel AND the call it vouches for — a body that
      // kept the comment and lost its record line is not current (run-it,
      // third review pass: a mutant's remedy blamed a raw writer); a
      // seventh is an older arity re-applied by hand beside 061's (cold
      // read, second review pass: the probe read two of the six and
      // called the rest "every producer"). The vector trigger must also
      // be ATTACHED and enabled — its function standing alone records
      // nothing (cold read, third review pass).
      // …and 063's three bodies, where 063 has landed (the mark's column
      // stands): the writer clears the mark, the proposal writer replaces
      // a stale row, the candidate filter yields a stale pair. 061 (or
      // 029) re-applied by hand over 063 puts older bodies back that keep
      // 061's sentinel, so the probe above stays green while every mark
      // stands for ever and a stale pair is never replaced (cold read,
      // 063's second review pass: this suite's own ladder proved it).
      const [bodies] = (await sql`
              SELECT bool_and(p.prosrc LIKE '%ob1:derivation-recorded-with-its-artifact%' AND p.prosrc LIKE '%ob1_record_derivation(%') AS records, count(*)::int AS n,
                     EXISTS (SELECT 1 FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace tn ON tn.oid = c.relnamespace
                              WHERE tn.nspname = 'public' AND c.relname = 'thoughts' AND tg.tgname = 'thoughts_record_vector_lineage' AND tg.tgenabled <> 'D') AS trigger_on,
                     EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'derivations' AND column_name = 'stale_since') AS has_063,
                     (SELECT w.prosrc LIKE '%ob1:rerun-clears-the-mark%' FROM pg_proc w WHERE w.oid = to_regprocedure('public.ob1_record_derivation(text, uuid, uuid[], text[], text, jsonb, uuid)')) AS marks_clear,
                     (SELECT w.prosrc LIKE '%supersession_proposals.status = ''stale''%' FROM pg_proc w WHERE w.oid = to_regprocedure('public.record_supersession_proposal(uuid, uuid, text, numeric, text, float, text, uuid, text, text, jsonb)')) AS replaces_stale,
                     (SELECT w.prosrc LIKE '%p.status <> ''stale''%' FROM pg_proc w WHERE w.oid = to_regprocedure('public.consolidation_candidates(uuid, int, float)')) AS yields_stale,
                     -- 067 (SMD-2297), where its settle function stands: rebuild_derived's body reopens a pass-settled proposal
                     -- on a text move (its sentinel); 063 re-applied by hand over 067 puts the body back that keeps every rejected row.
                     to_regprocedure('public.settle_supersession_proposal(uuid, text, jsonb, text, text, text, jsonb, uuid)') IS NOT NULL AS has_067,
                     (SELECT w.prosrc LIKE '%ob1:pass-settled-is-the-pass-to-reopen%' FROM pg_proc w WHERE w.oid = to_regprocedure('public.rebuild_derived(uuid, text, boolean, text[], boolean, boolean)')) AS reopens_settled,
                     -- The settled parts' table (SMD-4446), where its file is applied: that file last defines rebuild_derived, so 067's remedy names it there.
                     to_regclass('public.settled_parts') IS NOT NULL AS has_parts,
                     -- …and 164's read of the parts standing on a thought: where it stands, the partly settled file last
                     -- defines thought_validity, and 067's remedy ends at it (SMD-4446 PR 3c-3, review pass 1).
                     to_regprocedure('public.settled_parts_on(uuid[], int)') IS NOT NULL AS has_parts_on,
                     -- …and the part decisions' form of the decision (SMD-4446 PR 3b-1): where it stands, 151 by hand makes the
                     -- older form again beside it, and 067's remedy is followed by that file.
                     to_regprocedure('public.review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz)') IS NOT NULL AS has_part_decisions,
                     to_regprocedure('public.ob1_windows_of(uuid[])') IS NOT NULL AS has_windows,
                     -- …and whether this role may read the parts' table: the server group's and the worker group's since 151. The census
                     -- reads the parts only then, and says so otherwise: unasked, a role without it lost the whole check.
                     COALESCE(has_table_privilege(to_regclass('public.settled_parts'), 'SELECT'), false) AS reads_parts,
                     -- …and the work claims, which place a waiting part behind a failed one. A server's role holds no SELECT
                     -- there unless extraction or the subject pool is on (EXTRACTION_TRIGGER_WRITES): read unasked, the
                     -- whole check was skipped for it, naming a grant the role is not due (review pass 2).
                     COALESCE(has_table_privilege(to_regclass('public.thought_work_claims'), 'SELECT'), false) AS reads_claims,
                     (SELECT w.prosrc LIKE '%ob1:lineage-excludes-the-pair%' FROM pg_proc w WHERE w.oid = to_regprocedure('public.consolidation_candidates(uuid, int, float)')) AS excludes_lineage,
                     -- 079 (SMD-2448): the candidate body leaves out two tickets Linear links (its sentinel); 063 or 066 re-applied by hand puts one back that does not.
                     (SELECT w.prosrc LIKE '%ob1:linked-tickets-not-paired%' FROM pg_proc w WHERE w.oid = to_regprocedure('public.consolidation_candidates(uuid, int, float)')) AS excludes_tickets,
                     -- 070 (SMD-2313), 109 (SMD-3248), then 110 (SMD-3249): the listing flags a lineage pair, selects a pass and pages
                     -- (three sentinels, in 110's seven-argument form) and stands in one form — 029, 070 or 109 re-applied by hand lands its
                     -- form BESIDE 110's, and a call both take (under three arguments beside 029's, four beside 070's, five beside 109's)
                     -- is then ambiguous (42725, not unique) and fails.
                     (SELECT w.prosrc LIKE '%ob1:listing-flags-the-lineage-pair%' AND w.prosrc LIKE '%ob1:listing-selects-a-pass%' AND w.prosrc LIKE '%ob1:listing-pages%'
                        FROM pg_proc w WHERE w.oid = to_regprocedure('public.list_supersession_proposals(text, int, boolean, text, numeric, timestamptz, uuid)')) AS lists_current,
                     -- …and whether a seven-argument form stands at all: one without the sentinels is not 110's, but its listings work (SMD-3248 review pass 3).
                     to_regprocedure('public.list_supersession_proposals(text, int, boolean, text, numeric, timestamptz, uuid)') IS NOT NULL AS has_current_form,
                     (SELECT count(*)::int FROM pg_proc w JOIN pg_namespace wn ON wn.oid = w.pronamespace WHERE wn.nspname = 'public' AND w.proname = 'list_supersession_proposals') AS listing_forms
                FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
               WHERE ns.nspname = 'public'
                 AND (p.proname IN ('update_thought', 'record_thought_entities', 'record_supersession_proposal', 'ob1_record_vector_lineage')
                      OR (p.proname = 'upsert_thought' AND p.pronargs >= 3))`) as { records: boolean | null; n: number; trigger_on: boolean; has_063: boolean; marks_clear: boolean | null; replaces_stale: boolean | null; yields_stale: boolean | null; has_067: boolean; reopens_settled: boolean | null; has_parts: boolean; has_parts_on: boolean; has_part_decisions: boolean; has_windows: boolean; reads_parts: boolean; reads_claims: boolean; excludes_lineage: boolean | null; excludes_tickets: boolean | null; lists_current: boolean | null; has_current_form: boolean; listing_forms: number }[];
      const producersCurrent = bodies.records === true && Number(bodies.n) === 6 && bodies.trigger_on === true;
      const rebuildOlder = bodies.has_063 && [["ob1_record_derivation", bodies.marks_clear], ["record_supersession_proposal", bodies.replaces_stale], ["consolidation_candidates", bodies.yields_stale]].filter(([, ok]) => ok !== true).map(([name]) => name as string);
      const reopenOlder = bodies.has_067 && bodies.reopens_settled !== true;
      const readsParts = bodies.has_parts && bodies.reads_parts;
      // Where the parts stand is read against the pass's key as this server's settings give it, the key the
      // consolidate pass row calls current, where that key is decide mode's: a judge-mode server reads as one
      // that knows no key, since no decide run skips a thought for a judge-mode claim (partsClaimsFor, review
      // pass 3). And with no claim read where this role may read none.
      const passKey = consolidatePassKey(resolvedEmbed);
      const partsClaims = bodies.reads_claims ? partsClaimsFor(passKey, "$1") : "unread" as const;
      const partsRead = partsStanding(partsClaims, BOUND);
      type Census = { chunks: number; chunk_ids: string[] | null; vectors: number; vector_ids: string[] | null; entities: number; entity_ids: string[] | null; proposals: number; proposal_ids: string[] | null; sections: number; section_ids: string[] | null; relations: number; relation_ids: string[] | null; thread_edges: number; thread_edge_ids: string[] | null; subjects: number; subject_ids: string[] | null; parts: number; part_ids: string[] | null; parts_wait: PartsStanding; stale_pages: number; stale_page_ids: string[] | null; lineage_pairs: number; lineage_pair_ids: string[] | null; untagged: number; stale: number; marked: number; orphans: number; orphan_ids: string[] | null; rows: number; legacy: number; undeclared: number; ch_read: number; vc_read: number; en_read: number; pr_read: number; md_read: number; se_read: number; pg_read: number; lp_read: number; re_read: number; te_read: number; sj_read: number; pa_read: number };
      // 064's sections join the census where the store is applied; a brain at
      // 062 has no page_sections, so the CTE is written only then (the text is
      // built here — BOUND is a constant — and run as one statement).
      const [c] = (await sql.unsafe(`
              WITH ch_s AS (SELECT thought_id FROM public.thought_chunks LIMIT ${BOUND}),
                   ch AS (SELECT DISTINCT c.thought_id AS id FROM ch_s c
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'chunks' AND d.artifact_id = c.thought_id)),
                   vc_s AS (SELECT id FROM public.thoughts WHERE embedding IS NOT NULL LIMIT ${BOUND}),
                   vc AS (SELECT s.id FROM vc_s s
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'vector' AND d.artifact_id = s.id)),
                   en_s AS (SELECT thought_id, extraction_key
                              FROM (SELECT thought_id, extraction_key FROM public.thought_entities UNION ALL SELECT thought_id, extraction_key FROM public.ob1_entity_edges) u
                             LIMIT ${BOUND}),
                   en AS (SELECT DISTINCT x.thought_id AS id, x.extraction_key AS key FROM en_s x
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'entities' AND d.artifact_id = x.thought_id AND d.produced_by = x.extraction_key)),
                   pr_s AS (SELECT id FROM public.supersession_proposals LIMIT ${BOUND}),
                   pr AS (SELECT s.id FROM pr_s s
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'proposal' AND d.artifact_id = s.id)),
                   -- 070 (SMD-2313): the unreviewed proposals standing on a lineage pair — one side's derived_from names the other,
                   -- 066's predicate — which the pass never replaces (a pending row holds its pair; a stale one waits for 067's settle).
                   -- lp_s reads a subset of pr_s under the same bound, so pr_read >= BOUND whenever lp_read is: the READ headline's disclosure covers it.
                   lp_s AS (SELECT p.id, p.older_id, p.newer_id FROM public.supersession_proposals p WHERE p.status IN ('pending', 'stale') LIMIT ${BOUND}),
                   lp AS (SELECT s.id FROM lp_s s JOIN public.thoughts n ON n.id = s.newer_id JOIN public.thoughts o ON o.id = s.older_id
                           WHERE COALESCE(n.derived_from @> jsonb_build_array(o.id::text), false) OR COALESCE(o.derived_from @> jsonb_build_array(n.id::text), false)),
                   -- 084 (SMD-1873): an active judged relation and its lineage row. A brain before 084 holds no relation facet, so
                   -- the CTE reads nothing there; a closed relation is history, its row kept or not. Since 120 a relation naming a
                   -- subject key is a work thread's edge, its row thread_relink's: counted apart, its remedy its own, and read
                   -- under a bound of its own, so a brain of 10,000 thread edges still reads its judged relations (SMD-3306).
                   re_s AS (SELECT id FROM public.thought_facets WHERE kind = 'relation' AND valid_until IS NULL AND NOT (payload ? 'key') LIMIT ${BOUND}),
                   re AS (SELECT s.id FROM re_s s
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'relation' AND d.artifact_id = s.id)),
                   te_s AS (SELECT id, payload->>'key' AS key FROM public.thought_facets WHERE kind = 'relation' AND valid_until IS NULL AND payload ? 'key' LIMIT ${BOUND}),
                   te AS (SELECT s.id, s.key FROM te_s s
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'relation' AND d.artifact_id = s.id)),
                   -- 111 (SMD-3306): a standing own subject and its lineage row, as a relation's. A brain before 111 holds no
                   -- subject facet, so the CTE reads nothing there.
                   sj_s AS (SELECT id FROM public.thought_facets WHERE kind = 'subject' AND valid_until IS NULL LIMIT ${BOUND}),
                   sj AS (SELECT s.id FROM sj_s s
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'subject' AND d.artifact_id = s.id)),
                   -- 151 (SMD-4446): a settled part and its lineage row, written with it by record_settled_part: the validity
                   -- read takes a part by that row, so a part without one stands unseen. And the parts that wait
                   -- (partsStanding, the pass's own read): the stale ones, the pending ones at a text that has moved
                   -- with no rebuild since, which no lineage row marks, and how many of them a decide-mode run does
                   -- not take up as things are. Not bounded as this census is: it can read every part's row once
                   -- (SMD-4560; 163's listing index leads with the status since, and this read's OR of the stale status
                   -- and a sub-select does not go through it: waitingPartsSql, measured), and bounds the pending parts it tests for a moved text and
                   -- the waiting parts it places; its cut column says whether either bound was reached. Where the store
                   -- stands and this role may read it.
                   ${readsParts
                     ? `pa_s AS (SELECT id FROM public.settled_parts LIMIT ${BOUND}),
                   pa AS (SELECT s.id FROM pa_s s
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'part' AND d.artifact_id = s.id)),
                   pw AS (${partsRead.sql}),`
                     : `pa_s AS (SELECT NULL::uuid AS id WHERE false),
                   pa AS (SELECT NULL::uuid AS id WHERE false),
                   pw AS (SELECT 0 AS stale, 0 AS moved, 0 AS vector, 0 AS held, 0 AS failed, ARRAY[]::text[] AS failed_keys, false AS cut),`}
                   md_s AS (SELECT t.id FROM public.thoughts t
                             WHERE (t.metadata ? 'type' OR t.metadata ? 'topics') AND t.metadata->>'metadata_extraction_failed' IS NULL LIMIT ${BOUND}),
                   md AS (SELECT s.id FROM md_s s
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'metadata' AND d.artifact_id = s.id)),
                   ${tab.pages
                     ? `se_s AS (SELECT id FROM public.page_sections WHERE generation_source <> '{}'::jsonb LIMIT ${BOUND}),
                   se AS (SELECT s.id FROM se_s s
                           WHERE NOT EXISTS (SELECT 1 FROM public.derivations d WHERE d.artifact_kind = 'section' AND d.artifact_id = s.id)),
                   pg_s AS (SELECT id FROM public.pages LIMIT ${BOUND}),
                   pg AS (SELECT s.id FROM pg_s s JOIN public.thoughts t ON t.id = s.id
                           WHERE t.content IS DISTINCT FROM public.render_page(s.id)),`
                     : `se_s AS (SELECT NULL::uuid AS id WHERE false),
                   se AS (SELECT NULL::uuid AS id WHERE false),
                   pg_s AS (SELECT NULL::uuid AS id WHERE false),
                   pg AS (SELECT NULL::uuid AS id WHERE false),`}
                   al AS (SELECT d.id, d.artifact_kind, d.artifact_id, d.produced_by, d.input_ids, d.input_fingerprints, d.recipe,
                                 (to_jsonb(d) ->> 'stale_since')::timestamptz AS stale_since
                            FROM public.derivations d ORDER BY d.id LIMIT ${BOUND}),
                   st AS (SELECT d.id FROM al d JOIN public.thoughts t ON t.id = d.input_ids[1]
                           -- 084: a relation, like a proposal, is the consolidation pass's to judge again, not rebuild_derived's
                           -- (SMD-2726 adds its arm); a closed one's row stays as history (SMD-1873 PR 2 review pass 1).
                           -- 111: a subject off its text is the subject pass's to find again — its pool reads the fingerprint —
                           -- until rebuild_derived gains its arm (SMD-3306).
                           -- 151: a settled part's row is left out, as a proposal's is. Once a rebuild has run its status is
                           -- its mark, and a decided part keeps the fingerprints it was judged at for good. A pending part at
                           -- a moved text with no rebuild since is counted with the stale ones (pw, above).
                           WHERE d.artifact_kind NOT IN ('proposal', 'part', 'relation', 'subject')
                             AND d.input_fingerprints[1] IS DISTINCT FROM COALESCE(t.content_fingerprint, public.content_fingerprint_of(t.content))),
                   orph AS (SELECT d.id, d.artifact_kind FROM al d
                             WHERE (d.artifact_kind = 'chunks'   AND NOT EXISTS (SELECT 1 FROM public.thought_chunks c WHERE c.thought_id = d.artifact_id))
                                OR (d.artifact_kind = 'entities' AND NOT EXISTS (SELECT 1 FROM public.thought_entities m WHERE m.thought_id = d.artifact_id AND m.extraction_key = d.produced_by)
                                                                 AND NOT EXISTS (SELECT 1 FROM public.ob1_entity_edges g WHERE g.thought_id = d.artifact_id AND g.extraction_key = d.produced_by))
                                OR (d.artifact_kind = 'vector'   AND NOT EXISTS (SELECT 1 FROM public.thoughts t WHERE t.id = d.artifact_id AND t.embedding IS NOT NULL))
                                OR (d.artifact_kind = 'metadata' AND NOT EXISTS (SELECT 1 FROM public.thoughts t WHERE t.id = d.artifact_id AND (t.metadata ? 'type' OR t.metadata ? 'topics'))))
              SELECT (SELECT count(*)::int FROM ch) AS chunks,    (SELECT array_agg(id::text) FROM (SELECT id FROM ch LIMIT 3) s) AS chunk_ids,
                     (SELECT count(*)::int FROM vc) AS vectors,   (SELECT array_agg(id::text) FROM (SELECT id FROM vc LIMIT 3) s) AS vector_ids,
                     (SELECT count(*)::int FROM en) AS entities,  (SELECT array_agg(id::text || ' under ' || key) FROM (SELECT id, key FROM en LIMIT 3) s) AS entity_ids,
                     (SELECT count(*)::int FROM pr) AS proposals, (SELECT array_agg(id::text) FROM (SELECT id FROM pr LIMIT 3) s) AS proposal_ids,
                     (SELECT count(*)::int FROM se) AS sections,  (SELECT array_agg(id::text) FROM (SELECT id FROM se LIMIT 3) s) AS section_ids,
                     (SELECT count(*)::int FROM re) AS relations, (SELECT array_agg(id::text) FROM (SELECT id FROM re LIMIT 3) s) AS relation_ids,
                     (SELECT count(*)::int FROM te) AS thread_edges, (SELECT array_agg(id::text || ' under ' || key) FROM (SELECT id, key FROM te LIMIT 3) s) AS thread_edge_ids,
                     (SELECT count(*)::int FROM sj) AS subjects,  (SELECT array_agg(id::text) FROM (SELECT id FROM sj LIMIT 3) s) AS subject_ids,
                     (SELECT count(*)::int FROM pa) AS parts,     (SELECT array_agg(id::text) FROM (SELECT id FROM pa LIMIT 3) s) AS part_ids,
                     -- The read's row whole, as the pass's --status takes it: no count is carried by hand.
                     (SELECT to_jsonb(pw) FROM pw) AS parts_wait,
                     (SELECT count(*)::int FROM pg) AS stale_pages, (SELECT array_agg(id::text) FROM (SELECT id FROM pg LIMIT 3) s) AS stale_page_ids,
                     (SELECT count(*)::int FROM lp) AS lineage_pairs, (SELECT array_agg(id::text) FROM (SELECT id FROM lp LIMIT 3) s) AS lineage_pair_ids,
                     (SELECT count(*)::int FROM md) AS untagged,
                     (SELECT count(*)::int FROM st) AS stale,
                     (SELECT count(*)::int FROM al WHERE stale_since IS NOT NULL) AS marked,
                     (SELECT count(*)::int FROM orph) AS orphans, (SELECT array_agg(artifact_kind || ' ' || id::text) FROM (SELECT id, artifact_kind FROM orph LIMIT 3) s) AS orphan_ids,
                     (SELECT count(*)::int FROM al) AS rows,
                     (SELECT count(*)::int FROM al WHERE recipe->>'legacy' = 'true') AS legacy,
                     (SELECT count(*)::int FROM al WHERE recipe->>'declared' = 'false') AS undeclared,
                     (SELECT count(*)::int FROM ch_s) AS ch_read, (SELECT count(*)::int FROM vc_s) AS vc_read, (SELECT count(*)::int FROM en_s) AS en_read,
                     (SELECT count(*)::int FROM pr_s) AS pr_read, (SELECT count(*)::int FROM md_s) AS md_read,
                     (SELECT count(*)::int FROM se_s) AS se_read, (SELECT count(*)::int FROM pg_s) AS pg_read,
                     (SELECT count(*)::int FROM lp_s) AS lp_read, (SELECT count(*)::int FROM re_s) AS re_read, (SELECT count(*)::int FROM te_s) AS te_read,
                     (SELECT count(*)::int FROM sj_s) AS sj_read, (SELECT count(*)::int FROM pa_s) AS pa_read`,
        readsParts && typeof partsClaims === "object" ? [passKey] : [])) as Census[];
      const n = (x: number) => (Number(x) > BOUND - 1 ? "more than 10,000" : String(x));
      // Two bounds, two facts: an ARTIFACT source that reached the bound
      // was sampled, so a missing row past it is not seen — the headline
      // says "READ"; the LINEAGE table past the bound qualifies only the
      // legacy/undeclared/stale counts, which are over the rows read. A
      // brain with 4,000 thoughts passes the lineage bound long before
      // any artifact table, and its verdict is exact (cold read, third
      // review pass: one flag said "the rest not read" of tables read
      // whole; run-it: the capped line said the disclosure twice).
      const capped = [c.ch_read, c.vc_read, c.en_read, c.pr_read, c.md_read, c.se_read, c.pg_read, c.re_read, c.te_read, c.sj_read, c.pa_read].some((r) => Number(r) >= BOUND);
      const missing: string[] = [];
      if (Number(c.chunks)) missing.push(`${n(c.chunks)} chunk set(s) (thought ${(c.chunk_ids ?? []).join(", ")})`);
      if (Number(c.vectors)) missing.push(`${n(c.vectors)} vector(s) (thought ${(c.vector_ids ?? []).join(", ")})`);
      if (Number(c.entities)) missing.push(`${n(c.entities)} extraction(s) (${(c.entity_ids ?? []).join(", ")})`);
      if (Number(c.proposals)) missing.push(`${n(c.proposals)} proposal(s) (${(c.proposal_ids ?? []).join(", ")})`);
      if (Number(c.sections)) missing.push(`${n(c.sections)} page section(s) carrying a recipe (${(c.section_ids ?? []).join(", ")})`);
      if (Number(c.relations)) missing.push(`${n(c.relations)} judged relation(s) (${(c.relation_ids ?? []).join(", ")})`);
      if (Number(c.thread_edges)) missing.push(`${n(c.thread_edges)} thread edge(s) (${(c.thread_edge_ids ?? []).join(", ")})`);
      if (Number(c.subjects)) missing.push(`${n(c.subjects)} own subject(s) (${(c.subject_ids ?? []).join(", ")})`);
      if (Number(c.parts)) missing.push(`${n(c.parts)} settled part(s) (${(c.part_ids ?? []).join(", ")})`);
      // 064's kind has its own writer and no backfill: the remedy for a
      // section is that writer, said beside the general one (cold read,
      // first review pass: the general remedy named 061's backfill, which
      // knows no section).
      const sectionRemedy = (Number(c.sections) ? " A page section's row is written by 064's write_page_section (or accept_page_section): regenerate the section through it, or record the row yourself through ob1_record_derivation with kind 'section'." : "")
        // 084 (SMD-1873): a relation's row is its own writer's too, and 061's backfill knows no relation.
        + (Number(c.relations) ? " A judged relation's row is written by 084's record_thought_relation: close the edge (UPDATE thought_facets SET valid_until = now() WHERE id = '<relation id>') and let the consolidation pass judge the pair again: clear the newer thought's claim under the judge's key (DELETE FROM thought_work_claims WHERE thought_id = '<newer thought id>' AND work_type = '<judge key>') and run bun db/consolidate.ts." : "")
        // 120 (SMD-3306): a thread's edge and its row are thread_relink's, written together; a re-link writes a closed one again.
        + (Number(c.thread_edges) ? " A thread edge's row is written with it by 120's thread_relink: close the edge (UPDATE thought_facets SET valid_until = now() WHERE id = '<edge id>') and re-link its thread, which writes it again with its row: bun db/threads.ts --url … --key '<the key each edge is named under above>'." : "")
        // 111 (SMD-3306): a subject's row is its own writer's too, and 061's backfill knows no subject.
        + (Number(c.subjects) ? " An own subject's row is written with it by 130's record_thought_subjects (111's record_thought_subject its set of one): close the facet (UPDATE thought_facets SET valid_until = now() WHERE id = '<subject id>') and put the thought back in the subject pool (SELECT requeue_thought_work(value, '<thought id>') FROM ob1_config WHERE key = 'subject_pool_key' AND value <> ''), which the next --subjects run records again." : "")
        // 151 (SMD-4446): a part's row is its own writer's too, and 061's backfill knows no part. Its fingerprints
        // are the part's own, so the row can be written again as the part holds it.
        + (Number(c.parts) ? " A settled part's row is written with it by 151's record_settled_part: record the row again from the part (SELECT ob1_record_derivation('part', s.id, ARRAY[s.older_id, s.newer_id], ARRAY[s.older_fingerprint, s.newer_fingerprint], s.judge_key, '{\"deterministic\": false}'::jsonb, s.canonical_agent_id) FROM settled_parts s WHERE s.id = '<part id>'), which keeps a reviewer's decision on it; the recipe it was judged under is not known again." : "");
      // Where the parts that wait stand (review pass 1: the clause said a run judges every one's pair again).
      const pw = c.parts_wait;
      const partsWaits = partsRead.words(pw);
      // The read's two bounds, said only where one was reached (review pass 3: said wherever the store held the
      // bound's number of parts of any status, so over exact counts on any brain with that many decided parts).
      const partsCut = pw.cut === true ? `of the settled parts, where more than 10,000 are pending or wait (${BOUND.toLocaleString("en-US")} pending ones tested for a moved text and ${BOUND.toLocaleString("en-US")} that wait placed, at most, in no order), ` : "";
      const coverage = `${Number(c.rows) >= BOUND ? `more than 10,000 lineage rows; of the ${BOUND.toLocaleString("en-US")} read` : `${c.rows} lineage row(s)`}: ${c.legacy} backfilled by 061 at the thought's current text (legacy), ${c.undeclared} with no declared recipe (a caller from before the envelope), ${c.stale} stale (the input's text moved since — rebuild_derived re-derives or hands them to the workers: bun db/rebuild.ts --input <id>), ${c.marked} marked for a re-run by rebuild_derived (awaiting a worker's pass — the tags' is bun db/retag.ts, whose run pools a marked row and, from 150, the rebuild queues it once that worker has recorded its key — or a generated page section's own writer, which no pool reaches); ${n(c.untagged)} thought(s) carry tags with no tag lineage — a caller's own tags, or tags from before 061; nothing on the row says which model wrote them (coverage, not a failure)${
              readsParts ? `; ${partsCut}${pw.stale} settled part(s) stale and ${pw.moved} pending at a text that has moved since${partsWaits ? ` (${partsWaits})` : ""}`
              : bodies.has_parts ? "; the settled parts not read (this role holds no SELECT on settled_parts, the server group's since 151)" : ""}`;
      if (missing.length) {
        // The remedy by the cause the bodies show: every producer current,
        // so a raw writer (or a write skipped) — the re-apply's backfill, or
        // the writer's own lineage; a producer body from before 061 — the
        // ledger's remedy for the file (run-it, first review pass: the
        // ledger was blamed for a raw INSERT on a current schema).
        add("lineage", "fail",
            `derived rows without a lineage row — ${missing.join("; ")} — written by a producer from before 061 (a write function, record_thought_entities or record_supersession_proposal re-applied by hand) or by a raw writer of the artifact tables; nothing can say what they were computed from (SMD-1731). ${coverage}`,
            producersCurrent
              ? `Every producer is 061's, so these rows came from a raw writer of the artifact tables (a hand INSERT, a community schema, a bulk load) or a write skipped: re-apply the recorded migrations — ${REAPPLY_COMMAND} — and 061's backfill records every artifact standing, at the thought's current text, marked legacy; or record the rows' lineage yourself through ob1_record_derivation.${sectionRemedy}`
              : ledgerRemedy("061", `${APPLY_061} Its backfill records every artifact standing, at the thought's current text, marked legacy.`, "Re-applied, 061's backfill records every artifact standing, at the thought's current text, marked legacy.") + sectionRemedy);
      } else if (Number(c.stale_pages)) {
        // 064: a page thought that does not hold its render — a raw write
        // of page_sections or of the thought (first review pass, both
        // readers: nothing saw it). Reported when no row is missing — the
        // fail above comes first. The store's own door repairs it.
        add("lineage", "warn",
            `every derived row has its lineage row, but ${n(c.stale_pages)} page(s) whose thought does not hold their render (${(c.stale_page_ids ?? []).join(", ")}) — a raw write of page_sections or of the page thought since the last live change; readers of the thought see a stale page — ${coverage}`,
            "For each page: SELECT ob1_render_page_thought('<page id>'); — re-renders the thought from its sections (an audited event). The store's own writers (write_page_section, delete_page_section, upsert_page) keep the two together.");
      } else if (!producersCurrent) {
        add("lineage", "warn",
            `every derived row has its lineage row, but ${Number(bodies.n) !== 6 ? `a producer is missing or stands in two forms (${bodies.n} bodies where 061 leaves six — an earlier file re-applied by hand beside 061's)` : bodies.records !== true ? "a producer's body is from before 061 (013, 029, 056 or 060 re-applied by hand), or lost its record line" : "the vector trigger thoughts_record_vector_lineage is dropped or disabled, so a vector written now leaves no row"}: its next write records no lineage (SMD-1731). ${coverage}`,
            ledgerRemedy("061", APPLY_061));
      } else if (rebuildOlder && rebuildOlder.length) {
        add("lineage", "warn",
            `every derived row has its lineage row, but ${rebuildOlder.length === 3 ? "the three bodies 063 redefines are" : `${rebuildOlder.join(" and ")} ${rebuildOlder.length === 1 ? "is" : "are"}`} from before 063 (061 or 029 re-applied by hand over it): a rebuild's mark is never cleared by the producer's next write, and a stale proposal is never replaced by the next judgement (SMD-1732). ${coverage}`,
            ledgerRemedy("063", APPLY_063));
      } else if (bodies.has_063 && bodies.excludes_lineage !== true) {
        // 066 (SMD-2292): 029's or 063's candidate body over 066's — the
        // exclusion of a thought's derived_from members gone, the pass
        // asks the judge whether a page supersedes its own evidence.
        add("lineage", "warn",
            `every derived row has its lineage row, but consolidation_candidates is from before 066 (migration 066 not yet applied, or 063 re-applied by hand over it): the judge is asked whether a page supersedes its own evidence, and a digest its sources (SMD-2292). ${coverage}`,
            ledgerRemedy("066", APPLY_066));
      } else if (bodies.has_063 && bodies.excludes_tickets !== true) {
        // 079 (SMD-2448): 063's or 066's candidate body over 079's — the
        // pass asks the judge whether one ticket supersedes another.
        add("lineage", "warn",
            `every derived row has its lineage row, but consolidation_candidates is from before 079 (migration 079 not yet applied, or 063 or 066 re-applied by hand over it): the judge is asked whether one ticket supersedes another that Linear already relates to it (parent, child, blocker, related), two records each with its own lifecycle (SMD-2448). ${coverage}`,
            ledgerRemedy("079", APPLY_079));
      } else if (reopenOlder) {
        add("lineage", "warn",
            `every derived row has its lineage row, but rebuild_derived is from before 067 (063 re-applied by hand over it): a proposal the consolidation pass settled is kept as a person's decision on a later text move, so the pair is never judged again (SMD-2297). ${coverage}`,
            ledgerRemedy("067", apply067(bodies.has_parts, bodies.has_parts_on, bodies.has_part_decisions, bodies.has_windows)));
      } else if (Number(c.lineage_pairs)) {
        // 070 (SMD-2313): a proposal standing on a lineage pair — judged
        // before 066, or recorded raw — is a reviewer's alone: a pending
        // row holds its pair (029's rule, read by 063's candidate clause)
        // and the recorder rewrites stale rows alone, so no pass judges
        // or replaces it; a stale one — re-admitted by 063's clause, kept
        // out by 066 — waits for the pass's settle (067). Counted over the
        // unreviewed rows, bounded as the census is; the remedy is the
        // listing's selector, after 070 where the listing is older.
        const review = `cd db && bun consolidate.ts --url <url> --list lineage shows them with both texts; reject each: bun consolidate.ts --url <url> --reject <id> --note "lineage pair (066)".`;
        add("lineage", "warn",
            `every derived row has its lineage row, but ${n(c.lineage_pairs)} unreviewed proposal(s) stand on a lineage pair (${(c.lineage_pair_ids ?? []).join(", ")})${Number(c.lp_read) >= BOUND ? ` — of the ${BOUND.toLocaleString("en-US")} unreviewed rows read` : ""}: one side's derived_from names the other, so the pair would never be proposed today (066), and an accept would archive a derivation's input while the derivation still names it; the pass never replaces a pending one (SMD-2313). ${coverage}`,
            bodies.lists_current === true && Number(bodies.listing_forms) === 1 ? `Review them: ${review}` : `${ledgerRemedy("110", APPLY_110)} Then review them: ${review}`);
      } else if (bodies.has_063 && (bodies.lists_current !== true || Number(bodies.listing_forms) !== 1)) {
        // 110's listing gone — a brain at 109 or before under this
        // server — or an older form beside it (029, 070 or 109 re-applied
        // by hand). Neither is "listed as any other row": the CLI, the
        // stores and the MCP tool pass 110's seven arguments, so on an
        // older form alone every listing fails naming it; with two forms
        // standing a call both take is ambiguous (42725, not unique) and
        // fails — under three arguments beside 029's, four beside 070's
        // (SMD-3248 review pass 1, measured), five beside 109's (test-schema
        // [98], SMD-3249, measured) — while
        // Daemonic Brain's callers resolve (SMD-2313's run-it, first review
        // pass: the arm said the older body answered). 110 drops the older
        // forms. Gated on 063 like the arms above: a brain before 063 is
        // the older-bodies arm's, and one at 029..062 the ledger check's
        // (LATEST_MIGRATION), read first.
        add("lineage", "warn",
            `every derived row has its lineage row, but ${bodies.lists_current !== true && bodies.has_current_form === true && Number(bodies.listing_forms) === 1
                    ? "list_supersession_proposals' seven-argument body is not 110's (written by hand, or re-made without its sentinels): the listings run, but nothing vouches that it flags a lineage pair, selects a pass or pages as 110 does"
                    : bodies.lists_current !== true && bodies.has_current_form !== true
                    ? "list_supersession_proposals is from before 110 (migration 110 not yet applied, or its form dropped by hand): every listing fails — the CLI's --list, the stores and the MCP tool pass 110's seven arguments, which this form does not take"
                    : "an older list_supersession_proposals stands beside the seven-argument one (029, 070 or 109 re-applied by hand over 110): a call both forms take — under three arguments beside 029's, under four beside 070's, under five beside 109's — is ambiguous (not unique) and fails, so a reader passing fewer than five may error on the queue, while Daemonic Brain's callers pass seven"} (SMD-2313, SMD-3248, SMD-3249). ${coverage}`,
            ledgerRemedy("110", APPLY_110));
      } else if (Number(c.orphans)) {
        // The other direction (063): a row whose artifact is gone while
        // its thought stands — nothing it describes exists, and the
        // census above cannot see it (it starts from the artifacts).
        add("lineage", "warn",
            `every derived row has its lineage row, but ${n(c.orphans)} lineage row(s) name an artifact that is gone (${(c.orphan_ids ?? []).join(", ")}) — a raw delete of windows or mentions, or a vector cleared under a replay, left the row behind (SMD-1732). ${coverage}`,
            "Run bun db/rebuild.ts --url <url> --orphans: it deletes each such row through rebuild_derived, which touches no row whose artifact stands. A running sleep scheduler sweeps them too, up to 500 thoughts at each sleep's start (db/sleep.ts, SMD-2679).");
      } else {
        // A capped read says so in the headline, before the count that
        // a reader stops at (run-it, second review pass: a missing row
        // past the bound printed "every derived row has its lineage row").
        add("lineage", "ok", capped ? `every derived row READ has its lineage row — the first ${BOUND.toLocaleString("en-US")} rows of an artifact table that has more, the rest not read — ${coverage}` : `every derived row has its lineage row — ${coverage}`);
      }
    }
  } catch (e) {
    // A role that cannot read the table is the grant's fault, not the
    // check's: a skip naming the grant, as the audit census does (run-it,
    // second review pass) — `write privileges` (capture.ts) has already failed
    // the start with the same GRANT.
    const msg = (e as Error).message;
    const denied = /permission denied for table (\w+)/.exec(msg)?.[1];
    if (denied) {
      add("lineage", "skip", `not checked — this role cannot read ${denied} (${msg})`,
          `GRANT SELECT ON ${denied} TO <the connector's role>; — ${denied === "derivations" ? "the capture group's row since 061" : "a row of the grants table"}, which migrate.ts --grant issues (db/README.md, Grants for a capturing role).`);
    } else {
      add("lineage", "warn", `could not verify: ${msg}`, "The check reads derivations, thoughts, thought_chunks, thought_entities, ob1_entity_edges, supersession_proposals, page_sections and pages (064), settled_parts (151) and pg_proc.");
    }
  }

  /**
   * The agent registry, treated as a WARNING where audit is fatal.
   *
   * The distinction is not squeamishness. Without the audit trigger,
   * history is lost and cannot be reconstructed. Without migration 010,
   * every mutation is still attributed — by the key's name, in
   * actor_name, exactly as it was before 010 existed. What is lost is the
   * ability to survive a RENAME and the ability to revoke without a
   * redeploy, neither of which makes the running deployment wrong.
   *
   * Refusing to start over a feature whose absence degrades cleanly would
   * make applying migrations a hostage situation rather than an upgrade.
   */
  const registry = await sql`
          SELECT count(*)::int AS c FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'resolve_agent' AND n.nspname = 'public'`;
  if (Number(registry[0].c) >= 1) {
    // A capture-scoped key (SMD-1298) needs 049's wider CHECK on
    // ob1_agent_keys.scope: without it resolve_agent raises, agents.ts
    // degrades to no id, and every hook capture lands unattributed while
    // nothing says why (third review pass).
    const captureKeys = accessKeys.keys.filter((k) => k.scope === "capture");
    // Read whatever keys are configured (a list lacking read or write is
    // everyone's problem); a brain without the CHECK at all is said as
    // such, not as 010's two-value CHECK.
    // Found by the column it is on, not by its name: a restore or a
    // hand-written 010 can leave the two-value rule under another name,
    // which a lookup by name read as "no CHECK at all" (ninth review
    // pass). conkey = {scope} is the rule 049 drops and re-adds — one
    // shape in the migration, here and in test-schema (tenth review pass:
    // three regexes over the definition disagreed at the edges).
    const scopeChecks = await sql`
            SELECT c.conname AS n, pg_get_constraintdef(c.oid) AS d FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid
            JOIN pg_namespace ns ON ns.oid = t.relnamespace
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = 'scope'
            WHERE t.relname = 'ob1_agent_keys' AND ns.nspname = 'public' AND c.contype = 'c'
              AND c.conkey = ARRAY[a.attnum]`;
    // The scope RULE is a value list naming read and write; a CHECK on the
    // column alone that is not one (`scope <> ''`) is neither the rule nor
    // "read and write only" — said by its definition, as what 049 will
    // drop (eleventh review pass: it was described as the two-value rule).
    const checks = (scopeChecks as { n?: unknown; d?: unknown }[]).map((r) => ({ n: String(r.n ?? ""), d: String(r.d ?? "") }));
    // A value list by its SHAPE (`= ANY (ARRAY[...])`, `scope = '...'`), not
    // by the values it names — one naming capture alone was "not the
    // scope rule" and told to be dropped (twelfth review pass).
    // …in every spelling pg_get_constraintdef gives it: `= ANY (ARRAY['read'::text, …])`,
    // `= ANY ('{read,write}'::text[])`, `scope = 'capture'::text` (thirteenth review pass).
    const isValueList = (c: { d: string }) => /= ANY \((?:ARRAY\[|'\{)|scope = '/.test(c.d);
    const admits = (c: { d: string }, v: string) => c.d.includes(`'${v}'`) || new RegExp(`[{,]${v}[},]`).test(c.d);
    const valueLists = checks.filter(isValueList);
    const others = checks.filter((c) => !isValueList(c));
    // A list that omits read or write refuses every key of that scope at
    // resolve_agent — a failure when such a key is configured, a warning
    // when none is (thirteenth review pass: a read-only mirror carrying
    // CHECK (scope IN ('read')) on purpose failed over keys it has none of).
    // A Set made here: test-preflight [4] reads every add call in this area
    // as a row's but a method's on a Set the file makes or types as one
    // (SMD-5610), so this one could take add calls without being misread.
    const configured = new Set<string>([...accessKeys.keys.map((k) => k.scope), ...(env.MCP_ACCESS_KEY ? ["write"] : [])]);
    const missing = ["read", "write"].filter((v) => valueLists.some((c) => !admits(c, v)));
    const lacking = valueLists.filter((c) => missing.some((v) => !admits(c, v)));
    const admitsCapture = valueLists.every((c) => admits(c, "capture"));
    if (missing.length) {
      const named = lacking.map((c) => `${c.n}: ${c.d.replace(/^CHECK \(\(|\)\)$/g, "")}`).join("; ");
      const presented = missing.filter((v) => configured.has(v));
      add("agent identity", presented.length ? "fail" : "warn",
          `ob1_agent_keys.scope's CHECK does not admit ${missing.join(" or ")} (${named}) — ${presented.length ? `every ${presented.join(" and ")} key configured lands unattributed` : "no key of that scope is configured, so nothing is refused today"}`,
          "Apply db/migrations/049_agent_key_scope_capture.sql (cd db && bun migrate.ts --url $DATABASE_URL) — it drops every CHECK on the column and adds the three-value one.");
    } else if (captureKeys.length && scopeChecks.length === 0) {
      add("agent identity", "warn", `resolve_agent present; ${captureKeys.length} capture-scoped key(s) configured and ob1_agent_keys.scope carries no CHECK at all (010's was dropped or the table restored without it) — any scope is recorded`,
          "Apply db/migrations/049_agent_key_scope_capture.sql to put the three-value CHECK back (cd db && bun migrate.ts --url $DATABASE_URL).");
    } else if (captureKeys.length && !admitsCapture) {
      const odd = valueLists.filter((c) => !/'capture'/.test(c.d) && c.n !== "ob1_agent_keys_scope_check").map((c) => c.n);
      add("agent identity", "fail",
          `${captureKeys.length} capture-scoped key(s) configured (${captureKeys.map((k) => k.name).join(", ")}) but ob1_agent_keys.scope admits read and write only${odd.length ? ` (under the name ${odd.join(", ")})` : ""} — every capture through them would land without an agent id`,
          "Apply db/migrations/049_agent_key_scope_capture.sql (cd db && bun migrate.ts --url $DATABASE_URL) — it drops every CHECK on the column, whatever its name, and adds the three-value one.");
    } else if (others.length) {
      add("agent identity", "warn", `resolve_agent present; ${valueLists.length ? "the scope CHECK admits capture (049), and " : ""}${others.length} other CHECK(s) on ob1_agent_keys.scope alone (${others.map((c) => `${c.n}: ${c.d}`).join("; ")}) — not the scope rule, and 049 drops every CHECK on the column alone when re-applied`,
          "Drop it, or move the rule to a CHECK spanning another column, which 049 leaves alone.");
    } else add("agent identity", "ok", `resolve_agent present${captureKeys.length ? `; the scope CHECK admits capture (049)` : ""}`);
  } else add("agent identity", "warn",
           "resolve_agent is missing — writes are attributed by key name only, and a rename would orphan the history",
           "Apply db/migrations/010_agent_identity.sql.");
}
