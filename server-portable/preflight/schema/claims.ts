/**
 * preflight/schema/claims.ts — the work claims, the review list, priority, open items, deliverables, approvals,
 * support, impact, link words, validity, the subject repository and mentions (SMD-4720): rows of preflight's
 * direct-connection block, moved from preflight.ts. index.ts's run() calls the areas in order over one connection
 * inside preflight.ts's try, so a throw here lands in its catch: the first of DIRECT_CHECKS not yet reported warns
 * with the error, and each later one is skipped as not reached.
 */

import { PRIORITY_GRANT_FIX } from "../../brain-info.ts";
import { RELEASE_SHIPPED_RE } from "../../../db/plan-config.mjs";
import { ROLE_GRANTS } from "../../../db/grants.mjs";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";
import { REAPPLY, WINDOW_READS_FILE } from "./shared.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
/** The support group's objects 190 added to it (SMD-3895 PR 2): checked by the upstreams row, not the support row. */
const UPSTREAMS_OBJECTS: ReadonlySet<string> = new Set(["thought_upstreams", "thought_sources"]);
export const CHECKS = ["worker claims", "ticket claims", "claim place", "review list", "priority", "open items", "deliverables", "approvals", "text provenance", "support", "upstreams", "derivation read", "impact", "link words", "validity", "subject repository", "thought mentions"];

/**
 * What a server role without some of the priority group's grants fails, in preflight's priority row (SMD-3664; 117's
 * open items; 132's operator's weights). A read (priority_history) needs SELECT on the assertions and on what keys an
 * item (ob1_entities); the writers need every grant (review pass 3: the history was said to fail for a missing write).
 * 117's open-item reads are asked only of an item of kind item, by set_priority and priority_history alone (SMD-3665
 * review pass 2): open_items for an item's existence, open_item_events only for whether a capture-only key owns one
 * (its set_priority) — review pass 5. The agenda (SMD-3669) reads priority_assertions and open_items on every call;
 * plan_context (SMD-2684) reads its board through the agenda, and answers without it: a gap, not a failure. 132's
 * setting is read by every ranked priority read (SELECT) and written by set_priority_weights (INSERT, UPDATE), and is
 * said in a clause of its own, so a qualifier of the others (on an open item) is never read as its (SMD-4193 PR 2
 * review pass 2). 133's thought_sources is read by every priority call on a thought or a ticket, which asks which
 * ticket's row a thought is (a ticket and its own rows are one item, SMD-4127), and by the agenda since 122: a clause of
 * its own too. 142's priority_findings is written by the priority review's scan (INSERT, UPDATE, DELETE) and by an
 * operator's decision on a finding (UPDATE) (SMD-3671), and read by list_priority_findings, brain_info and preflight's
 * own priority findings row (PR 2): a clause of its own naming what the missing privilege fails, no board lost for it.
 */
function priorityUngrantedWords(ungranted: readonly string[], hasOverrideStep = false): string {
  const weights = ungranted.filter((g) => g.startsWith("priority_weight_settings "));
  const sources = ungranted.filter((g) => g.startsWith("thought_sources "));
  const findings = ungranted.filter((g) => g.startsWith("priority_findings "));
  const rest = ungranted.filter((g) => !g.startsWith("priority_weight_settings ") && !g.startsWith("thought_sources ") && !g.startsWith("priority_findings "));
  const clauses: string[] = [];
  if (rest.length) {
    const itemOnly = rest.every((g) => g.startsWith("open_items ") || g.startsWith("open_item_events "));
    const eventsOnly = rest.every((g) => g.startsWith("open_item_events "));
    const failing = eventsOnly ? "a capture-only key's set_priority on an open item (kind item) fails"
      : itemOnly ? "set_priority and priority_history on an open item (kind item) fail"
      : rest.some((g) => g === "priority_assertions SELECT" || g === "ob1_entities SELECT") ? "set_priority, clear_priority and priority_history fail" : "set_priority and clear_priority fail";
    const agenda = rest.some((g) => g === "priority_assertions SELECT" || g === "open_items SELECT");
    clauses.push(`${failing} naming the table${agenda ? ", and so does agenda (SMD-3669)" : ""}`);
  }
  if (sources.length) {
    clauses.push("set_priority, clear_priority and priority_history on a thought or a ticket (or set_priority taking one's due time), agenda, claimed_neighbours (SMD-5137), and search_thoughts' priority_weight and min_priority fail naming thought_sources (migration 133)");
  }
  if (weights.length) {
    clauses.push(weights.includes("priority_weight_settings SELECT")
      ? "every ranked priority read — agenda, and search_thoughts' priority_weight and min_priority — and set_priority_weights fail naming priority_weight_settings (migration 132)"
      : "set_priority_weights fails naming priority_weight_settings (migration 132)");
  }
  if (findings.length) {
    // By the privilege missing: SELECT every reader's and the writers'; UPDATE the scan's and the decision's (which
    // selects FOR UPDATE and updates); INSERT and DELETE the scan's alone (new findings, moot ones pruned).
    clauses.push(findings.includes("priority_findings SELECT")
      ? "the priority review's scan (ob1_priority_review), list_priority_findings and review_priority_finding fail naming priority_findings (migration 142), and brain_info and the priority findings row say it was not read"
      : findings.includes("priority_findings UPDATE")
      ? "the priority review's scan (ob1_priority_review) and review_priority_finding fail naming priority_findings (migration 142)"
      : "the priority review's scan (ob1_priority_review) fails naming priority_findings (migration 142)");
  }
  const board = rest.some((g) => g === "priority_assertions SELECT" || g === "open_items SELECT") || weights.includes("priority_weight_settings SELECT") || sources.length > 0;
  // 172's override step needs SELECT, INSERT and UPDATE on the findings: without one, set_priority and clear_priority
  // still write and skip it, failing nothing, so it is said after what fails (SMD-5390 review pass 1) — on a brain whose
  // writers have the step at all (review pass 3: before 172 there is nothing to skip).
  const skips = hasOverrideStep && findings.some((g) => g === "priority_findings SELECT" || g === "priority_findings INSERT" || g === "priority_findings UPDATE");
  return `${clauses.join("; ")}${board ? "; plan_context answers with no board (SMD-2684)" : ", and nothing else does"}`
    + (skips ? "; set_priority and clear_priority quietly skip opening an override finding at once, which the scan still finds where its own role holds the grants (migration 172)" : "");
}

/**
 * 169 last defines consolidation_tickets_linked (on 079's body) and
 * thought_facets_validate (on 134's, which carries every kind since 042),
 * each admitting the `parent_of` link (SMD-5218). 042, 079 or 134 applied by
 * hand alone puts its body back: a pair of thoughts filed under a parent and
 * the child it names is judged again, or every parent_of link a write states
 * is refused, failing that write (042's validator refuses
 * every link, relation, subject and deliverable facet besides: review pass
 * 1, 042's remedy had named neither 134 nor 169). So 042's, 079's and 134's
 * remedies name 169 after them, where 169 stands (any of its three bodies
 * admits parent_of) and the ledger, if read, records it. Those remedies show
 * only where their own rows fire; the `link words` row reads 169's bodies
 * themselves (review pass 2: 079 or 134 by hand over 169, or an older tree's
 * --reapply, read green).
 */
const APPLY_169 = "Apply db/migrations/169_parent_of_link.sql.";

/**
 * 149's thought_validity has two later definers, each carrying the read
 * whole: the stale parts' file (SMD-4446), with an arm for a settled part's
 * lineage row, and the partly settled file (SMD-4446 PR 3c-3), the last, with
 * the accepted parts standing on a thought beside its validity state. 149
 * applied by hand alone puts back a read with no such arm: a part's row reads
 * as standing whatever its part's status, so a part a reviewer decided reads
 * stale for good once its text moves.
 *
 * So the by-hand remedy names one file, the last definer the brain can take
 * (review pass 2 of PR 3c-3: it named every definer in turn, 149, 154 and
 * 165, a chain that passes through two states where an older read is there
 * and the validity row says ok, and grows a file, a clause and a literal with
 * each new carrier). Where 164's read of the parts on a thought stands, that
 * is the partly settled file. Where the parts' table stands and that read
 * does not (a brain between 151 and 164), it is the stale parts' file, and
 * the migrator applies the rest: the partly settled file's guard would refuse
 * a hand apply ahead of 164. On a brain from before the parts' table it is
 * 149's own, and the migrator applies the later files in their turn.
 *
 * "That read does not stand" is also a brain past 164 whose read was dropped
 * by hand, and the schema alone cannot tell the two apart. There the ledger
 * records the partly settled file, a plain run skips it, and the stale
 * parts' file by hand leaves a read without the mark: the remedy says which
 * of its two halves is that brain's (review pass 3 of PR 3c-3: it said the
 * migrator applies the files after it, which it does only where the ledger
 * does not record them).
 */
const APPLY_149 = "Apply db/migrations/149_thought_validity.sql.";

const APPLY_149_PARTS = "Apply db/migrations/154_stale_parts.sql — it carries thought_validity whole (149's read, with an arm for a settled part's lineage row), so the file alone restores it, where 149 alone leaves a read that takes a part's row as standing whatever a reviewer decided. The migrator then applies the files after it that the ledger does not record, 165 among them, the read's last definer. Where the ledger records 165, this file by hand leaves a read without the partly settled mark: take the re-run.";

const APPLY_149_MARK = "Apply db/migrations/165_partly_settled.sql — it last defines thought_validity and carries the read whole (149's, with 154's arm for a settled part's lineage row and the partly settled mark), so the file alone restores it. 149 or 154 applied after it puts back a read without the mark, which the validity tool then says it did not read.";

/**
 * The read under the partly settled mark (SMD-4446 PR 3c-3, review pass 3): 164's settled_parts_on and the two
 * helpers of 163's it asks where a text says a quote. The two files by the names the tree gives them, the ledger
 * asked by the second's number: test-preflight reads both names from the tree, so a renumber fails its row until
 * these follow.
 * content_fingerprint_of(text), which 164's read also calls, is not among them (review pass 5 asked): closed to the
 * role it faults the tool whole, in the read's own loop and outside the mark's handler, so "the validity tool
 * answers partly settled not read" would be false of it. EXECUTE on the functions the tool itself calls is asked
 * by no row, as it was before the mark: SMD-4675.
 */
const MARK_READ_FUNCTIONS = ["settled_parts_on(uuid[], int)", "ob1_part_quote_place(text, text, boolean)", "ob1_quote_place(text, text)"] as const;

const MARK_READ_HELPERS_FILE = "163_parts_listing.sql";

const MARK_READ_FILE = "164_parts_on_thoughts.sql";

const APPLY_MARK_READ = `Apply db/migrations/${MARK_READ_HELPERS_FILE}, then db/migrations/${MARK_READ_FILE} — the first holds the two helpers the read asks where a text says a quote, and the second the read.`;

const GRANT_MARK_READ = "Grant the server's role EXECUTE on what is closed to it (GRANT EXECUTE ON FUNCTION <name> TO <role>): a function is PUBLIC's to run unless a REVOKE took that away.";

const APPLY_149_WINDOW = `Apply db/migrations/${WINDOW_READS_FILE} — it last defines thought_validity and carries the read whole (165's, with the partly settled mark, and the valid window beside the validity state), so the file alone restores it. 149, 154 or 165 applied after it puts back a read without the window.`;

/**
 * 149's by-hand remedy, by what the schema holds: the parts' table (151), 164's read of the parts standing on a
 * thought, and 183's window read (SMD-2011 PR 2a), whose file is then the read's last definer.
 */
const apply149 = (hasParts: boolean, hasPartsOn: boolean, hasWindows: boolean): string =>
  (!hasParts ? APPLY_149 : !hasPartsOn ? APPLY_149_PARTS : hasWindows ? APPLY_149_WINDOW : APPLY_149_MARK);

/**
 * A grant group's row, as each group's grants query reads it: whether its table stands, the group's functions that
 * are absent, and the privileges on its tables and sequences the role lacks (null when the table is absent) (SMD-5391).
 */
type GrantsRow = { has_table: boolean; missing: string[]; ungranted: string[] | null };

export async function check(ctx: Context, s: Base & Pick<CaptureOut, "SIG_SQL" | "ledger" | "ledgerPresent" | "ledgerRead" | "ledgerRemedy" | "whyUnread">): Promise<void> {
  const { add } = ctx;
  const { quiet, sql, SIG_SQL, ledger, ledgerPresent, ledgerRead, ledgerRemedy, whyUnread } = s;
  /**
   * Migration 015's claim functions, and 031's (SMD-1250, fourth review
   * pass). Upstream's thought-work-claims schema defines release_thought
   * and release_claims_for_worker under 015's exact signatures, so a
   * paste replaces both bodies with no error, and the three workers
   * then break at the first release: upstream's release leaves the lease
   * set, which 015's CHECK refuses, and its release_claims_for_worker
   * DELETEs the worker's rows instead of returning them to the pool.
   * 015's bodies are recognised by the one clause both share and
   * upstream's lack — the lease cleared (db/plan-config.mjs holds it;
   * test-schema [31] pins it). Any overload of these names no migration
   * defines is a vendored install too — upstream's claim_thoughts takes
   * an id list where 015's takes a pool — and is named. Nothing to read
   * before 015: a skip, as the re-embed pass check says it.
   */
  const KNOWN_CLAIM_SIGS = new Set(["claim_thoughts(text,text,int4,int4,int4)", "release_thought(uuid,text,text,text,text)", "release_claims_for_worker(text,text)", "renew_claims(text,text,int4)"]);
  const wc = (await sql.unsafe(`
          SELECT ${SIG_SQL} AS sig, p.prosrc AS src FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname IN ('claim_thoughts', 'release_thought', 'release_claims_for_worker', 'renew_claims') AND n.nspname = 'public'`)) as { sig: string; src: string }[];
  const release = wc.find((f) => f.sig === "release_thought(uuid,text,text,text,text)");
  const forWorker = wc.find((f) => f.sig === "release_claims_for_worker(text,text)");
  // Spelled as pg_type spells them (_uuid, int4) — a spelling DROP FUNCTION accepts.
  const strays = wc.filter((f) => !KNOWN_CLAIM_SIGS.has(f.sig)).map((f) => f.sig);
  const andStrays = strays.length ? `; ${strays.length} overload(s) no migration defines: ${strays.join(", ")} — a vendored schema's (upstream's thought-work-claims takes an id list where 015's claim_thoughts takes a pool)` : "";
  if (wc.length === 0) {
    add("worker claims", "skip", "not checked — the claim functions do not exist (migration 015 not applied)");
  } else if (!release || !forWorker) {
    add("worker claims", "fail", `015's release_thought or release_claims_for_worker is missing under 015's signature; the three workers call both${andStrays}`,
        ledgerRemedy("015", "Apply db/migrations/015_thought_work_claims.sql, then 028 (its comment on release_thought) and 031 (renew_claims) again."));
  } else if (!RELEASE_SHIPPED_RE.test(release.src) || !RELEASE_SHIPPED_RE.test(forWorker.src)) {
    add("worker claims", "fail",
        `release_thought's or release_claims_for_worker's body is not 015's — it does not clear the lease as 015's CHECK requires — so a CREATE OR REPLACE from outside the migrations put another there (upstream's thought-work-claims schema shares both signatures): every worker release fails the constraint, and a clean shutdown deletes the worker's rows instead of returning them to the pool${andStrays}`,
        ledgerRemedy("015", "Apply db/migrations/015_thought_work_claims.sql, then 028 again — the same paste overwrites 028's comment on release_thought."));
  } else if (strays.length) {
    add("worker claims", "warn", `claim_thoughts, release_thought, release_claims_for_worker and renew_claims present with 015's and 031's bodies${andStrays}`,
        strays.map((s) => `DROP FUNCTION ${s};`).join(" "));
  } else {
    add("worker claims", "ok", "claim_thoughts, release_thought, release_claims_for_worker and renew_claims present with 015's and 031's bodies");
  }

  /**
   * Migration 115's work claims (SMD-3598): who holds a ticket, or one piece of it, which claim_work,
   * renew_claim, release_claim and list_claims call. Named "ticket claims" beside 015's "worker claims", which
   * keep two workers off one thought. Its four functions under 115's signatures; the server role's `claims`
   * grant, soft (a role without it is refused the claim calls alone, naming work_claims); and statement logging,
   * which prints a bind value whole unless log_parameter_max_length is 0 — so a renewal's or a release's token
   * in a log — and the other settings that print one: a failed statement's parameters
   * (log_parameter_max_length_on_error), sampled statements, a verbose or parameter-printing auto_explain,
   * debug_print_plan and pgaudit. Each read with current_setting(name, true), so an extension not loaded reads
   * as null, not a fault. Nothing to read before 115: a skip, the ledger row says a brain is behind.
   * Migration 158's stamps (SMD-4596): where work_claim_waits is there, the role's SELECT and INSERT on it,
   * soft as the group is (158's header, WHO READS: a role granted the group by a tool from before 158 holds
   * work_claims alone). Before 158 there is no such table and the row says nothing of it. 158 redefines none of
   * 115's functions, so it adds no file to the by-hand remedies (capture.ts's THEN_ chains).
   */
  {
    // Constants of this file, spelled into the statement: Bun's unsafe binds a JS array as no text[].
    const CLAIM_FNS = ["claim_work(text,text,text,integer,text,jsonb)", "renew_work_claim(uuid,text,integer,jsonb)", "release_work_claim(uuid,text,text,boolean,jsonb)", "list_work_claims(text[],text,boolean,integer,text,text,timestamptz,uuid)"];
    // Its own read, caught here: a role with no USAGE on public is refused even to_regclass, and that must
    // warn this row alone, never end the block before the rows after it (the qualified reads' rule).
    const tcRows = await sql.unsafe(`
            SELECT to_regclass('public.work_claims') IS NOT NULL AS has_table,
                   ARRAY(SELECT f FROM unnest(ARRAY[${CLAIM_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   CASE WHEN to_regclass('public.work_claims') IS NULL THEN NULL
                        ELSE ARRAY(SELECT x FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE']) x WHERE NOT has_table_privilege('public.work_claims', x)) END AS ungranted,
                   -- CASE, not OR: the text form raises for a table that is not there (a brain before 158).
                   CASE WHEN to_regclass('public.work_claim_waits') IS NULL THEN NULL
                        ELSE ARRAY(SELECT x FROM unnest(ARRAY['SELECT', 'INSERT']) x WHERE NOT has_table_privilege('public.work_claim_waits', x)) END AS waits_ungranted`)
      .then((r) => r as (GrantsRow & { waits_ungranted: string[] | null })[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const tc = Array.isArray(tcRows) ? tcRows[0] : null;
    // The log settings, read apart: a role that may not read one says nothing here rather than failing the row.
    const LOG_SETTINGS = ["log_statement", "log_min_duration_statement", "log_min_duration_sample", "log_statement_sample_rate", "log_transaction_sample_rate",
      "log_parameter_max_length", "log_parameter_max_length_on_error", "log_min_messages", "debug_print_plan",
      "auto_explain.log_min_duration", "auto_explain.log_parameter_max_length", "auto_explain.log_verbose", "pgaudit.log_parameter", "pgaudit.log", "pgaudit.role"];
    const logs = await sql.unsafe(`SELECT ${LOG_SETTINGS.map((s, i) => `current_setting('${s}', true) AS s${i}`).join(", ")}`)
      .then((r) => Object.fromEntries(LOG_SETTINGS.map((s, i) => [s, ((r as Record<string, string | null>[])[0] ?? {})[`s${i}`] ?? null])), () => null);
    // Which settings print a claim call's bind values — its token among them. A claim call is a SELECT, so
    // log_statement=mod logs none; a value 0 cuts a parameter to nothing, -1 prints it whole.
    const printing = (len: string | null) => len !== null && len !== "0";
    // Which statement logging is on, each setting named as it reads.
    const statementLogs = !logs ? [] : [
      ...(logs.log_statement === "all" ? ["log_statement=all"] : []),
      ...((logs.log_min_duration_statement ?? "-1") !== "-1" ? [`log_min_duration_statement=${logs.log_min_duration_statement}`] : []),
      ...((logs.log_min_duration_sample ?? "-1") !== "-1" && (logs.log_statement_sample_rate ?? "0") !== "0"
        ? [`log_min_duration_sample=${logs.log_min_duration_sample} at log_statement_sample_rate=${logs.log_statement_sample_rate}`] : []),
      ...((logs.log_transaction_sample_rate ?? "0") !== "0" ? [`log_transaction_sample_rate=${logs.log_transaction_sample_rate}`] : []),
    ];
    const logging = !logs ? [] : [
      ...(statementLogs.length && printing(logs.log_parameter_max_length)
        ? [`statement logging is on (${statementLogs.join(", ")}) and log_parameter_max_length is ${logs.log_parameter_max_length}`] : []),
      // The parameters ride the ERROR report itself (its CONTEXT), logged by log_min_messages — not the STATEMENT
      // line log_min_error_statement governs — so only a log that keeps no ERROR (log, fatal, panic rank above it) is spared.
      ...(printing(logs.log_parameter_max_length_on_error) && !["log", "fatal", "panic"].includes(logs.log_min_messages ?? "")
        ? [`log_parameter_max_length_on_error is ${logs.log_parameter_max_length_on_error}, so a failed statement's parameters are logged`] : []),
      // A verbose plan prints a custom plan's constants — the bound token among them — whatever the parameter cap.
      ...((logs["auto_explain.log_min_duration"] ?? "-1") !== "-1" && (printing(logs["auto_explain.log_parameter_max_length"]) || logs["auto_explain.log_verbose"] === "on")
        ? [`auto_explain logs plans with parameters (auto_explain.log_parameter_max_length is ${logs["auto_explain.log_parameter_max_length"]}, auto_explain.log_verbose is ${logs["auto_explain.log_verbose"]})`] : []),
      ...(logs.debug_print_plan === "on" ? ["debug_print_plan is on, so each plan's constants are logged"] : []),
      ...(logs["pgaudit.log_parameter"] === "on" && ((logs["pgaudit.log"] ?? "none").trim().toLowerCase() !== "none" || (logs["pgaudit.role"] ?? "") !== "") ? ["pgaudit.log_parameter is on"] : []),
    ];
    if (!tc) {
      add("ticket claims", "warn", `could not verify: ${(tcRows as Error).message}`, "The check reads work_claims and 115's functions in public; the message says why it failed.");
    } else if (!tc.has_table) {
      add("ticket claims", "skip", "not checked — work_claims does not exist (migration 115 not applied)");
    } else if (tc.missing.length) {
      // 115 added all four claim functions; 143 redefined list_work_claims with its keyset cursor (a new, eight-argument signature). A brain missing that signature alone is behind 143, not 115.
      const only143 = tc.missing.every((f) => f.startsWith("list_work_claims"));
      // 152 (SMD-4540) and 167 (SMD-5193) in the by-hand remedy unless the ledger reads each not applied yet: the
      // migrator applies it then.
      const with152 = !(ledgerRead && !ledger.has("152"));
      const with167 = with152 && !(ledgerRead && !ledger.has("167"));
      add("ticket claims", "fail", `${tc.missing.join(", ")} missing under ${only143 ? "143's" : "115's"} signature; claim_work, renew_claim, release_claim, list_claims and claimed_neighbours call them`,
          only143 ? ledgerRemedy("143", "Apply db/migrations/143_work_claims_cursor.sql.")
            // 115 by hand puts its claim_work, renew_work_claim and ob1_work_claim_json back over their last definers'
            // (140's cap, 152's renewal count, SMD-4540, 167's place, SMD-5193) and 143's list beside its own: the
            // files after it name them.
            : ledgerRemedy("115", with167
              ? "Apply db/migrations/115_work_claims.sql, then 140_work_claim_cap.sql, 143_work_claims_cursor.sql, 152_claim_renewals.sql and 167_claim_place.sql (152 the last definer of claim_work and renew_work_claim, 167 of ob1_work_claim_json, 143 of list_work_claims)."
              : with152
              ? "Apply db/migrations/115_work_claims.sql, then 140_work_claim_cap.sql, 143_work_claims_cursor.sql and 152_claim_renewals.sql (152 the last definer of claim_work, renew_work_claim and ob1_work_claim_json, 143 of list_work_claims)."
              : "Apply db/migrations/115_work_claims.sql, then 140_work_claim_cap.sql and 143_work_claims_cursor.sql (140 the last definer of claim_work, 143 of list_work_claims)."));
    } else if (tc.ungranted?.length) {
      // INSERT is claim_work's alone; UPDATE claim_work's (a renewal or a takeover), renew's and release's; SELECT every call's.
      const failing = tc.ungranted.includes("SELECT") ? "claim_work, renew_claim, release_claim and list_claims"
        : tc.ungranted.includes("UPDATE") ? "claim_work, renew_claim and release_claim" : "claim_work";
      // SELECT is every read's too since SMD-3599: the claimed label says its claims could not be read (review pass 2).
      // The agenda (SMD-3669) answers unfiltered by claims without SELECT, and refuses holder mine.
      // claimed_neighbours (SMD-5137) answers its own refusal, CLAIMS_UNREADABLE, not a fault naming the table (review pass 3).
      const also = tc.ungranted.includes("SELECT") ? ", and every read's claimed label says its claims could not be read (SMD-3599); agenda answers unfiltered by claims and refuses holder mine (SMD-3669); claimed_neighbours is refused CLAIMS_UNREADABLE (SMD-5137)" : ", and nothing else does";
      // 158's table too, where it is there and ungranted: the one grant gives both.
      const waitsToo = tc.waits_ungranted?.length ? `; nor ${tc.waits_ungranted.join(", ")} on work_claim_waits (migration 158), which the same grant gives` : "";
      add("ticket claims", "warn", `the server's role holds no ${tc.ungranted.join(", ")} on work_claims: ${failing} ${failing === "claim_work" ? "fails" : "fail"} naming the table${also}${waitsToo}`,
          "Grant the claims group (SMD-3597): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups claims (db/README.md, Grants for a capturing role).");
    } else if (tc.waits_ungranted?.length) {
      // 158 (SMD-4596): a role holding the group's older grants alone. SELECT is the state's read (list_claims,
      // the claimed label) and the writer's own; INSERT the writer's alone. Claiming, renewing and releasing read
      // no stamp, so they stand.
      const failing = tc.waits_ungranted.includes("SELECT")
        ? "list_claims and every read's claimed label read no state (each claim's waiting is null, list_claims saying waitingUnread: ungranted), and set_claim_waiting fails naming the table"
        : "set_claim_waiting fails naming the table";
      add("ticket claims", "warn", `the server's role holds no ${tc.waits_ungranted.join(", ")} on work_claim_waits (migration 158): ${failing}; claim_work, renew_claim and release_claim are unaffected`,
          "Grant the claims group again, which 158 widened (SMD-4596): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups claims (db/README.md, Grants for a capturing role).");
    } else if (logging.length) {
      add("ticket claims", "warn", `${logging.join("; ")}: a renewal's or a release's token, a bind value, is logged`,
          "As a superuser: ALTER SYSTEM SET log_parameter_max_length = 0; ALTER SYSTEM SET log_parameter_max_length_on_error = 0; (and auto_explain.log_parameter_max_length = 0, auto_explain.log_verbose = off, pgaudit.log_parameter = off where loaded; debug_print_plan = off) SELECT pg_reload_conf(); — or turn that logging off (SMD-3598).");
    } else {
      add("ticket claims", "ok", `claim_work, renew_work_claim, release_work_claim and list_work_claims present; the server's role holds the claims group; ${logs ? "the logging settings read print no bind value" : "the logging settings could not be read"}`);
    }
  }

  /**
   * Migration 167's claim place (SMD-5193): the fill the server calls after a claim or renewal given a place, and
   * the columns and ob1_work_claim_json that carry it. A row of its own (review pass 3: a branch of the ticket
   * claims row was hidden behind any warning before it). Something missing where the ledger records 167 is a
   * warning: claims and renewals stand, and each one given a place answers fill_missing or before_167, the place
   * not recorded. ob1_work_claim_json without the place (152 or 115 applied again by hand over 167) is a warning
   * however the ledger reads: a claim's answer that passed no place (and release_claim's, set_claim_waiting's)
   * then reads the place as null, though the row holds it. On a brain before 167 the row is not there.
   */
  {
    const APPLY_167 = "Apply db/migrations/167_claim_place.sql.";
    const cpRows = await sql.unsafe(`
            SELECT to_regprocedure('public.fill_work_claim_place(uuid,text,jsonb,jsonb)') IS NOT NULL AS has_fill,
                   EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.work_claims') AND attname = 'worktree' AND NOT attisdropped) AS has_cols,
                   COALESCE((SELECT prosrc LIKE '%worktree%' FROM pg_proc WHERE oid = to_regprocedure('public.ob1_work_claim_json(work_claims,timestamptz)')), false) AS json_place`)
      .then((r) => r as { has_fill: boolean; has_cols: boolean; json_place: boolean }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const cp = Array.isArray(cpRows) ? cpRows[0] : null;
    const recorded = ledger.has("167");
    if (!cp) {
      add("claim place", "warn", `could not verify: ${(cpRows as Error).message}`, "The check reads fill_work_claim_place, work_claims' columns and ob1_work_claim_json in public; the message says why it failed.");
    } else if (cp.has_fill && cp.has_cols && cp.json_place) {
      add("claim place", "ok", "fill_work_claim_place present; work_claims and ob1_work_claim_json carry the place (worktree, branch, session)");
    } else if (recorded || cp.has_fill || cp.has_cols) {
      const gone = [!cp.has_fill && "fill_work_claim_place", !cp.has_cols && "work_claims' place columns", !cp.json_place && "place in ob1_work_claim_json"].filter(Boolean).join(", ");
      add("claim place", "warn", `migration 167's ${gone} missing${recorded ? " though the ledger records 167" : ""}: claims and renewals stand, and each one given a place (worktree, branch, session) answers placeUnrecorded, or an answer that passed no place reads it as null`,
          ledgerRemedy("167", APPLY_167));
    } else {
      // A brain before 167: nothing to say.
      quiet.claimPlace = true;
    }
  }

  /**
   * Migration 159's review list (SMD-4596 PR 3): review_list under 159's signature, which the review_list tool
   * calls, and the server role's SELECT on the two tables of claims it lists. The claims are the read's subject,
   * so a role that may not read one gets a fault naming the table, never an empty list: a warning here, with
   * the grant that mends it. The function missing where the ledger records 159 is a failure, and where the role
   * cannot read the ledger, a warning. On a brain before 159 the row is not there: the ledger row says a brain
   * is behind. 159 defines review_list alone and redefines nothing, so its by-hand remedy is its one file.
   */
  {
    const REVIEW_FN = "review_list(integer, numeric, jsonb, timestamptz)";
    const APPLY_159 = "Apply db/migrations/159_review_list.sql.";
    const rlRows = await sql.unsafe(`
            SELECT to_regprocedure('public.${REVIEW_FN}') IS NOT NULL AS has_fn,
                   -- CASE, not OR: the text form raises for a table not there.
                   ARRAY(SELECT t FROM unnest(ARRAY['work_claims', 'work_claim_waits']) WITH ORDINALITY AS x(t, o)
                          WHERE CASE WHEN to_regclass('public.' || t) IS NULL THEN false ELSE NOT has_table_privilege('public.' || t, 'SELECT') END ORDER BY o) AS unreadable`)
      .then((r) => r as { has_fn: boolean; unreadable: string[] }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const rl = Array.isArray(rlRows) ? rlRows[0] : null;
    if (!rl) {
      add("review list", "warn", `could not verify: ${(rlRows as Error).message}`, "The check reads review_list and the claims' tables in public; the message says why it failed.");
    } else if (!rl.has_fn && ledger.has("159")) {
      // Recorded and not there (a --baseline adoption, a dropped function): the tool faults on every call.
      add("review list", "fail", `migration 159's ${REVIEW_FN} missing though the ledger records 159; the review_list tool faults on every call`, ledgerRemedy("159", APPLY_159));
    } else if (!rl.has_fn && ledgerPresent && !ledgerRead) {
      // Missing, and this role cannot read whether the ledger records 159: a warning, the remedy naming both.
      add("review list", "warn", `${REVIEW_FN} missing, and ${whyUnread}, so whether migration 159 is recorded is unknown; the review_list tool faults until it is there`, ledgerRemedy("159", APPLY_159));
    } else if (!rl.has_fn) {
      // A brain before 159: nothing to say.
      quiet.reviewList = true;
    } else if (rl.unreadable.length) {
      add("review list", "warn", `the server's role cannot SELECT ${rl.unreadable.join(" or ")}: the review_list tool faults naming the table, as the claims are what it lists`,
          "Grant the claims group (SMD-3597; migration 158 widened it): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups claims (db/README.md, Grants for a capturing role). The read also scores each claim's ticket as the agenda does, so the role needs the priority and items groups too: the priority and open items rows say whether it holds them.");
    } else {
      add("review list", "ok", "review_list present; the server's role reads the claims it lists");
    }
  }

  /**
   * Migration 116's priority assertions (SMD-3664): the functions set_priority, clear_priority and
   * priority_history call, under 116's signatures, and the server role's `priority` grant — soft, as 115's
   * claims group is (116's PRIVILEGES: a role without it is refused the priority calls alone, naming the
   * table). Nothing to read before 116: a skip.
   */
  {
    const PRIORITY_FNS = ["assert_priority(text,text,integer,timestamptz,timestamptz,text,text,text,boolean,jsonb)", "clear_priority(text,text,jsonb)",
      "priority_history(text,text)", "ob1_priority_item(text,text)", "ob1_priority_item_exists(text,text)", "ob1_priority_winner(text,text)", "ob1_priority_json(public.priority_assertions)"];
    // The group's grants, each table and privilege a pair, read from db/grants.mjs's ROLE_GRANTS — the list
    // `migrate.ts --grant` grants — not copied here (review pass 1: a copy drifts from a group that grows).
    const PRIORITY_GRANTS = ROLE_GRANTS.priority.flatMap((g) => (g.table ? g.privileges.map((p) => [g.table as string, p, g.since] as const) : []));
    // Its own read, caught here, as the ticket claims' is: a refusal warns this row alone.
    const prRows = await sql.unsafe(`
            SELECT to_regclass('public.priority_assertions') IS NOT NULL AS has_table,
                   ARRAY(SELECT f FROM unnest(ARRAY[${PRIORITY_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   CASE WHEN to_regclass('public.priority_assertions') IS NULL THEN NULL
                        ELSE ARRAY(SELECT g.t || ' ' || g.p FROM (VALUES ${PRIORITY_GRANTS.map(([t, p, since]) => `('${t}', '${p}', '${since}')`).join(", ")}) g(t, p, since)
                                    -- CASE, not OR: Postgres keeps no order among OR's arms, and the text form raises for a
                                    -- table that is not there (review pass 1; the write-privileges row's guard). A table a
                                    -- later migration adds, absent, is no grant missing: 117's open_items on a brain at 116
                                    -- (SMD-3665 review pass 3); 116's own, absent, still are (pass 5).
                                    WHERE CASE WHEN to_regclass('public.' || g.t) IS NULL THEN g.since <= '116' ELSE NOT has_table_privilege('public.' || g.t, g.p) END) END AS ungranted,
                   -- 172's override step, which the writers skip without the findings' grants (SMD-5390 review pass 3).
                   to_regprocedure('public.ob1_priority_override_step(text, text, timestamp with time zone)') IS NOT NULL AS has_override_step`)
      .then((r) => r as (GrantsRow & { has_override_step: boolean })[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const pr = Array.isArray(prRows) ? prRows[0] : null;
    if (!pr) {
      add("priority", "warn", `could not verify: ${(prRows as Error).message}`, "The check reads priority_assertions and 116's functions in public; the message says why it failed.");
    } else if (!pr.has_table) {
      add("priority", "skip", "not checked — priority_assertions does not exist (migration 116 not applied)");
    } else if (pr.missing.length) {
      add("priority", "fail", `migration 116's ${pr.missing.join(", ")} missing under 116's signature; set_priority, clear_priority and priority_history call them`,
          ledgerRemedy("116", "Apply db/migrations/116_priority_assertions.sql."));
    } else if (pr.ungranted?.length) {
      add("priority", "warn", `the server's role holds no ${pr.ungranted.join(", ")}: ${priorityUngrantedWords(pr.ungranted, pr.has_override_step)}`,
          PRIORITY_GRANT_FIX);
    } else {
      add("priority", "ok", "assert_priority, clear_priority, priority_history and their helpers present; the server's role holds the priority group");
    }
  }

  /**
   * Migration 117's open items (SMD-3665 PR 2): the functions the item tools call, under 117's signatures, and
   * the server role's `items` grant — soft, as the priority group is (117's PRIVILEGES: a role without it is
   * refused the item calls alone, naming the table). Nothing to read before 117: a skip.
   */
  {
    const ITEM_FNS = ["open_item(text,text,text,uuid,text,boolean,jsonb)", "update_item(text,jsonb,jsonb)", "set_item_status(text,text,text,jsonb)",
      "propose_item_close(text,text,uuid,text,text,jsonb)", "decide_item_close(uuid,boolean,text,jsonb)", "open_item_history(text)", "ob1_item_json(public.open_items)"];
    // The group's grants from ROLE_GRANTS, as the priority row reads its own.
    const ITEM_GRANTS = ROLE_GRANTS.items.flatMap((g) => (g.table ? g.privileges.map((p) => [g.table as string, p] as const) : []));
    const itRows = await sql.unsafe(`
            SELECT to_regclass('public.open_items') IS NOT NULL AS has_table,
                   ARRAY(SELECT f FROM unnest(ARRAY[${ITEM_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   CASE WHEN to_regclass('public.open_items') IS NULL THEN NULL
                        ELSE ARRAY(SELECT g.t || ' ' || g.p FROM (VALUES ${ITEM_GRANTS.map(([t, p]) => `('${t}', '${p}')`).join(", ")}) g(t, p)
                                    -- CASE, not OR, as the priority row's: the text form raises for a table not there.
                                    WHERE CASE WHEN to_regclass('public.' || g.t) IS NULL THEN true ELSE NOT has_table_privilege('public.' || g.t, g.p) END) END AS ungranted`)
      .then((r) => r as GrantsRow[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const it = Array.isArray(itRows) ? itRows[0] : null;
    if (!it) {
      add("open items", "warn", `could not verify: ${(itRows as Error).message}`, "The check reads open_items and 117's functions in public; the message says why it failed.");
    } else if (!it.has_table) {
      add("open items", "skip", "not checked — open_items does not exist (migration 117 not applied)");
    } else if (it.missing.length) {
      add("open items", "fail", `migration 117's ${it.missing.join(", ")} missing under 117's signature; the open-item tools call them`,
          ledgerRemedy("117", "Apply db/migrations/117_open_items.sql."));
    } else if (it.ungranted?.length) {
      // The reads (item_history, list_items) need SELECT on the three tables; the writers need every grant.
      // By table, as the priority row names its calls (review pass 3): open_items is every tool's; the events
      // are item_history's and the writers'; the proposals list_items', item_history's and the writers'.
      const reads = it.ungranted.filter((g) => g.endsWith(" SELECT"));
      const failing = reads.some((g) => g.startsWith("open_items ")) ? "every open-item tool, set_priority on an open item, and agenda (SMD-3669)"
        : reads.some((g) => g.startsWith("open_item_close_proposals ")) ? "list_items, item_history and the open-item writers"
        : reads.length ? "item_history and the open-item writers"
        : "the open-item writers (open_item, update_item, set_item_status, propose_item_close and decide_item_close)";
      // plan_context's board is the agenda's (SMD-2684): without open_items it answers with no board, a gap.
      const besides = reads.some((g) => g.startsWith("open_items ")) ? "; plan_context answers with no board (SMD-2684)" : ", and nothing else does";
      add("open items", "warn", `the server's role holds no ${it.ungranted.join(", ")}: ${failing} fail naming the table${besides}`,
          "Grant the items group (SMD-3665): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups items (db/README.md, Grants for a capturing role).");
    } else {
      add("open items", "ok", "open_item, update_item, set_item_status, propose_item_close, decide_item_close, open_item_history and their helpers present; the server's role holds the items group");
    }
  }

  /**
   * Migration 134's deliverables (SMD-1715 PR 2): the functions the deliverable tools call, under 134's
   * signatures, and the server role's `deliverables` grant — soft, as the items group is (134's PRIVILEGES: a
   * role without it is refused the deliverable calls alone, naming the table). Nothing to read before 134: a skip.
   */
  {
    const DELIVERABLE_FNS = ["record_deliverable(text,text,text,jsonb)", "verify_deliverable(text,text,text,text,jsonb)", "deliverable_history(text)"];
    // The group's grants from ROLE_GRANTS: its tables' and its sequence's (the event trigger draws each seq by nextval).
    const DELIVERABLE_GRANTS = ROLE_GRANTS.deliverables.flatMap((g) => g.privileges.map((p) => [g.table ? "t" : "s", (g.table ?? g.sequence) as string, p] as const));
    const dRows = await sql.unsafe(`
            SELECT to_regclass('public.deliverable_events') IS NOT NULL AS has_table,
                   ARRAY(SELECT f FROM unnest(ARRAY[${DELIVERABLE_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   CASE WHEN to_regclass('public.deliverable_events') IS NULL THEN NULL
                        ELSE ARRAY(SELECT g.o || ' ' || g.p FROM (VALUES ${DELIVERABLE_GRANTS.map(([k, o, p]) => `('${k}', '${o}', '${p}')`).join(", ")}) g(k, o, p)
                                    -- CASE, not OR, as the items row's: the text form raises for an object not there.
                                    WHERE CASE WHEN to_regclass('public.' || g.o) IS NULL THEN true
                                               WHEN g.k = 's' THEN NOT has_sequence_privilege('public.' || g.o, g.p)
                                               ELSE NOT has_table_privilege('public.' || g.o, g.p) END) END AS ungranted`)
      .then((r) => r as GrantsRow[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const dl = Array.isArray(dRows) ? dRows[0] : null;
    if (!dl) {
      add("deliverables", "warn", `could not verify: ${(dRows as Error).message}`, "The check reads deliverable_events and 134's functions in public; the message says why it failed.");
    } else if (!dl.has_table) {
      add("deliverables", "skip", "not checked — deliverable_events does not exist (migration 134 not applied)");
    } else if (dl.missing.length) {
      add("deliverables", "fail", `migration 134's ${dl.missing.join(", ")} missing under 134's signature; the deliverable tools call them`,
          ledgerRemedy("134", "Apply db/migrations/134_deliverables.sql."));
    } else if (dl.ungranted?.length) {
      // deliverable_history reads the events and the facet; the writers need every grant.
      const reads = dl.ungranted.some((g) => g === "deliverable_events SELECT" || g === "thought_facets SELECT");
      add("deliverables", "warn", `the server's role holds no ${dl.ungranted.join(", ")}: ${reads ? "every deliverable tool fails" : "capture_deliverable and verify_deliverable fail"} naming the table, and nothing else does`,
          "Grant the deliverables group (SMD-1715): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups deliverables (db/README.md, Grants for a capturing role).");
    } else {
      add("deliverables", "ok", "record_deliverable, verify_deliverable, and deliverable_history present; the server's role holds the deliverables group");
    }
  }

  /**
   * Migration 174's ticket approvals (SMD-5000 PR 1b): the functions the approval tools call, under 174's
   * signatures, and the server role's grants on 174's two tables — the claims group's, which 174 carries to every
   * role holding INSERT on work_claims; a role granted the group in pieces lacks them. Soft, as 174's PRIVILEGES
   * says: a role without them is refused the approval calls alone, naming the table. Nothing to read before 174: a skip.
   * Once 185's rule stands (SMD-5605), approve_ticket and ob1_approval_read must call it: 174 or 176 applied by hand
   * puts back a body that holds an agent decider to no operator record, every function still present (review pass 1).
   * Each body is matched on its own call, exactly, with no LIKE wildcard: a body that names the rule in a comment, or
   * calls it and drops the answer, is not 185's (review pass 2). So a later migration that carries either body keeps
   * that call's text, or updates the two strings here (review pass 3). The rule's two helpers must stand beside it, or
   * an agent decider's approval or read of text trusted by its sources raises (review pass 4).
   */
  {
    const APPROVAL_FNS = ["approve_ticket(text,text,text,text,text,jsonb)", "withdraw_ticket_approval(text,jsonb)", "ticket_approvals(text,bigint)"];
    const APPROVAL_TABLES = new Set(["ticket_approvals", "approval_deciders"]);
    const APPROVAL_GRANTS = ROLE_GRANTS.claims.filter((g) => g.table && APPROVAL_TABLES.has(g.table)).flatMap((g) => g.privileges.map((p) => [g.table as string, p] as const));
    const aRows = await sql.unsafe(`
            SELECT to_regclass('public.ticket_approvals') IS NOT NULL AS has_table,
                   ARRAY(SELECT f FROM unnest(ARRAY[${APPROVAL_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   CASE WHEN to_regclass('public.ticket_approvals') IS NULL THEN NULL
                        ELSE ARRAY(SELECT g.o || ' ' || g.p FROM (VALUES ${APPROVAL_GRANTS.map(([o, p]) => `('${o}', '${p}')`).join(", ")}) g(o, p)
                                    WHERE CASE WHEN to_regclass('public.' || g.o) IS NULL THEN true
                                               ELSE NOT has_table_privilege('public.' || g.o, g.p) END) END AS ungranted,
                   to_regprocedure('public.ob1_agent_decider_rule(text,text,text,uuid,jsonb)') IS NOT NULL AS has_rule,
                   ARRAY(SELECT f FROM unnest(ARRAY['ob1_agent_decider_own_records(text,text,text,uuid,boolean)', 'ob1_agent_decider_ticket_passes(text,uuid)']) f
                          WHERE to_regprocedure('public.' || f) IS NULL) AS helpers_missing,
                   ARRAY(SELECT c.f FROM (VALUES ('approve_ticket(text,text,text,text,text,jsonb)', 'v_rule := ob1_agent_decider_rule(v_issue, v_copy.title_sha256, v_copy.description_sha256, v_who.agent_id, v_class)'),
                                                 ('ob1_approval_read(ticket_approvals,text,text)', 'ob1_agent_decider_rule(a.issue, a.title_sha256, a.description_sha256, a.decider_agent_id, c.cls)')) c(f, call)
                          WHERE to_regprocedure('public.' || c.f) IS NOT NULL
                            AND strpos((SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.' || c.f)), c.call) = 0) AS unruled`)
      .then((r) => r as (GrantsRow & { has_rule: boolean; helpers_missing: string[]; unruled: string[] })[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const ap = Array.isArray(aRows) ? aRows[0] : null;
    if (!ap) {
      add("approvals", "warn", `could not verify: ${(aRows as Error).message}`, "The check reads ticket_approvals and 174's functions in public; the message says why it failed.");
    } else if (!ap.has_table) {
      add("approvals", "skip", "not checked — ticket_approvals does not exist (migration 174 not applied)");
    } else if (ap.missing.length) {
      // 174 by hand puts its approve_ticket and ob1_approval_read back over 176's and 185's (SMD-5001, SMD-5605), which
      // hold an agent decider to its text: the files after it name them, unless the ledger reads one not applied yet.
      const with176 = !(ledgerRead && !ledger.has("176"));
      const with185 = with176 && !(ledgerRead && !ledger.has("185"));
      add("approvals", "fail", `migration 174's ${ap.missing.join(", ")} missing under 174's signature; the approval tools call them`,
          ledgerRemedy("174", with185
            ? "Apply db/migrations/174_ticket_approvals.sql, then 176_ticket_text_provenance.sql and 185_agent_decider_rule.sql (185 the last definer of approve_ticket and ob1_approval_read)."
            : with176
            ? "Apply db/migrations/174_ticket_approvals.sql, then 176_ticket_text_provenance.sql (176 the last definer of approve_ticket and ob1_approval_read)."
            : "Apply db/migrations/174_ticket_approvals.sql."));
    } else if (ap.has_rule && ap.helpers_missing.length) {
      // The rule calls its two helpers: without them an agent decider's approval or read of text trusted by its sources
      // raises (review pass 4).
      add("approvals", "fail", `migration 185's ${ap.helpers_missing.join(" and ")} missing beside its ob1_agent_decider_rule, which calls them: an agent decider's approval and read of text trusted by its sources fail`,
          ledgerRemedy("185", "Apply db/migrations/185_agent_decider_rule.sql."));
    } else if (ap.has_rule && ap.unruled.length) {
      // The grants said too, so a role short of them is not found only at the next start (review pass 3).
      add("approvals", "fail", `${ap.unruled.join(" and ")} ${ap.unruled.length > 1 ? "do" : "does"} not call migration 185's ob1_agent_decider_rule: an agent decider's approval is not held to an operator's record of its text (174 or 176 applied by hand over 185, or a later file that carries the body without 185's call)`
          + (ap.ungranted?.length ? `; and the server's role holds no ${ap.ungranted.join(", ")}` : ""),
          ledgerRemedy("185", "Apply db/migrations/185_agent_decider_rule.sql.") + (ap.ungranted?.length ? " Then grant the claims group (SMD-5000): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups claims." : ""));
    } else if (ap.ungranted?.length) {
      // What each grant breaks: a SELECT every tool (each reads the tables); UPDATE both writers (an approval
      // closes the one it replaces, a withdrawal closes); INSERT approve_ticket alone (review pass 1).
      const fails = ap.ungranted.some((g) => g.endsWith(" SELECT")) ? "every approval tool fails"
        : ap.ungranted.some((g) => g.endsWith(" UPDATE")) ? "approve_ticket and withdraw_ticket_approval fail" : "approve_ticket fails";
      add("approvals", "warn", `the server's role holds no ${ap.ungranted.join(", ")}: ${fails} naming the table, and nothing else does`,
          "Grant the claims group (SMD-5000): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups claims (db/README.md, Grants for a capturing role).");
    } else {
      add("approvals", "ok", `approve_ticket, withdraw_ticket_approval and ticket_approvals present${ap.has_rule ? ", both approval bodies calling migration 185's agent decider's rule" : ""}; the server's role holds the claims group's grants on ticket_approvals and approval_deciders`);
    }
  }

  /**
   * Migration 176's ticket text provenance (SMD-5001 PR 2), the `text provenance` row (025's lineage row is
   * `provenance`: review pass 1): the functions the provenance tools call, under 176's signatures, and the server
   * role's grants on ticket_text_provenance — the claims group's, which 176 carries to every role holding INSERT on
   * work_claims, as 174 does its own. Soft, as 174's row is: a role without them is refused the provenance calls,
   * and an approval read through 176's class, alone, naming the table. Nothing to read before 176: a skip.
   */
  {
    const PROVENANCE_FNS = ["record_ticket_text(text,jsonb,text,text,text,jsonb)", "withdraw_ticket_text(uuid,jsonb)", "ticket_text_provenance(text,text,text)"];
    const PROVENANCE_GRANTS = ROLE_GRANTS.claims.filter((g) => g.table === "ticket_text_provenance").flatMap((g) => g.privileges.map((p) => [g.table as string, p] as const));
    const pRows = await sql.unsafe(`
      SELECT to_regclass('public.ticket_text_provenance') IS NOT NULL AS has_table,
             ARRAY(SELECT f FROM unnest(ARRAY[${PROVENANCE_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
             CASE WHEN to_regclass('public.ticket_text_provenance') IS NULL THEN NULL
                  ELSE ARRAY(SELECT g.o || ' ' || g.p FROM (VALUES ${PROVENANCE_GRANTS.map(([o, p]) => `('${o}', '${p}')`).join(", ")}) g(o, p)
                              WHERE NOT has_table_privilege('public.' || g.o, g.p)) END AS ungranted`)
      .then((r) => r as GrantsRow[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const pv = Array.isArray(pRows) ? pRows[0] : null;
    if (!pv) {
      add("text provenance", "warn", `could not verify: ${(pRows as Error).message}`, "The check reads ticket_text_provenance and 176's functions in public; the message says why it failed.");
    } else if (!pv.has_table) {
      add("text provenance", "skip", "not checked — ticket_text_provenance does not exist (migration 176 not applied)");
    } else if (pv.missing.length) {
      // 176 by hand puts its approve_ticket and ob1_approval_read back over 185's (SMD-5605), which hold an agent
      // decider to an operator's record: 185 named after it, unless the ledger reads it not applied yet.
      const with185 = !(ledgerRead && !ledger.has("185"));
      add("text provenance", "fail", `migration 176's ${pv.missing.join(", ")} missing under 176's signature; the provenance tools call them`,
          ledgerRemedy("176", with185
            ? "Apply db/migrations/176_ticket_text_provenance.sql, then 185_agent_decider_rule.sql (185 the last definer of approve_ticket and ob1_approval_read)."
            : "Apply db/migrations/176_ticket_text_provenance.sql."));
    } else if (pv.ungranted?.length) {
      // What each grant breaks: SELECT every provenance tool, and an approval by a decider not of operator kind
      // (approve_ticket classes its text, ticket_approvals reads that class); UPDATE both writers (a record is
      // read FOR UPDATE, and a withdrawal closes one); INSERT record_ticket_text alone. ticket_approvals reads
      // every approval in one statement, so one by a decider not of operator kind fails the whole read (review
      // pass 1).
      const fails = pv.ungranted.some((g) => g.endsWith(" SELECT")) ? "every provenance tool, approve_ticket by a decider not of operator kind, and ticket_approvals whole wherever such a decider's approval is open, fail"
        : pv.ungranted.some((g) => g.endsWith(" UPDATE")) ? "record_ticket_text and withdraw_ticket_text fail" : "record_ticket_text fails";
      add("text provenance", "warn", `the server's role holds no ${pv.ungranted.join(", ")}: ${fails} naming the table, and nothing else does`,
          "Grant the claims group (SMD-5001): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups claims (db/README.md, Grants for a capturing role).");
    } else {
      add("text provenance", "ok", "record_ticket_text, withdraw_ticket_text and ticket_text_provenance present; the server's role holds the claims group's grants on ticket_text_provenance");
    }
  }

  /**
   * Migration 173's support records (SMD-3896 PR 2): the functions capture_thought's and update_thought's
   * `support` and the thought_support and thought_dependents tools call, under 173's signatures, and the server
   * role's `support` grant — soft, as the deliverables group is (173's PRIVILEGES): a role without it is refused
   * those calls, naming the table, and the warning below says which others fail. The group's tables and its view,
   * each by has_table_privilege, which reads a view's privileges as a table's. Before 173 (no function, no view,
   * and a ledger that does not record it) a skip; a function or the view missing where 173 stands, a failure.
   */
  {
    const SUPPORT_FNS = ["record_support(uuid,jsonb)", "support_of(uuid)", "support_dependents(uuid,integer)"];
    // The group's grants from ROLE_GRANTS: its tables' and its view's.
    // 190's two (SMD-3895 PR 2) are the upstreams row's below, so a brain before 190 reads this row as it did.
    const SUPPORT_GRANTS = ROLE_GRANTS.support.filter((g) => !UPSTREAMS_OBJECTS.has((g.table ?? g.view) as string))
      .flatMap((g) => g.privileges.map((p) => [(g.table ?? g.view) as string, p] as const));
    const sRows = await sql.unsafe(`
            SELECT to_regclass('public.thought_support_entries') IS NOT NULL AS has_view,
                   ARRAY(SELECT f FROM unnest(ARRAY[${SUPPORT_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   ARRAY(SELECT g.o || ' ' || g.p FROM (VALUES ${SUPPORT_GRANTS.map(([o, p]) => `('${o}', '${p}')`).join(", ")}) g(o, p)
                          -- CASE, not OR, as the deliverables row's: the text form raises for an object not there.
                          WHERE CASE WHEN to_regclass('public.' || g.o) IS NULL THEN true ELSE NOT has_table_privilege('public.' || g.o, g.p) END) AS ungranted,
                   -- 181 (SMD-5472): its helper stands; the reads that should call it, by their marker and the view's text.
                   to_regprocedure('public.ob1_forget_stripped(uuid, uuid)') IS NOT NULL AS has_181,
                   ARRAY(SELECT x.n FROM (VALUES
                            ('support_of', (SELECT p.prosrc LIKE '%ob1:support-reads-forgotten-sources%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.support_of(uuid)'))),
                            ('support_dependents', (SELECT p.prosrc LIKE '%ob1:support-reads-forgotten-sources%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.support_dependents(uuid,integer)'))),
                            ('thought_support_entries', pg_get_viewdef(to_regclass('public.thought_support_entries')) LIKE '%ob1_forget_stripped%')
                          ) x(n, ok) WHERE x.ok IS NOT TRUE) AS before_181,
                   -- 182 (SMD-5645): the two bodies that admit a derived_from source in no set, by their marker.
                   ARRAY(SELECT x.n FROM (VALUES
                            ('thought_facets_validate', (SELECT p.prosrc LIKE '%ob1:derived-from-in-no-set%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.thought_facets_validate()'))),
                            ('record_support', (SELECT p.prosrc LIKE '%ob1:derived-from-in-no-set%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.record_support(uuid,jsonb)')))
                          ) x(n, ok) WHERE x.ok IS NOT TRUE) AS before_182`)
      .then((r) => r as (GrantsRow & { has_view: boolean; has_181: boolean; before_181: string[]; before_182: string[] })[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const sp = Array.isArray(sRows) ? sRows[0] : null;
    const missing = sp ? [...sp.missing, ...(sp.has_view ? [] : ["the view thought_support_entries"])] : [];
    if (!sp) {
      add("support", "warn", `could not verify: ${(sRows as Error).message}`, "The check reads 173's functions and thought_support_entries in public; the message says why it failed.");
    } else if (missing.length === SUPPORT_FNS.length + 1 && !ledger.has("173")) {
      add("support", "skip", "not checked — record_support does not exist (migration 173 not applied); until it is, update_thought with support alone, thought_support and thought_dependents fail, and a capture's or an edit's support record is not written (its reply says UNAVAILABLE, no_record_support, the thought standing)");
    } else if (missing.length) {
      add("support", "fail", `migration 173's ${missing.join(", ")} missing under 173's signature; capture_thought's and update_thought's support, thought_support and thought_dependents call them`,
          ledgerRemedy("173", "Apply db/migrations/173_support_records.sql."));
    } else if ((sp.has_181 && sp.before_181.length) || (sp.before_182.length && !(ledgerRead && !ledger.has("182")))) {
      // 173 applied by hand where 181 stands (SMD-5472): the reads are 173's again, and a source a forget stripped
      // from a thought's derived_from vanishes from them instead of reading forgotten. And 182 (SMD-5645, review pass
      // 3): the validator and record_support without 182's marker refuse a derived_from source in no set, so every
      // record the server writes from a capture's derived_from_versions is refused (BAD_RECORD), a capture-only key
      // told nothing. Said where 182 stands or cannot be told from the ledger (a ledger read that stops before 182 is
      // 182 not yet applied, the ledger row's to say); 173 re-applied over both says both, its remedy 181 then 182.
      const reads181 = sp.has_181 && sp.before_181.length > 0;
      const before182 = sp.before_182.length > 0 && !(ledgerRead && !ledger.has("182"));
      const said181 = reads181 ? `${sp.before_181.join(", ")} ${sp.before_181.length === 1 ? "is" : "are"} 173's where 181 stands: a re-applied 173 put ${sp.before_181.length === 1 ? "it" : "them"} back, so a source a forget stripped from a thought's derived_from vanishes from the support reading instead of reading forgotten` : "";
      const said182 = before182
        ? `${sp.before_182.join(" and ")} ${sp.before_182.length === 1 ? "is" : "are"} from before migration 182 (182 not applied, or 173 re-applied by hand over it): a capture's derived_from_versions record names its sources in no set, which ${sp.before_182.length === 1 ? "it refuses" : "they refuse"}, so it is not written (BAD_RECORD; a capture-only key is told nothing)`
        : "";
      const APPLY_182 = "Apply db/migrations/182_derived_from_no_set.sql.";
      add("support", "warn", [said181, said182].filter(Boolean).join("; and "),
          reads181 ? ledgerRemedy("181", `Apply db/migrations/181_forget_and_support.sql.${before182 ? " Then apply db/migrations/182_derived_from_no_set.sql — it last defines thought_facets_validate and record_support, which 173 put back too." : ""}`)
            : ledgerRemedy("182", APPLY_182));
    } else if (sp.ungranted?.length) {
      // support_dependents reads thought_facets and thoughts alone; support_of reads thought_facets, the
      // supersession pointers and the forgotten ledger; record_support reads all three (support_of among them)
      // and writes thought_facets. So each call is named by the grants it reads (review pass 2): a role short of
      // the pointers or the ledger alone keeps thought_dependents. No call of the server's reads the view or the
      // repository: a role short of those alone fails nothing, and is told so. Beside a capture or an edit the
      // record's write is a value (review pass 1): the thought stands, the reply saying UNAVAILABLE; update_thought
      // with support alone writes nothing else, and fails. The pointers' and the ledger's SELECT are the capture
      // group's too, so "nothing else" is not said for them (review pass 2): without the ledger's, every capture
      // and change of text fails first (144's ob1_text_forgotten_at reads it as the caller), and the write
      // privileges row says so. So are thought_facets' SELECT and UPDATE (review pass 3): without either, every
      // delete of a thought fails, as 042's citation guard and 084's close of relations, AFTER DELETE triggers
      // on thoughts, read and write thought_facets as the caller.
      const short = (g: string) => (sp.ungranted ?? []).includes(g);
      const facetsRead = short("thought_facets SELECT");
      const ledgerRead = short("ob1_superseded_by SELECT") || short("thought_forgotten SELECT");
      const writes = short("thought_facets INSERT") || short("thought_facets UPDATE");
      const failing = [...(facetsRead || ledgerRead ? ["thought_support"] : []), ...(facetsRead ? ["thought_dependents"] : []),
        ...(facetsRead || ledgerRead || writes ? ["update_thought with support alone"] : [])];
      const unwritten = "a capture's or an edit's support record is not written (its reply says UNAVAILABLE, the thought standing)";
      const fail = failing.length === 1 ? `${failing[0]} fails` : `${failing.slice(0, -1).join(", ")} and ${failing[failing.length - 1]} fail`;
      const captureFails = [
        ...(short("thought_forgotten SELECT") ? ["before them every capture and change of text fails, as ob1_text_forgotten_at reads thought_forgotten as the caller"] : []),
        ...(facetsRead || short("thought_facets UPDATE") ? ["every delete of a thought fails, as 042's citation guard and 084's close of relations read and write thought_facets as the caller"] : []),
      ];
      const rest = captureFails.length
        ? `${captureFails.join("; ")} (the capture group's grants too: the write privileges row)`
        : short("ob1_superseded_by SELECT") ? "what else fails is the write privileges row's (ob1_superseded_by's SELECT is a grant of the capture group's)" : "nothing else fails";
      // Without thought_forgotten, thought_impact answers but gives no upstream entries: 191's marks read it (SMD-3895 PR 3).
      const impactLoses = short("thought_forgotten SELECT") ? "; thought_impact gives no upstream entries (upstreamsRead false)" : "";
      add("support", "warn", `the server's role holds no ${sp.ungranted.join(", ")}: ${failing.length ? `${fail} naming the table, and ${unwritten}${impactLoses}; ${rest}` : "no call of the server's fails, but the role is short of the support group"}`,
          "Grant the support group (SMD-3896): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups support (db/README.md, Grants for a capturing role).");
    } else {
      add("support", "ok", "record_support, support_of, support_dependents and thought_support_entries present; the server's role holds the support group");
    }
  }

  /**
   * Migration 190's upstream entries (SMD-3895 PR 2): the functions capture_thought's and update_thought's `upstreams`,
   * thought_upstreams and withdraw_upstream call, under 190's signatures, the table, and the server role's grants on it
   * and on thought_sources (the `moved` mark every read reads) — the support group's since 190, soft as the support record: a role
   * without them writes no entries (the reply's upstreams UNAVAILABLE, the thought standing), and thought_upstreams
   * and withdraw_upstream fail. Before 190 (none of them, and a ledger that does not record it) a skip.
   */
  {
    // record_import_upstream too (review pass 2): ingest-structure.ts skips the import entry where it is missing.
    const UPSTREAMS_FNS = ["record_thought_upstreams(uuid,jsonb)", "record_import_upstream(uuid)", "withdraw_thought_upstream(uuid,text,jsonb)", "thought_upstreams(uuid)"];
    const UPSTREAMS_GRANTS = ROLE_GRANTS.support.filter((g) => UPSTREAMS_OBJECTS.has((g.table ?? g.view) as string))
      .flatMap((g) => g.privileges.map((p) => [(g.table ?? g.view) as string, p] as const));
    const uRows = await sql.unsafe(`
            SELECT to_regclass('public.thought_upstreams') IS NOT NULL AS has_table,
                   ARRAY(SELECT f FROM unnest(ARRAY[${UPSTREAMS_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   ARRAY(SELECT g.o || ' ' || g.p FROM (VALUES ${UPSTREAMS_GRANTS.map(([o, p]) => `('${o}', '${p}')`).join(", ")}) g(o, p)
                          WHERE CASE WHEN to_regclass('public.' || g.o) IS NULL THEN true ELSE NOT has_table_privilege('public.' || g.o, g.p) END) AS ungranted`)
      .then((r) => r as (GrantsRow & { has_table: boolean })[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const up = Array.isArray(uRows) ? uRows[0] : null;
    const missing = up ? [...up.missing, ...(up.has_table ? [] : ["the table thought_upstreams"])] : [];
    if (!up) {
      add("upstreams", "warn", `could not verify: ${(uRows as Error).message}`, "The check reads 190's functions and thought_upstreams in public; the message says why it failed.");
    } else if (missing.length === UPSTREAMS_FNS.length + 1 && !ledger.has("190")) {
      add("upstreams", "skip", "not checked — thought_upstreams does not exist (migration 190 not applied); until it is, an edit of upstreams alone, thought_upstreams and withdraw_upstream fail, and the upstream entries beside a capture or another edit are not written (its reply says UNAVAILABLE, no_record_upstreams, the thought standing)");
    } else if (missing.length) {
      add("upstreams", "fail", `migration 190's ${missing.join(", ")} missing under 190's signature; capture_thought's and update_thought's upstreams, thought_upstreams and withdraw_upstream call them`,
          ledgerRemedy("190", "Apply db/migrations/190_thought_upstreams.sql."));
    } else if (up.ungranted?.length) {
      // What each missing grant costs (review passes 2 and 3): a SELECT the reads need, the read tool and both reads'
      // entries; UPDATE, the withdrawal (it locks and closes); any of them, the entries a write sends.
      const readsLose = up.ungranted.some((g) => /^thought_(upstreams|sources) SELECT$/.test(g));
      const withdrawFails = readsLose || up.ungranted.includes("thought_upstreams UPDATE");
      const tools = [...(readsLose ? ["thought_upstreams"] : []), ...(withdrawFails ? ["withdraw_upstream"] : [])];
      const parts = [...(tools.length ? [`${tools.join(" and ")} ${tools.length === 1 ? "fails" : "fail"} naming the table`] : []),
        "a capture's or an edit's upstream entries are not written (its reply says UNAVAILABLE, no_upstreams_grant, the thought standing)",
        ...(readsLose ? ["thought_support and thought_impact give no upstream entries (upstreamsRead false)"] : [])];
      const said = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
      add("upstreams", "warn", `the server's role holds no ${up.ungranted.join(", ")}: ${said}; nothing else fails`,
          "Grant the support group (SMD-3895): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups support (db/README.md, Grants for a capturing role).");
    } else {
      add("upstreams", "ok", "record_thought_upstreams, record_import_upstream, withdraw_thought_upstream, thought_upstreams and their table present; the server's role holds the grants on them");
    }
  }

  /**
   * Migration 191's derivation read (SMD-3895 PR 3): thought_provenance, which thought_support and thought_impact read
   * in the statement that reads their answer, and its two helpers (the acquisition read and the backup's filter), under
   * 191's signatures. Without the first two both reads still answer, `provenance` null; without the third db/backup.ts
   * passes over thought_upstreams. So a brain before 191 is a skip, and a function missing where the ledger records
   * 191, or one there beside another missing, a failure naming what that one costs. Every one runs as its caller
   * (review pass 1): a role that cannot SELECT thought_audit (the capture group's) reads no acquisition, a warning; the
   * upstreams row checks thought_upstreams' grants.
   */
  {
    const PROVENANCE_FNS = ["thought_provenance(uuid[])", "ob1_thought_acquisition(uuid[])", "ob1_upstream_forgotten_ref(text)"];
    const pRows = await sql.unsafe(`
            SELECT ARRAY(SELECT f FROM unnest(ARRAY[${PROVENANCE_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   -- CASE, not OR: the text form raises for a table not there.
                   CASE WHEN to_regclass('public.thought_audit') IS NULL THEN false ELSE has_table_privilege('public.thought_audit', 'SELECT') END AS audit_read`)
      .then((r) => r as { missing: string[]; audit_read: boolean }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const pv = Array.isArray(pRows) ? pRows[0] : null;
    const APPLY_191 = "Apply db/migrations/191_thought_provenance.sql.";
    // What the missing ones cost: the reads' provenance (the read or its acquisition helper), the backup's table (its filter).
    const missingReads = pv ? pv.missing.some((f) => !f.startsWith("ob1_upstream_forgotten_ref")) : false;
    const missingFilter = pv ? pv.missing.some((f) => f.startsWith("ob1_upstream_forgotten_ref")) : false;
    const without = [missingReads ? "thought_support and thought_impact answer without how their thoughts were obtained (provenance null)" : null,
      missingFilter ? "db/backup.ts passes over thought_upstreams" : null].filter((x) => x !== null).join(", and ");
    if (!pv) {
      add("derivation read", "warn", `could not verify: ${(pRows as Error).message}`, "The check reads 191's functions in public; the message says why it failed.");
    } else if (pv.missing.length && ledger.has("191")) {
      add("derivation read", "fail", `migration 191's ${pv.missing.join(", ")} missing though the ledger records 191: ${without}`, REAPPLY);
    } else if (pv.missing.length && pv.missing.length < PROVENANCE_FNS.length) {
      add("derivation read", "fail", `migration 191's ${pv.missing.join(", ")} missing beside the others: ${without}`, ledgerRemedy("191", APPLY_191));
    } else if (pv.missing.length && ledgerPresent && !ledgerRead) {
      add("derivation read", "warn", `${pv.missing.join(", ")} missing, and ${whyUnread}, so whether migration 191 is recorded is unknown; until they are there, ${without}`, ledgerRemedy("191", APPLY_191));
    } else if (pv.missing.length) {
      add("derivation read", "skip", `not checked — thought_provenance does not exist (migration 191 not applied); until it is, ${without}`);
    } else if (!pv.audit_read) {
      add("derivation read", "warn", "the server's role cannot SELECT thought_audit: thought_support and thought_impact give no acquisition (acquisitionRead false), and every capture's audit append fails too (the write privileges row)",
          "Grant the capture group: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture (db/README.md, Grants for a capturing role).");
    } else {
      add("derivation read", "ok", "thought_provenance, ob1_thought_acquisition and ob1_upstream_forgotten_ref present; the server's role reads thought_audit");
    }
  }

  /**
   * Migration 177's impact read (SMD-3897 PR 2): thought_impact and the walk under it, under 177's signatures, which
   * the thought_impact tool calls, and which of the tables the walk reads the server's role may SELECT. A table it may
   * not leaves out the record kinds resting on it, named in each answer's `unread` (thought_facets: support,
   * citation and relation; derivations: lineage; open_items: item), and the walk still answers; thoughts itself
   * faults the tool. Before 177 a skip; a function missing where the ledger records 177, a failure, and where the
   * role cannot read the ledger, a warning; one function there and the other not, a failure whatever the ledger.
   */
  {
    const IMPACT_FNS = ["thought_impact_walk(uuid,text,integer,integer)", "thought_impact(uuid,text,integer,integer,text,integer)"];
    // Each table the walk reads but thoughts, and the kinds its answer leaves out without it (177's v_unread).
    const IMPACT_TABLES: [string, string][] = [["thought_facets", "support, citation and relation"], ["derivations", "lineage"], ["open_items", "item"]];
    const iRows = await sql.unsafe(`
            SELECT ARRAY(SELECT f FROM unnest(ARRAY[${IMPACT_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   -- CASE, not OR: the text form raises for a table not there.
                   ARRAY(SELECT t FROM unnest(ARRAY['thoughts', ${IMPACT_TABLES.map(([t]) => `'${t}'`).join(", ")}]) t
                          WHERE CASE WHEN to_regclass('public.' || t) IS NULL THEN false ELSE NOT has_table_privilege('public.' || t, 'SELECT') END) AS unreadable`)
      .then((r) => r as { missing: string[]; unreadable: string[] }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const im = Array.isArray(iRows) ? iRows[0] : null;
    const APPLY_177 = "Apply db/migrations/177_thought_impact.sql.";
    if (!im) {
      add("impact", "warn", `could not verify: ${(iRows as Error).message}`, "The check reads thought_impact and the tables it reads in public; the message says why it failed.");
    } else if (im.missing.length && ledger.has("177")) {
      add("impact", "fail", `migration 177's ${im.missing.join(" and ")} missing though the ledger records 177; the thought_impact tool faults on every call`, REAPPLY);
    } else if (im.missing.length && im.missing.length < IMPACT_FNS.length) {
      // One there and one not: 177 was applied, whatever the ledger says or whether it can be read (review pass 1).
      add("impact", "fail", `migration 177's ${im.missing.join(" and ")} missing beside the other; the thought_impact tool faults on every call`, ledgerRemedy("177", APPLY_177));
    } else if (im.missing.length && ledgerPresent && !ledgerRead) {
      add("impact", "warn", `${im.missing.join(" and ")} missing, and ${whyUnread}, so whether migration 177 is recorded is unknown; the thought_impact tool faults until it is there`,
          ledgerRemedy("177", APPLY_177));
    } else if (im.missing.length) {
      add("impact", "skip", "not checked — thought_impact does not exist (migration 177 not applied); the thought_impact tool faults until it is");
    } else if (im.unreadable.includes("thoughts")) {
      add("impact", "warn", "the server's role cannot SELECT thoughts: the thought_impact tool faults", "Grant the server its read group (db/README.md, Grants).");
    } else if (im.unreadable.length) {
      const left = IMPACT_TABLES.filter(([t]) => im.unreadable.includes(t));
      add("impact", "warn", `the server's role cannot SELECT ${left.map(([t]) => t).join(", ")}: thought_impact answers without the ${left.map(([, k]) => k).join(", ")} dependents, naming them in unread, and never reads complete`,
          "Grant the server's role SELECT on them, if the read should see those records: thought_facets and derivations are the capture group's, open_items the items group's (db/README.md, Grants).");
    } else {
      add("impact", "ok", "thought_impact and thought_impact_walk present; the server's role reads every table the walk reads");
    }
  }

  /**
   * Migration 169's link words (SMD-5218 review passes 2 and 3): the three bodies that admit the `parent_of` link,
   * read themselves. Each earlier definer applied by hand puts back a body without it, and so does an older tree's
   * --reapply over a ledger that records 169, and no other row sees any of it. What goes wrong depends on which
   * bodies are older, so each is said as it stands beside the others:
   *   - a validator from before 134 refuses whole facet kinds added since (042's every link, relation, subject and
   *     deliverable facet; 120's the deliverable kind), so capture_deliverable and verify_deliverable fail, or
   *     every link write: said first;
   *   - 134's validator under 169's record_source_links refuses a parent_of link a write states, and the whole
   *     write; under 053's writer, which drops the word first, nothing is refused;
   *   - 053's record_source_links drops a parent_of link, and closes a stored one at its parent's next sync;
   *   - 079's rule judges a parent and a child its row names as unlinked, where the child's own row holds no
   *     child_of.
   * The writes of parent_of are board-sync's (SMD-5218 PR 2) and the items file adapter's. A warning in
   * every case, the first too (review pass 3): no row read these bodies before, a brain holding an older one starts
   * today, and test-preflight's own fixtures hold 053's validator for whole stretches; a failure would refuse to
   * start them, where the warning says what fails. Nothing to read where 169's guard would refuse it (053's
   * writer, 079's rule or 134's payload function missing): a skip, naming what is missing.
   */
  {
    const LINK_BODIES = [["thought_facets_validate()", "thought_facets_validate"], ["record_source_links(uuid, text, jsonb)", "record_source_links"], ["consolidation_tickets_linked(jsonb, jsonb)", "consolidation_tickets_linked"]] as const;
    const bodies = `(VALUES ${LINK_BODIES.map(([f, n], i) => `('${f}', '${n}', ${i})`).join(", ")}) v(f, n, i)`;
    const lRows = await sql.unsafe(`
            SELECT ARRAY(SELECT v.f || ' (' || v.n || ')' FROM (VALUES ('record_source_links(uuid, text, jsonb)', '053'), ('consolidation_tickets_linked(jsonb, jsonb)', '079'), ('ob1_deliverable_payload(uuid)', '134')) v(f, n)
                          WHERE to_regprocedure('public.' || v.f) IS NULL) AS before,
                   ARRAY(SELECT v.n FROM ${bodies} WHERE to_regprocedure('public.' || v.f) IS NULL ORDER BY v.i) AS missing,
                   ARRAY(SELECT v.n FROM ${bodies} JOIN pg_proc p ON p.oid = to_regprocedure('public.' || v.f)
                          WHERE p.prosrc NOT LIKE '%''parent_of''%' ORDER BY v.i) AS older,
                   COALESCE((SELECT p.prosrc LIKE '%''deliverable''%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.thought_facets_validate()')), true) AS kinds`)
      .then((r) => r as { before: string[]; missing: string[]; older: string[]; kinds: boolean }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const lk = Array.isArray(lRows) ? lRows[0] : null;
    if (!lk) {
      add("link words", "warn", `could not verify: ${(lRows as Error).message}`, "The check reads three functions' bodies in pg_proc; the message says why it failed.");
    } else if (lk.before.length) {
      add("link words", "skip", `not checked — ${lk.before.join(", ")} missing, which migration 169's parent_of link needs`);
    } else if (lk.older.length || lk.missing.length) {
      const older = new Set(lk.older);
      const harms: string[] = [];
      const preKinds = older.has("thought_facets_validate") && !lk.kinds;
      if (preKinds) harms.push("thought_facets_validate is from before migration 134 too, so it refuses whole facet kinds added since (by its age, every link, relation, subject or deliverable facet): capture_deliverable and verify_deliverable fail, or every link write");
      else if (older.has("thought_facets_validate")) {
        harms.push(older.has("record_source_links")
          ? "thought_facets_validate would refuse a parent_of link, but record_source_links drops it first"
          : "every parent_of link a write states is refused, and the whole write with it");
      }
      if (older.has("record_source_links")) harms.push("a parent_of link is dropped, and one already stored is closed at its parent's next sync");
      if (older.has("consolidation_tickets_linked")) harms.push("a parent and a child its row names, where the child's own row holds no child_of, are judged for supersession as two unlinked tickets");
      if (lk.missing.length) harms.push(`${lk.missing.join(", ")} ${lk.missing.length === 1 ? "is" : "are"} missing`);
      const which = lk.older.length ? `${lk.older.join(", ")} ${lk.older.length === 1 ? "is" : "are"} from before migration 169 (169 not yet applied, an earlier file re-applied by hand over it, or an older tree's --reapply): ` : "";
      add("link words", "warn", `${which}${harms.join("; ")} (SMD-5218)`,
          ledgerRemedy("169", APPLY_169, "Run it from a tree that holds db/migrations/169_parent_of_link.sql: an older tree's --reapply puts the older bodies back."));
    } else {
      add("link words", "ok", "thought_facets_validate, record_source_links and consolidation_tickets_linked admit the parent_of link (migration 169)");
    }
  }

  /**
   * Migration 149's validity read (SMD-3887 PR 2b): thought_validity under 149's signature, which the validity
   * tool calls, and which of the tables it reads the server's role may SELECT. A table it may not leaves the axes
   * resting on it unknown, named in each answer's `unread`; thoughts itself faults the tool. Before 149 a skip;
   * the function missing where the ledger records 149, a failure, and where the role cannot read the ledger, a warning.
   * Since the stale parts' file (SMD-4446) the read reads a settled part's row by its part, so settled_parts is
   * among the tables, where it stands; and a by-hand remedy for 149 names the read's last definer the brain can
   * take, alone: that file (APPLY_149_PARTS), or the partly settled file where 164's read stands
   * (APPLY_149_MARK, PR 3c-3).
   * Since that pull request's review pass 3 the row also asks whether the read under the partly settled mark
   * can run, where thought_validity is the body that carries the mark (its sentinel): 164's function and the
   * two helpers under it, each there and open to this role. With one away or closed the validity call still
   * answers, with no mark, and fetch and the pages answer `settled: null`: pass 2 made that state quiet for
   * the callers, and this row called it ok.
   */
  {
    const VALIDITY_TABLES = ["thoughts", "ob1_superseded_by", "supersession_proposals", "deliverable_events", "thought_facets", "derivations",
      "thought_chunks", "thought_entities", "ob1_entity_edges", "thought_audit", "thought_forgotten", "settled_parts"];
    const vRows = await sql.unsafe(`
            SELECT to_regprocedure('public.thought_validity(uuid[])') IS NOT NULL AS has_fn,
                   to_regclass('public.settled_parts') IS NOT NULL AS has_parts,
                   to_regprocedure('public.settled_parts_on(uuid[], int)') IS NOT NULL AS has_parts_on,
                   COALESCE((SELECT p.prosrc LIKE '%ob1:partly-settled-sits-beside-the-state%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.thought_validity(uuid[])')), false) AS has_mark,
                   to_regprocedure('public.ob1_windows_of(uuid[])') IS NOT NULL AS has_windows,
                   CASE WHEN to_regprocedure('public.ob1_windows_of(uuid[])') IS NULL THEN false
                        ELSE NOT has_function_privilege(to_regprocedure('public.ob1_windows_of(uuid[])'), 'EXECUTE') END AS windows_closed,
                   COALESCE((SELECT p.prosrc LIKE '%ob1:validity-carries-the-window%' FROM pg_proc p WHERE p.oid = to_regprocedure('public.thought_validity(uuid[])')), false) AS has_window,
                   ARRAY(SELECT f FROM unnest(ARRAY[${MARK_READ_FUNCTIONS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS mark_read_missing,
                   ARRAY(SELECT f FROM unnest(ARRAY[${MARK_READ_FUNCTIONS.map((f) => `'${f}'`).join(", ")}]) f
                          WHERE to_regprocedure('public.' || f) IS NOT NULL AND NOT has_function_privilege(to_regprocedure('public.' || f), 'EXECUTE')) AS mark_read_closed,
                   -- CASE, not OR: the text form raises for a table not there.
                   ARRAY(SELECT t FROM unnest(ARRAY[${VALIDITY_TABLES.map((t) => `'${t}'`).join(", ")}]) t
                          WHERE CASE WHEN to_regclass('public.' || t) IS NULL THEN false ELSE NOT has_table_privilege('public.' || t, 'SELECT') END) AS unreadable`)
      .then((r) => r as { has_fn: boolean; has_parts: boolean; has_parts_on: boolean; has_mark: boolean; has_windows: boolean; windows_closed: boolean; has_window: boolean; mark_read_missing: string[]; mark_read_closed: string[]; unreadable: string[] }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const vl = Array.isArray(vRows) ? vRows[0] : null;
    if (!vl) {
      add("validity", "warn", `could not verify: ${(vRows as Error).message}`, "The check reads thought_validity and the tables it reads in public; the message says why it failed.");
    } else if (!vl.has_fn && ledger.has("149")) {
      // Recorded and not there (a --baseline adoption, a dropped function): the tool faults on every call (review pass 1).
      // The ledger records 149 here, so the remedy is the re-run, whatever the schema holds (review pass 3 of PR 3c-3:
      // the by-hand text was built here and never shown).
      add("validity", "fail", "migration 149's thought_validity(uuid[]) missing though the ledger records 149; the validity and revalidate tools fault on every call", REAPPLY);
    } else if (!vl.has_fn && ledgerPresent && !ledgerRead) {
      // Missing, and this role cannot read whether the ledger records 149: a warning, the remedy naming both.
      add("validity", "warn", `thought_validity(uuid[]) missing, and ${whyUnread}, so whether migration 149 is recorded is unknown; the validity and revalidate tools fault until it is there`,
          ledgerRemedy("149", apply149(vl.has_parts, vl.has_parts_on, vl.has_windows)));
    } else if (!vl.has_fn) {
      add("validity", "skip", "not checked — thought_validity does not exist (migration 149 not applied); the validity and revalidate tools fault until it is");
    } else if (vl.unreadable.includes("thoughts")) {
      add("validity", "warn", "the server's role cannot SELECT thoughts: the validity and revalidate tools fault", "Grant the server its read group (db/README.md, Grants).");
    } else {
      // Two warnings that can hold at once, each said where it holds (review pass 4: the second stood behind
      // the first as an else, so it was never said for a role that reads less than every table of the read,
      // which the role db/README.md prescribes for a server is: capture and server, without three of them).
      const missing = vl.mark_read_missing, closed = vl.mark_read_closed;
      const tables = vl.unreadable.length
        ? { what: `the server's role cannot SELECT ${vl.unreadable.join(", ")}: the validity read answers the axes resting on them unknown, naming them in unread`,
            remedy: "Grant the server's role SELECT on them, if the read should see those records (db/README.md, Grants)." }
        : null;
      const mark = vl.has_mark && (missing.length || closed.length)
        ? { what: `the read under its partly settled mark cannot run: ${[missing.length ? `${missing.join(", ")} missing` : "", closed.length ? `${closed.join(", ")} closed to the server's role` : ""].filter(Boolean).join("; ")}. The validity tool answers partly settled not read, and fetch and the search and list pages answer settled: null`,
            remedy: [missing.length ? ledgerRemedy(MARK_READ_FILE.slice(0, 3), APPLY_MARK_READ) : "", closed.length ? GRANT_MARK_READ : ""].filter(Boolean).join(" ") }
        : null;
      // SMD-2011 PR 2a: 183's window read stands, and thought_validity is a body from before it (149, 154 or 165
      // applied by hand over 183): the validity tool carries no window, where the pages label one.
      const window = vl.has_windows && !vl.has_window
        ? { what: `thought_validity is from before ${WINDOW_READS_FILE.slice(0, 3)} (an earlier file applied by hand over it): the validity tool answers with no valid window, where the search and list pages and fetch carry one`,
            remedy: ledgerRemedy(WINDOW_READS_FILE.slice(0, 3), APPLY_149_WINDOW) }
        : null;
      // Review pass 1: the body that carries the window stands, and the pages' read of it (ob1_windows_of) is missing or
      // closed to the server's role: the validity tool answers whole (it writes the rule out), and every search, list
      // and fetch result carries `window: null`, which the server logs once.
      const pages = vl.has_window && (!vl.has_windows || vl.windows_closed)
        ? !vl.has_windows
          ? { what: `${WINDOW_READS_FILE.slice(0, 3)}'s ob1_windows_of(uuid[]) is missing: every search, list and fetch result carries window: null, where the validity tool carries the window`,
              remedy: ledgerRemedy(WINDOW_READS_FILE.slice(0, 3), APPLY_149_WINDOW) }
          : { what: "ob1_windows_of(uuid[]) is closed to the server's role: every search, list and fetch result carries window: null, where the validity tool carries the window",
              remedy: GRANT_MARK_READ }
        : null;
      // Review pass 2: the ledger records the window reads' file and neither its function nor thought_validity's window
      // stands (both taken back by hand): the pages carry window: null and the validity tool none, which no row above
      // says, since each reads one piece against the other.
      const gone = ledger.has(WINDOW_READS_FILE.slice(0, 3)) && !vl.has_windows && !vl.has_window
        ? { what: `the ledger records ${WINDOW_READS_FILE.slice(0, 3)}, and neither its ob1_windows_of(uuid[]) nor thought_validity's window stands: every search, list and fetch result carries window: null, and the validity tool carries none`,
            remedy: ledgerRemedy(WINDOW_READS_FILE.slice(0, 3), APPLY_149_WINDOW) }
        : null;
      const said = [tables, mark, window, pages, gone].filter((x) => x !== null);
      if (said.length) add("validity", "warn", `${tables ? "" : "thought_validity present, but "}${said.map((x) => x.what).join("; and ")}`, said.map((x) => x.remedy).join(" "));
      else add("validity", "ok", "thought_validity present; the server's role reads every table it reads");
    }
  }

  /**
   * Migrations 153 and 155's subject-key repository (SMD-3887 PR 3b-1): whether the server's role reads the
   * operator's setting, which the subject writer reads for a bare pr: or version: key and the thread read for a
   * bare key, and what stands. Before 153 a skip. Failures: the table missing where the ledger records 153, its
   * reader missing beside it, and 155's link rule missing where the ledger records 155; the table or the link
   * rule missing where the role cannot read the ledger, a warning instead (review passes 1 and 2). Warnings: the
   * role unable to read the setting, the setting's read failing, a stored value the refusal names, and a
   * repository set without 155 (a key its GitHub link names would be scoped to the setting's repository).
   */
  {
    const APPLY_153 = "Apply db/migrations/153_subject_repo_scope.sql, then 155_subject_key_links.sql.";
    const APPLY_155 = "Apply db/migrations/155_subject_key_links.sql.";
    const sRows = await sql.unsafe(`
            SELECT to_regclass('public.subject_repo_settings') IS NOT NULL AS has_t,
                   to_regprocedure('public.subject_repo_setting()') IS NOT NULL AS has_fn,
                   to_regprocedure('public.ob1_subject_linked_key(text, text)') IS NOT NULL AS has_links,
                   -- CASE, not OR: the text form raises for a table not there.
                   CASE WHEN to_regclass('public.subject_repo_settings') IS NULL THEN false ELSE has_table_privilege('public.subject_repo_settings', 'SELECT') END AS can_read`)
      .then((r) => r as { has_t: boolean; has_fn: boolean; has_links: boolean; can_read: boolean }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const sr = Array.isArray(sRows) ? sRows[0] : null;
    const setting = sr?.has_t && sr.has_fn && sr.can_read
      ? await sql.unsafe(`SELECT subject_repo_setting() AS s`).then((r) => (r as { s: { repo?: string | null; refused?: string | null } }[])[0]?.s ?? null, (e: unknown) => (e instanceof Error ? e : new Error(String(e))))
      : null;
    if (!sr) {
      add("subject repository", "warn", `could not verify: ${(sRows as Error).message}`, "The check reads subject_repo_settings and its functions in public; the message says why it failed.");
    } else if (!sr.has_t && ledger.has("153")) {
      add("subject repository", "fail", "migration 153's subject_repo_settings missing though the ledger records 153; every subject write faults",
          ledgerRemedy("153", APPLY_153));
    } else if (!sr.has_t && ledgerPresent && !ledgerRead) {
      // Missing, and this role cannot read whether the ledger records 153: a warning, the remedy naming both (review pass 2).
      add("subject repository", "warn", `subject_repo_settings missing, and ${whyUnread}, so whether migration 153 is recorded is unknown; if it is, every subject write faults`,
          ledgerRemedy("153", APPLY_153));
    } else if (!sr.has_t) {
      add("subject repository", "skip", "not checked — subject_repo_settings does not exist (migration 153 not applied); pr: and version: keys stay unscoped");
    } else if (!sr.has_fn) {
      // The table without its reader (a partial re-apply): brain_info's row reads unread, a bare key's thread read unscoped (review passes 1, 6).
      add("subject repository", "fail", "migration 153's subject_repo_setting() missing beside its table: brain_info's row reads unread, and a thread read by a bare pr: or version: key reads it as written, saying so (scopeUnread)",
          ledgerRemedy("153", APPLY_153));
    } else if (!sr.has_links && ledger.has("155")) {
      // Recorded and not there: 155's setter and writer call it, so they fault whether or not a repository is set (review pass 1).
      add("subject repository", "fail", "migration 155's ob1_subject_linked_key(text, text) missing though the ledger records 155; set_subject_repo, and every write of a bare pr: key once a repository is set, fault",
          ledgerRemedy("155", APPLY_155));
    } else if (!sr.has_links && ledgerPresent && !ledgerRead) {
      // Missing, and this role cannot read whether the ledger records 155 (review pass 2).
      add("subject repository", "warn", `ob1_subject_linked_key(text, text) missing, and ${whyUnread}, so whether migration 155 is recorded is unknown; if it is, set_subject_repo faults`,
          ledgerRemedy("155", APPLY_155));
    } else if (!sr.can_read) {
      add("subject repository", "warn", "the server's role cannot SELECT subject_repo_settings: a subject write of a bare pr: or version: key faults, and a thread read by one reads it unscoped",
          "Grant the capture group (SMD-3887): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture (db/README.md, Grants for a capturing role).");
    } else if (setting instanceof Error) {
      add("subject repository", "warn", `could not read the setting: ${setting.message}`, "The check calls subject_repo_setting(); the message says why it failed.");
    } else if (typeof setting?.refused === "string") {
      add("subject repository", "warn", `the stored repository ${JSON.stringify(String(setting.repo ?? "")).slice(0, 120)} is refused (${setting.refused.slice(0, 200)}): no bare pr: or version: key can be written, and a thread read by one reads it as written, saying so (scopeUnread)`,
          // The operation refuses on a brain without 155 (review pass 1 of 3b-2): 155 first there.
          sr.has_links ? "An operator key sets it again, or clears it, through set_subject_repo."
            : ledgerRemedy("155", "Apply db/migrations/155_subject_key_links.sql; then an operator key sets the repository again, or clears it, through set_subject_repo (it refuses before 155).",
                "Then an operator key sets the repository again, or clears it, through set_subject_repo (it refuses before 155)."));
    } else if (typeof setting?.repo === "string" && !sr.has_links) {
      add("subject repository", "warn", `${setting.repo} is set but migration 155 is not applied: a key its GitHub link names for another repository is scoped to ${setting.repo}`,
          ledgerRemedy("155", APPLY_155));
    } else {
      add("subject repository", "ok", typeof setting?.repo === "string"
        ? `${setting.repo}: a bare pr: or version: key is scoped to it, and a pr: key whose GitHub link names another repository to that one`
        : "none set: pr: and version: keys stay unscoped; the server's role reads the setting");
    }
  }

  /**
   * Migration 162's statement of a thought's mentions (SMD-3339 PR 2): record_thought_mentions under 162's
   * signature, which the record_thought_mentions operation calls, and what only this row can say of the grants
   * it runs with. It is SECURITY INVOKER: the server's role writes the entity graph as the extraction group does
   * (its three tables from ROLE_GRANTS; without them every call faults, review pass 2), and reads
   * priority_assertions to spare an entity an open priority statement rests on when a call prunes it (141's rule;
   * without it the entity is deleted and the statement left open, review pass 4). The capture path's grants it
   * also writes with (the thoughts row lock, thought_audit, derivations) are the write privileges row's.
   * The withdrawal's re-queue moves a claim only while entity_extraction_key is set, and then 016's trigger
   * already makes the claims' grants the capture path's (the write privileges row again). This row checks the
   * one trap left: with the claims' UPDATE and ob1_config's SELECT held, 162's guard runs the re-queue, and
   * without SELECT on the claim columns its WHERE reads, every withdrawal faults, whatever the key (SMD-5196;
   * read per column, as Postgres checks it, review pass 4). Before 162 a skip; the function missing where the
   * ledger records 162, a failure, and where the role cannot read the ledger, a warning.
   */
  {
    const GRAPH = new Set(["ob1_entities", "thought_entities", "ob1_entity_edges"]);
    const GRAPH_GRANTS = ROLE_GRANTS.extraction.flatMap((g) => (g.table && GRAPH.has(g.table) ? g.privileges.map((p) => [g.table as string, p] as const) : []));
    // CASE, not OR, as the items row's: the text form raises for a table not there.
    const held = (t: string, p: string, absent: "true" | "false") => `CASE WHEN to_regclass('public.${t}') IS NULL THEN ${absent} ELSE has_table_privilege('public.${t}', '${p}') END`;
    const mRows = await sql.unsafe(`
            SELECT to_regprocedure('public.record_thought_mentions(uuid, text, jsonb, jsonb)') IS NOT NULL AS has_fn,
                   ARRAY(SELECT g.t || ' ' || g.p FROM (VALUES ${GRAPH_GRANTS.map(([t, p]) => `('${t}', '${p}')`).join(", ")}) g(t, p)
                          WHERE CASE WHEN to_regclass('public.' || g.t) IS NULL THEN true ELSE NOT has_table_privilege('public.' || g.t, g.p) END) AS ungranted,
                   ${held("priority_assertions", "SELECT", "true")} AS reads_priority,
                   ${held("thought_work_claims", "UPDATE", "false")} AND ${held("ob1_config", "SELECT", "false")} AS requeue_runs,
                   CASE WHEN to_regclass('public.thought_work_claims') IS NULL THEN true
                        ELSE has_column_privilege('public.thought_work_claims', 'thought_id', 'SELECT') AND has_column_privilege('public.thought_work_claims', 'status', 'SELECT')
                             AND has_column_privilege('public.thought_work_claims', 'work_type', 'SELECT') END AS reads_claims`)
      .then((r) => r as { has_fn: boolean; ungranted: string[]; reads_priority: boolean; requeue_runs: boolean; reads_claims: boolean }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
    const tm = Array.isArray(mRows) ? mRows[0] : null;
    const APPLY_162 = "Apply db/migrations/162_thought_mentions.sql.";
    const EXTRACTION_FIX = "Grant the extraction group (SMD-3339): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups extraction (db/README.md, Grants for a capturing role).";
    if (!tm) {
      add("thought mentions", "warn", `could not verify: ${(mRows as Error).message}`, "The check reads record_thought_mentions and the grants it runs with in public; the message says why it failed.");
    } else if (!tm.has_fn && ledger.has("162")) {
      add("thought mentions", "fail", "migration 162's record_thought_mentions(uuid, text, jsonb, jsonb) missing though the ledger records 162; record_thought_mentions faults on every call",
          ledgerRemedy("162", APPLY_162));
    } else if (!tm.has_fn && ledgerPresent && !ledgerRead) {
      add("thought mentions", "warn", `record_thought_mentions(uuid, text, jsonb, jsonb) missing, and ${whyUnread}, so whether migration 162 is recorded is unknown; record_thought_mentions faults until it is there`,
          ledgerRemedy("162", APPLY_162));
    } else if (!tm.has_fn) {
      add("thought mentions", "skip", "not checked — record_thought_mentions does not exist (migration 162 not applied); the operation faults until it is");
    } else if (tm.ungranted.length) {
      add("thought mentions", "warn", `the server's role holds no ${tm.ungranted.join(", ")}: record_thought_mentions fails on every call naming the table`, EXTRACTION_FIX);
    } else if (tm.requeue_runs && !tm.reads_claims) {
      add("thought mentions", "warn", "the server's role holds UPDATE on thought_work_claims and SELECT on ob1_config but no SELECT on the claim columns a re-queue reads: 162's guard runs the re-queue, whose WHERE raises, so every call that withdraws a mention faults naming thought_work_claims (SMD-5196)",
          "Grant SELECT on thought_work_claims beside its UPDATE: GRANT SELECT ON thought_work_claims TO <role>; (SMD-5196 is to make 162's guard ask for it).");
    } else if (!tm.reads_priority) {
      add("thought mentions", "warn", "the server's role cannot SELECT priority_assertions: a call that prunes an entity deletes one an open priority statement rests on, the statement left open on its id (141 spares such an entity only where it can read them)", EXTRACTION_FIX);
    } else {
      add("thought mentions", "ok", "record_thought_mentions present; the server's role writes the entity graph and reads the priority statements a prune spares (the capture path's grants are the write privileges row's)");
    }
  }
}
