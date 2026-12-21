#!/usr/bin/env bun
/**
 * preflight.ts — fail a bad deployment before it serves traffic.
 *
 * Without this the REST core starts happily when misconfigured: it listens,
 * every liveness probe reports green, including the container healthcheck,
 * because the HTTP layer genuinely is fine, and the first real operation fails
 * ("Error: OB1_STORE is unset, which selects the SQL store, and DATABASE_URL is
 * not set. …") — the data layer is built lazily on first use.
 *
 * The settings it reads are environment values someone wrote (in the compose
 * stack the env file: the database password, from which compose builds
 * DATABASE_URL, the access keys, the model provider's endpoint and key; in a
 * pipeline or a checkout, whatever exports them), so any of them can be wrong,
 * and the failure is silent until a user tries to capture a thought.
 *
 * Run it as a deploy gate, an init container, or a readiness probe:
 *
 *   bun preflight.ts             # config + connectivity + schema
 *   bun preflight.ts --deep      # also calls the embedding and chat providers (costs a token per model),
 *                                # each call a span and a point where a collector is named (SMD-1849)
 *   bun preflight.ts --json      # machine-readable, for a pipeline step
 *
 * Exit codes: 0 all good, 1 something is wrong, 2 could not run the checks.
 */

import { createStore, databaseUrl, DEFAULT_STORE, maskUrl, missingDatabaseUrl, POSTGREST_RETIRED, storeKind, type StoreEnv } from "./store.ts";
import { parseKeyRecords } from "./auth.ts";
import { DEFAULT_MAX_TOKENS } from "./chunk.ts";
import { isRedirect, resolveEmbedConfig, resolveProviderEndpoints, shownBase, shownLocation, stringOr, type ProviderEndpoint } from "./embed.ts";
import { EGRESS_UNITS, KEYED_UNITS, hostOf, localKnob, type EgressTerm, type EgressUnit } from "./egress.ts";
import { statusType, withProviderSpan } from "./spans.ts";
import { modelCall } from "./model-call.ts";
import { jevDecide, jevInfo, resolveDecideTier, resolveJevConfig, type JevConfig } from "./jev.ts";
import { STALE_WHY } from "./consolidate.ts";
import { consolidatePassKey, decideKeyModels, pairHoldsPartSql, PARTS_STORE_SQL, partsClaimsFor, partsStanding, type PartsStanding, type PartsStoreRow } from "./consolidate-decide.ts";
import { ago, budgetWords, deniedObject, heartbeatState, heldWords, holdWords, ledgerStatus, PRIORITY_GRANT_FIX, priorityFindingsRow, limitByWords, pad3, readDatabaseFacts, freshBeat, reembedKeyModel, reembedKeyUnfit, reembedRunner, retagKeyUnfit, RESTART_OVERDUE_S, secondsSince, settledPartsCheck, shellWord, SLEEP_STALLED_JOIN, handFollowersOf, sleepBeatOf, switchNow, TASK_OK, taskStates, threadsRow, type ReembedBackoff, type ReembedDown, type ReembedThoughtWait, type SleepHold, type WorkerHeartbeat } from "./brain-info.ts";
import { pathFix, quoteIdent, searchPathSchemas } from "./search-path.ts";
import { LATEST_MIGRATION } from "./version.ts";
import { drainBoundFrom } from "./shutdown.ts";
import { mendIntervalFrom } from "./core/mend.ts";
import { inContainer, isLoopback, PROVIDER_PROBE_TIMEOUT_MS, reprobeIntervalFrom, startsDegraded, type ProbeKind } from "./provider-health.ts";
import { configuredIn, edgeSettings, originProblem } from "./oauth-edge.ts";
import { enabledHooks, hookSecrets, loadPlugins, pluginNames, pluginProblem } from "./core/plugins.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pluginForeignOwned, pluginIdents, pluginLoginUrl, SHARED_PLUGIN_LOGIN } from "../db/config.mjs";
import { migrationSha } from "../db/version.mjs";
import { MIGRATION_EXIT, ROLE_GRANTS, restartCommand, startRefusalRemedy, tierProblem, trimmedEnv } from "../db/config.mjs"; // static: `env` below is built before the dynamic import of config.mjs further down resolves
import { parseReembedKey, parseRetagKey, reembedKey, retagHoldWays, retagKey } from "../db/pass-keys.mjs"; // static: the re-embed and re-tag keys are read by several rows
import type { PassCounts } from "../db/pass-keys.mjs";
import { relayKeyProblem, slotsSettingFrom } from "./slots.ts";
import { sqlState } from "./sqlstate.ts";

type Status = "ok" | "fail" | "warn" | "skip";
type Check = { name: string; status: Status; detail: string; fix?: string };

const args = process.argv.slice(2);
const deep = args.includes("--deep");
/** The service --deep's spans and points are sent as (OTEL_SERVICE_NAME, set, names it instead), and how long their send is waited for. */
const PREFLIGHT_SERVICE = "open-brain-preflight";
const PREFLIGHT_FLUSH_MS = 5_000;
const asJson = args.includes("--json");

const results: Check[] = [];
const add = (name: string, status: Status, detail: string, fix?: string) =>
  results.push({ name, status, detail, fix });

/** A plugin's migrations directory, in the image's plugins/ as in a checkout (SMD-2310). */
const pluginMigrationsDir = (name: string) => join(import.meta.dir, "..", "plugins", name, "migrations");
/** A plugin's migration files, in order; none for a plugin with no tables. */
const pluginMigrationFiles = (name: string): string[] => {
  const dir = pluginMigrationsDir(name);
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sql")).sort() : [];
};

/**
 * What an enabled plugin's tables lack (SMD-2310), one phrase each: its role,
 * its schema, its login role and that login's right to SET ROLE to the role
 * (SMD-2756), a migration file plugin_migrations does not record, or one
 * recorded at another sha; and the one shared login a brain migrated before
 * SMD-2756 holds, while it still holds a plugin's role. A plugin with no
 * migrations has no tables to lack. The files are the image's plugins/, as
 * the migrator reads them.
 */
async function pluginTableProblems(sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>, names: string[], url: string, password: string | undefined): Promise<string[]> {
  const problems: string[] = [];
  if (!names.some((n) => pluginMigrationFiles(n).length > 0)) return problems;
  // The shared login (SMD-2756): from it, SQL that undid one plugin's role
  // could SET ROLE to any other's. The migrator retires it.
  const [shared] = (await sql`
    SELECT string_agg(DISTINCT r.rolname, ', ' ORDER BY r.rolname) AS held
      FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
     WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = ${SHARED_PLUGIN_LOGIN}) AND starts_with(r.rolname, 'ob1_plugin_')`) as { held: string | null }[];
  if (shared?.held) problems.push(`the shared login role ${SHARED_PLUGIN_LOGIN} still holds ${shared.held}: SQL that undid one plugin's role there could reach every plugin's tables — a plain migrator run retires it`);
  if (!password) problems.push("OB1_PLUGIN_DB_PASSWORD is not set: the server cannot log in as a plugin's login role");
  const [{ ledger }] = (await sql`SELECT to_regclass('public.plugin_migrations') IS NOT NULL AS ledger`) as { ledger: boolean }[];
  const recorded = new Map<string, string>(
    ledger ? ((await sql`SELECT plugin, name, sha256 FROM public.plugin_migrations`) as { plugin: string; name: string; sha256: string }[]).map((r) => [`${r.plugin}/${r.name}`, r.sha256]) : []
  );
  for (const name of names) {
    const dir = pluginMigrationsDir(name);
    const files = pluginMigrationFiles(name);
    if (files.length === 0) continue;
    const { schema, role, login } = pluginIdents(name);
    const [r] = (await sql`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${role}) AS role_present,
             EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${schema}) AS schema_present,
             (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = ${schema}) AS schema_owner`) as { role_present: boolean; schema_present: boolean; schema_owner: string | null }[];
    if (!r.role_present) { problems.push(`${name}: no role ${role}`); continue; }
    if (!r.schema_present) { problems.push(`${name}: no schema ${schema}`); continue; }
    // The plugin's own login (PR 3 review pass 1, SMD-2756): there, able to
    // log in with the password derived from the secret this server holds, no
    // superuser, NOINHERIT, and holding SET on its own plugin's role and
    // nothing else — SQL that undoes the plugin's role lands on it, so its
    // privileges are the boundary's: neither the core's relations nor another
    // plugin's. SET ROLE needs the SET option from PG 16, which MEMBER does
    // not read: a `GRANT … WITH SET FALSE` is membership a SET ROLE refuses
    // (review pass 1).
    const [l] = (await sql`
      SELECT r.rolcanlogin AS can_login, r.rolsuper AS superuser, r.rolinherit AS inherit,
             CASE WHEN current_setting('server_version_num')::int >= 160000 THEN pg_has_role(${login}, ${role}, 'SET')
                  ELSE pg_has_role(${login}, ${role}, 'MEMBER') END AS can_set,
             (SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ' ORDER BY n.nspname, c.relname)
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE (n.nspname = 'public' OR (starts_with(n.nspname, 'plugin_') AND n.nspname <> ${schema})) AND c.relkind IN ('r', 'p', 'v', 'm')
                 AND (has_table_privilege(${login}, c.oid, 'SELECT') OR has_table_privilege(${login}, c.oid, 'INSERT')
                   OR has_table_privilege(${login}, c.oid, 'UPDATE') OR has_table_privilege(${login}, c.oid, 'DELETE')
                   OR has_table_privilege(${login}, c.oid, 'TRUNCATE'))) AS reaches
        FROM pg_roles r WHERE r.rolname = ${login}`) as { can_login: boolean; superuser: boolean; inherit: boolean; can_set: boolean; reaches: string | null }[];
    if (!l) problems.push(`${name}: no role ${login}: the migrator makes it, its password derived from OB1_PLUGIN_DB_PASSWORD, when a run names the plugin`);
    else {
      if (!l.can_login) problems.push(`${name}: ${login} cannot log in`);
      if (l.superuser) problems.push(`${name}: ${login} is a superuser: the plugin's SQL that undoes its role would hold the database (ALTER ROLE ${login} NOSUPERUSER)`);
      if (l.inherit) problems.push(`${name}: ${login} inherits its roles' rights (ALTER ROLE ${login} NOINHERIT)`);
      if (!l.can_set) problems.push(`${name}: ${login} cannot SET ROLE ${role} (the migrator grants it; GRANT ${role} TO ${login}, WITH SET TRUE, INHERIT FALSE on PG 16 and later)`);
      // Any membership but its own plugin's role: another plugin's, which SQL
      // that undoes the role could SET ROLE to (SMD-2756), or any other, or
      // one whose rights it inherits by the grant's own option (PG 16);
      // has_table_privilege alone cannot see the first (PR 3 review pass 2).
      const [mem] = (await sql`
        SELECT string_agg(r.rolname, ', ' ORDER BY r.rolname) FILTER (WHERE r.rolname <> ${role}) AS other,
               string_agg(r.rolname, ', ' ORDER BY r.rolname) FILTER (WHERE (to_jsonb(m) ->> 'inherit_option')::boolean) AS inherited
          FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
         WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = ${login})`) as { other: string | null; inherited: string | null }[];
      if (mem?.other) problems.push(`${name}: ${login} is a member of ${mem.other}: the plugin's SQL that undoes its role could SET ROLE there (REVOKE … FROM ${login})`);
      if (mem?.inherited) problems.push(`${name}: ${login} inherits ${mem.inherited} by the grant's own INHERIT option (GRANT … TO ${login} WITH INHERIT FALSE)`);
      // pg_stat_statements' views reach it through PUBLIC, which a restore without privileges gives them back to; migrate.ts takes them back on its next plain run, as their owner (SMD-1849 PR 3b review pass 2: the REVOKE named here changed nothing).
      if (l.reaches) problems.push(`${name}: ${login} holds privileges on relations not its plugin's (${l.reaches}): the plugin's SQL that undoes its role would reach them (REVOKE ALL ON … FROM ${login}, or FROM PUBLIC where the grant is PUBLIC's${/\bpg_stat_statements(_info)?\b/.test(l.reaches) ? "; for pg_stat_statements' views, run a plain migrate.ts as their owner or a superuser, which takes them back from PUBLIC" : ""})`);
      if (password) {
        const { SQL } = await import("bun");
        // A URL with no host cannot carry the login role: failed, as the
        // plugin's first transaction would be, not a warning (final review).
        let loginUrl: string | null = null;
        try {
          loginUrl = pluginLoginUrl(url, name, password);
        } catch (e) {
          problems.push(`${name}: ${(e as Error).message}`);
        }
        if (loginUrl) {
          const probe = new SQL({ url: loginUrl, max: 1 });
          try {
            const [{ who }] = (await probe`SELECT session_user AS who`) as { who: string }[];
            if (who !== login) problems.push(`${name}: the plugin's connection logs in as ${who}, not ${login}: the database URL names no host for the user to replace`);
          } catch (e) {
            problems.push(`${name}: the server cannot log in as ${login} with the password derived from OB1_PLUGIN_DB_PASSWORD (${(e as Error).message}); the role keeps the password it was made with`);
          } finally {
            await probe.close().catch(() => {});
          }
        }
      }
    }
    // Owned by another role — a brain restored without the plugin's role, say
    // — the plugin's role reaches none of it, and every ctx.db call is
    // refused. What the migrator hands back, read by its own query
    // (db/config.mjs's pluginForeignOwned).
    const foreign = await pluginForeignOwned(sql, schema, role);
    if (r.schema_owner !== role || foreign.length > 0)
      problems.push(`${name}: not owned by ${role}: ${[...(r.schema_owner !== role ? [`schema ${schema} (${r.schema_owner})`] : []), ...foreign.map((f) => `${f.ident} (${f.owner})`)].join(", ")} — a migrator run that names the plugin hands them back`);
    const pending = files.filter((f) => !recorded.has(`${name}/${f}`));
    const drifted = files.filter((f) => recorded.has(`${name}/${f}`) && recorded.get(`${name}/${f}`) !== migrationSha(readFileSync(join(dir, f), "utf8")));
    if (pending.length) problems.push(`${name}: ${pending.length} migration(s) not applied (${pending.join(", ")})`);
    if (drifted.length) problems.push(`${name}: ${drifted.join(", ")} changed after it was applied`);
  }
  return problems;
}

// Trimmed once, as root.ts's initEnv trims the server's — the gate judges the
// values the server will read (SMD-1843).
const env = trimmedEnv(process.env as Record<string, string | undefined>);
const store = storeKind(env);
// Defaults come from db/config.mjs, not from copies. These four were hardcoded
// here and went stale the moment the defaults changed, so preflight validated
// openai/text-embedding-3-small @ 1536 while the server ran qwen3-embedding:4b @
// 1024 — a gate checking a configuration that was never going to run. It was
// invisible in the container only because compose sets every one of these
// explicitly.
const {
  DEFAULT_EMBEDDING_MODEL: DEF_EMB,
  DEFAULT_EMBEDDING_DIM: DEF_DIM,
  isLocalHostname,
  LOCAL_PROVIDER_SERVICES,
  PUBLIC_THOUGHTS_EXISTS,
} = await import("../db/config.mjs");
// From db/plan-config.mjs (SMD-4745): the migrator's re-run, as the remedies
// print it, and 039's remedies, plan039's steps and the walk index row's.
const { REAPPLY_COMMAND, plan039, walkRemedy } = await import("../db/plan-config.mjs");

// The embedding model read as embed.ts's resolveEmbedConfig reads it, trimmed
// the same way, so the gate judges the value the server will use.
const embModel = stringOr(env.OB1_EMBEDDING_MODEL, DEF_EMB);
const embDim = env.OB1_EMBEDDING_DIM ? Number(env.OB1_EMBEDDING_DIM) : DEF_DIM;
/** Why this configuration forms no re-embed key the heartbeat rows carry — its width or its model name — or null: the sleep scheduler and a hand follower run none under it (SMD-3486). */
const embUnfit = reembedKeyUnfit(embModel, embDim);
/**
 * The two chat models by embed.ts's rule, the one the extractor and the judge
 * run by: the judge's is OB1_JUDGE_MODEL, else the metadata model (SMD-1901).
 * Resolved here rather than copied, so the row, the pass remedy and the --deep
 * probe cannot name a model the worker would not use.
 */
const resolvedEmbed = resolveEmbedConfig(env);
const { metadataModel: metaModel, judgeModel, egress } = resolvedEmbed;
/** This tree's tag prompt version: the re-tag key's, with the metadata model (SMD-2298). */
const { METADATA_PROMPT_VERSION: retagVersion } = await import("./metadata.ts");
/**
 * Whether the sleep scheduler, started under this configuration, runs re-tag (SMD-2298 PR 4b-4): OB1_SLEEP_RETAG on or
 * unset — the coordinator hands it as --retag, `off` the maintainer's opt-out — and a metadata model's name forming a
 * key its row carries (retagKeyUnfit); either keeps re-tag out of it, a follower by hand then re-tag's runner, not
 * refused. A word neither on nor off sleep.ts refuses (2), running no pass, which the sleep row warns of (review pass 2).
 * Read raw, not trimmed as `env` is: the coordinator hands it to sleep.ts as it is (review pass 3: " off" read as the
 * opt-out here, and sleep.ts refused it).
 */
const retagWord = process.env.OB1_SLEEP_RETAG;
const retagOffHere = retagWord !== undefined && retagWord !== "" && retagWord !== "on";
const retagUnfitHere = retagKeyUnfit(metaModel, retagVersion);
const retagOnHere = !retagOffHere && retagUnfitHere === null;
/**
 * Whether the scheduler a sleep row is takes re-tag (PR 4b-4): a fresh row's own word, its retagJob, as a running
 * scheduler read its settings at its start; a stopped or stale one's start under this configuration — its row's word
 * outlives it, and under --retag off its old retagJob would have a hand follower stopped that is now re-tag's runner
 * (PR 4b-3 review pass 5). Where it takes re-tag, it refuses beside a re-tag follower by hand.
 */
const sleepTakesRetag = (b: WorkerHeartbeat | undefined): boolean => b !== undefined && (freshBeat(b) ? b.retagJob !== undefined : retagOnHere);
/**
 * The two endpoints, by embed.ts's rule — the one the server dials by — so the
 * rows below print what a capture will do, not a second opinion of it. Until
 * SMD-1902 there was one base and one key, resolved here a second time.
 */
const { embeddings: embEndpoint, chat: chatEndpoint } = resolveProviderEndpoints(env);
/** Whether the chat knobs name an endpoint of their own; the report then carries a provider and a credential row for it. */
const chatIsOwn = Boolean(env.OB1_CHAT_BASE_URL || env.OB1_CHAT_API_KEY);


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
 * Whether an endpoint's NAME is local: a loopback or private-network address,
 * the host aliases, the compose service name — Ollama, LM Studio, vLLM on the
 * same host or compose network. The egress row's hint for a local name not
 * declared reads it alone; the credential rule below reads it beside the
 * declaration.
 */
function isLocalEndpoint(url: string): boolean {
  try {
    return isLocalHostname(new URL(url).hostname, [...LOCAL_PROVIDER_SERVICES]); // the compose service name, from the contract
  } catch {
    return false;
  }
}
/**
 * Local for the credential rule, the model provider rows and the probe at
 * start: the name is local (isLocalEndpoint), or the operator declared the
 * endpoint local — its own `local`, as the egress gate reads it (OB1_LLM_LOCAL;
 * OB1_CHAT_LOCAL for a chat endpoint of its own, either knob at a shared base).
 * A union, not a replacement (SMD-2893): an undeclared loopback, host alias or
 * `ollama` reads as before, and a declared endpoint is local under any name — a
 * second Ollama container, a LAN host — so it needs no key and is probed at
 * start, where judging by the name alone failed it "not local" in the same run
 * whose egress row called it declared local. A local endpoint needs no
 * credential; anything else does, and a missing key there is a hard failure.
 */
const localEmbeddings = embEndpoint.local || isLocalEndpoint(embEndpoint.base);
const localChat = chatEndpoint.local || isLocalEndpoint(chatEndpoint.base);
/** Migration 014's exposure and remedy, once for the checks below. */
const EXPOSURE =
  "a filtered match_thoughts call — direct SQL or a community integration's metadata filter; the server's own search_thoughts sends no filter — silently returns fewer rows than match";
const APPLY_014 = "Apply the migrations through db/migrations/014_filtered_match_thoughts.sql.";

// ── The pass rows' leases (SMD-2423) ────────────────────────────────────────
/**
 * A pass's claimed rows by lease (SMD-2423): live, and expired by the rule
 * release_stale_leases and worker_status use (`ttl_expires_at < now()`), so the
 * three cannot disagree on what a stale lease is — and the latest live
 * lease's end, for the running row's words. Both pass rows' queries carry the
 * three columns, written out in each.
 */
type LeaseRow = { live: number; expired: number; live_until: string | null };
type Leases = { live: number; expired: number; liveUntil: string | null };
const NO_LEASES: Leases = { live: 0, expired: 0, liveUntil: null };
function leasesByKey(rows: ({ work_type: string } & LeaseRow)[]): Map<string, Leases> {
  const out = new Map<string, Leases>();
  for (const r of rows) {
    const l = out.get(r.work_type) ?? { ...NO_LEASES };
    l.live += Number(r.live);
    l.expired += Number(r.expired);
    // Only the claimed group carries it: grouped by status, there is one.
    if (r.live_until) l.liveUntil = r.live_until;
    out.set(r.work_type, l);
  }
  return out;
}
/** A pass a worker holds a live lease in: running, not stopped. */
const runningWords = (l: Leases, c: PassCounts) =>
  `a pass under this key is running: ${l.live} in flight${l.liveUntil ? ` (leases live until ${l.liveUntil} UTC)` : ""}, ${c.pending} pending${l.expired ? `, ${l.expired} left by a worker that died, which a pass reclaims` : ""}`;
/** A pass whose only claimed rows' leases expired: its worker died holding them. */
const diedWords = (l: Leases) => `a worker died holding ${l.expired} of the claim(s) in flight, their leases expired`;
const reclaim = (key: string) => `The next pass reclaims the expired claims (a row on its third expiry is marked failed); the release_stale_leases tool (work_type ${key}) returns them now. `;
/**
 * The fresh followers a sleep scheduler refuses beside, ending at its next
 * poll, as sleep.ts's followersOutside reads them: claim followers outside it, and
 * a re-embed follower run by hand beside one whose row carries a re-embed key
 * — or this version kept out of re-embed by its model name, which refuses
 * beside one all the same (SMD-3486); v1.9.0's does not (SMD-3485 review pass 2).
 */
const followersBeside = (beats: readonly WorkerHeartbeat[], scheduler: WorkerHeartbeat): WorkerHeartbeat[] =>
  beats.filter((b) => typeof b.job === "string" && freshBeat(b)
    && (b.worker === "extract" || b.worker === "consolidate" || (b.worker === "reembed" && (scheduler.reembedJob !== undefined || embUnfit === "model"))));
/** What the expired claims wait on beside such followers, and the fix that comes before the reclaim. */
const besideWords = (beside: readonly WorkerHeartbeat[]) => (beside.length ? ", once the follower(s) beside it stop" : "");
const besideFix = (beside: readonly WorkerHeartbeat[]) =>
  beside.length ? `Stop the follower(s) beside it first (${beside.map((b) => b.job ?? b.key).join(", ")}), or the scheduler ends at its next poll.` : "";
/** A fix of several sentences, in order, the empty ones left out: one space between, none at the ends. */
const fixOf = (...parts: string[]) => parts.map((p) => p.trim()).filter((p) => p !== "").join(" ");
/**
 * What mends a follower db/supervise.ts holds (SMD-3214), null for a row it
 * did not end: the cause first — "start it again" is wrong for a pass the
 * coordinator runs again on its own (SMD-3476) — then when it tries again,
 * and the recreate a fix in deploy/.env needs. Long past its try with
 * nothing stamped, the supervisor is taken for gone.
 */
function heldFix(h: WorkerHeartbeat, name: string): string | null {
  const r = h.restart;
  if (!r) return null;
  // A migration seen: run again at once, the new process waiting at its start, unstamped, as
  // long as the migration runs (SMD-3379 PR 1c-1); long past the overdue mark, a supervisor gone.
  if (r.code === MIGRATION_EXIT && r.inS === 0) {
    const recreateIt = restartCommand(h.worker, h.job);
    return `${name} is restarting after a migration: its supervisor ran it again at once, and the new process stamps once its start has read — it waits there while migrate.ts holds ob1:migrate, the database does not answer, or its passes' start checks run${h.ageS >= RESTART_OVERDUE_S ? `. This long, a migrate.ts may hang holding the lock — a second run names its holder — or the coordinator may be gone — ${recreateIt}` : ""}.`;
  }
  const remedy = h.refused ? startRefusalRemedy(h.refused, h.worker) : r.code === 2 ? "a refusal — its log says which" : `it exited ${r.code} — its log says why`;
  const recreate = restartCommand(h.worker, h.job);
  if (r.inS === null) return `${name} is held by its supervisor, never started: ${remedy}. That is deploy/.env's to mend, so recreate it then — ${recreate}.`;
  const left = r.inS - h.ageS;
  if (left > -RESTART_OVERDUE_S) return `${name} is held: ${remedy}. Its supervisor runs it again on its own ${left > 0 ? `in ${ago(left)}` : "now"}, then every 15 min at most while it keeps ending, so a fix outside deploy/.env (a model pulled, the migrations applied) is met at a try; one in deploy/.env needs the coordinator recreated — ${recreate}.`;
  return `${name}'s supervisor was due to run it again ${ago(-left)} ago, and nothing has stamped since: if the coordinator is gone, start it — ${recreate}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${h.key}'.`;
}

/** The sleep scheduler's passes waiting at their start for the provider (SMD-2752), or mid-pass for one that stopped answering (SMD-2905), as its `sleep` and `consolidate pass` rows both say them. */
const providerWaitWords = (passes: readonly string[], midPass = false) => `${passes.map((p) => (p === "reembed" ? "re-embed" : p)).join(" and ")} waiting for the provider ${midPass ? "mid-pass" : `at ${passes.length > 1 ? "their" : "its"} start`}`;
/** Both waits a row can carry, the start's first: what a reader acts on (SMD-2905). */
const allWaitWords = (start: readonly string[] | null, midPass: readonly string[] | null) =>
  [start?.length ? providerWaitWords(start) : null, midPass?.length ? providerWaitWords(midPass, true) : null].filter((w) => w !== null).join(", and ");
/** A working scheduler's passes, running or paused by a live call (SMD-3379 PR 1c), as the rows of the passes it runs say them. */
const asleepWords = (h: Pick<WorkerHeartbeat, "paused">) => (h.paused ? "paused by a live call, its passes going on once the brain is quiet" : "working, its passes running");
/**
 * What the scheduler is doing with one pass, as that pass's row says it:
 * held out (SMD-3379 PR 1c), paused, idle, or working — its passes waiting
 * for the provider at their start running nothing, as the sleep row says
 * (SMD-2752 PR 3), nor those waiting mid-pass for one that stopped
 * answering (SMD-2905) — or running.
 */
const passWords = (sleeping: WorkerHeartbeat, pass: SleepHold["pass"], awake: string, leaveHold = false) => {
  // `leaveHold`: the row says the hold in words of its own (re-embed's set-down or set-aside, review pass 2).
  const hold = leaveHold ? undefined : sleeping.holds?.find((x) => x.pass === pass);
  if (hold) return `held out: ${holdWords(hold, sleeping)}`;
  const waits = sleeping.waiting?.length || sleeping.waitingMidPass?.length ? allWaitWords(sleeping.waiting ?? null, sleeping.waitingMidPass ?? null) : null;
  // Paused, a provider wait goes on beside it (draft 5's §3, review pass 2).
  if (sleeping.paused) return `${asleepWords(sleeping)}${waits ? `, ${waits}` : ""}`;
  if (!sleeping.running) return awake;
  return waits ? `working, ${waits}` : asleepWords(sleeping);
};
/** The rows to check for passes waiting on their provider: re-embed's is the embedding endpoint, the others' chat (SMD-2679 PR 4b). */
const providerRows = (passes: readonly string[]) =>
  [passes.some((p) => p !== "reembed") ? "the model provider rows here (--deep probes chat)" : null, passes.includes("reembed") ? "the embedding provider row here (--deep calls it)" : null].filter((r) => r !== null).join(" and ");
/**
 * What mends the cause that set the sleep scheduler's re-embed down for a
 * period (heartbeat:sleep's `aside`, SMD-2679 PR 4b): a refusal's remedy as a
 * re-embed follower's, and the scheduler's own words for the rest. An
 * outage's names a thought that crashes the provider as a cause of one that
 * comes back every period, and how to find it (SMD-4254): the scheduler waits
 * out an outage that made a thought a suspect up to 2 min a wait and 4 min of
 * isolation a period, the retries between the waits counted (db/sleep.ts's
 * REEMBED_THOUGHT_WAIT_MS and REEMBED_THOUGHT_PERIOD_MS), and a crashing
 * thought costs four waits, so one that keeps the provider down about 80 s or
 * more a crash is set down at the cap, retried at a later period, and the
 * scheduler backs off between such tries (ThoughtWaitBackoff).
 */
const reembedDownRemedy = (kind: ReembedDown, stopped = false, ownTimeout = false): string =>
  kind === "outage" ? "its provider did not answer: check it, and the embedding provider row here (--deep calls it) — or, if it comes back every period, a thought whose embedding crashes the provider for longer than the scheduler waits on such outages (2 min a wait, 4 min of isolation a period, the retries between the waits counted; a crashing thought takes four waits, so one whose crash lasts about 80 s or more is never failed, and the scheduler then sets re-embed down at once at such an outage for 4 min, then 8, 16, … up to an hour between tries, its suspects moved behind the pool so the backlog is re-embedded meanwhile), which its log names at each period's start: the same thought id \"goes back to the pool unrecorded\""
  // Under OB1_SLEEP_STATEMENT_TIMEOUT 0 the role's or the database's own timed it out, as the claim passes' held fix says (review pass 3 of SMD-3379 PR 1c-4b).
  : kind === "statement" ? `a statement passed ${ownTimeout ? "the role's or the database's own statement_timeout" : "its statement_timeout"}, which its log names: ${ownTimeout ? "set OB1_SLEEP_STATEMENT_TIMEOUT above theirs (a startup setting beats it), or raise theirs," : "raise OB1_SLEEP_STATEMENT_TIMEOUT"} in deploy/.env${stopped ? "" : `, then ${restartCommand("sleep", null)}`}`
  : kind === "failed" ? "it ended by itself, and its log gives the reason"
  // A setting the scheduler reads once, at its start (review pass 3: a follower's words alone) — where a
  // setting can be the cause; a stopped scheduler's restart is its own fix (review pass 4: said twice).
  : kind === "provider" || kind === "model" || kind === "egress"
    ? `${startRefusalRemedy(kind, "reembed")} — a setting changed in deploy/.env is read once, so recreate sleep after it (and api, for the embedding's)${stopped ? "" : `: ${restartCommand("sleep", null)}`}`
  : startRefusalRemedy(kind, "reembed");
/**
 * The sleep scheduler's back-off from waiting out outages that made a thought
 * a suspect, in words (heartbeat:sleep's `reembedBackoff`, SMD-4254 review
 * pass 2, db/sleep.ts's ThoughtWaitBackoff): the time left until such an
 * outage is waited out again, said by the row's state (review pass 3) —
 * "this period" only of a live row whose period was set down at once by it,
 * else the next period that meets one; past its end, a try is due; and the
 * back-off a try's limit begins.
 */
const reembedBackoffWords = (h: Pick<WorkerHeartbeat, "at" | "ageS" | "running">, b: ReembedBackoff): string => {
  const left = Math.max(0, Math.ceil(-secondsSince(h, b.until)));
  return left > 0
    ? `backing off: a try's wait on an outage that made a thought a suspect ended at a limit, so ${h.running && b.skipped ? `this period met such an outage and set re-embed down at once, as a period that meets one in the next ${left} s will` : `a period that meets such an outage in the next ${left} s sets re-embed down at once`}, its suspects moved behind the pool; the first one met after that is waited out once more, and if that wait ends at a limit too re-embed backs off ${b.nextS} s`
    : `backing off has run out: the next period that meets an outage that made a thought a suspect waits it out once more, and if that wait ends at a limit too re-embed backs off ${b.nextS} s`;
};
/**
 * What mends the cause that set the sleep scheduler's subject sweep down for a
 * period (heartbeat:sleep's `holds`, SMD-3306 PR 6b-2): its start refusal's
 * remedy — the judge model's and the chat endpoint's in the sweep's own words,
 * not extraction's (review pass 1, walkthrough) — and the scheduler's for an
 * end of its own, whose cause its log names.
 */
const subjectsDownRemedy = (kind: string): string =>
  kind === "failed" ? "it ended by itself — the provider refusing a question, a grant refused, the pool's name blanked, the database lost past its start, its naming or pooling broken off, another judge model's trip, or a throw — and its log gives the reason"
  : kind === "model" ? "the judge model is not served: pull the model its log names, or set OB1_JUDGE_MODEL to one the provider serves"
  : kind === "provider" ? "the provider refused the judge model's one-token call: check the chat endpoint's key and base URL (OB1_CHAT_API_KEY and OB1_CHAT_BASE_URL, else OB1_LLM_API_KEY and OB1_LLM_BASE_URL), and the account's credit where it answered 402"
  : startRefusalRemedy(kind);
/**
 * What mends the cause that set the sleep scheduler's re-tag down for a period (heartbeat:sleep's `holds`, SMD-2298 PR
 * 4b-4): its start refusal's remedy in the metadata model's and the chat endpoint's words, and the scheduler's for an end
 * of its own, whose cause its log names.
 */
const retagDownRemedy = (kind: string): string =>
  kind === "failed" ? "it ended by itself — the provider refusing the request itself (three thoughts refused in a row, its shape check's note refused too), a grant refused, the database lost past its start, or a throw — and its log gives the reason"
  // The model's, the scheduler's: another model names another key, so the recreated scheduler holds re-tag (key) — not
  // a --switch-key under the shell's model, which the follower's remedy names (review pass 2, walkthrough).
  : kind === "model" ? "pull the model its log names (OB1_METADATA_MODEL), or set OB1_METADATA_MODEL to one the provider serves and recreate api and the coordinator (up -d api coordinator) — the model names the re-tag key, so the scheduler then holds re-tag (key) while ob1_config.retag_key records the old one, and the sleep row says the ways out"
  // A re-tag follower's remedy otherwise (review pass 1: a remedy of its own had left the model's key words out).
  : startRefusalRemedy(kind, "retag");
/**
 * A running pass's failed rows: a worker never retries them on its own (a
 * follower's --retry-failed runs once, before it follows), so a running row
 * with failed rows warns, names them, and says how they go back — or a
 * follower would hide them for as long as it ran (review pass 1). The way back
 * is the retry_failed tool for the key: it puts them back to pending and the
 * running worker takes them, any key, no second worker — a CLI --retry-failed
 * was refused under a key naming another model, and runs a pass of its own
 * (review pass 2).
 */
function runningRow(key: string, c: PassCounts, words: string, tail = ""): { status: Status; detail: string; fix?: string } {
  if (c.failed === 0) return { status: "ok", detail: `${words}${tail}` };
  return {
    status: "warn",
    detail: `${words}; ${c.failed} failed row(s) the running pass will not retry${tail}`,
    fix: `Once their cause is fixed, the retry_failed tool (work_type ${key}) puts the failed rows back to pending, and the running worker takes them: no second worker.`,
  };
}

/** The coordinator started again, as restartCommand words a pass's restart (db/config.mjs's coordinatorUp): recreated, with no deps. */
const COORDINATOR_UP = "podman compose -f deploy/compose.yaml up -d --no-deps --force-recreate coordinator, with the -f files and -p the stack was started with (docker compose alike)";
/** The import runner started again: its profile's services, as deploy/README.md starts them (SMD-3476 PR 3b). */
const RUNNER_UP = "podman compose -f deploy/compose.yaml --profile orchestration up -d orchestration-runner, with the -f files and -p the stack was started with (docker compose alike)";

/** How long a pending proposal may wait before the proposals row warns, in days (SMD-2680). */
const PROPOSALS_WARN_DAYS = 7;

/** OB1_PROPOSALS_WARN_DAYS read: whole days, 1 to 3650; the default when unset, and when not that, with the reason. */
function proposalsWarnDays(raw: string | undefined): { days: number; problem?: string } {
  if (raw === undefined || raw === "") return { days: PROPOSALS_WARN_DAYS };
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isInteger(n) && n >= 1 && n <= 3650) return { days: n };
  return { days: PROPOSALS_WARN_DAYS, problem: `OB1_PROPOSALS_WARN_DAYS is ${JSON.stringify(raw.slice(0, 40))}, not whole days from 1 to 3650` };
}

/** How long preflight's `forgotten` row may read the stores (SMD-1723 PR 2): it gates the start. */
const FORGOTTEN_TIMEOUT_MS = 10_000;

// Every check the direct-connection block owns, in the order the SQL path reports them.
// A throw anywhere in that block lands in one catch, and a check that prints
// nothing looks like one that passed — so the catch reports each of these
// that has not reported yet, rather than one name for whatever went wrong.
const DIRECT_CHECKS = [
  "vector extension",
  "atomic capture", "write privileges", "fingerprint backfill", "audit trail", "audit events", "lineage", "agent identity",
  "keyword search", "hybrid search", "stats summary", "provenance", "worker claims", "ticket claims", "claim place", "review list", "priority", "open items", "deliverables", "approvals", "support", "link words", "validity", "subject repository", "thought mentions", "forget definer", "forgotten", "search signatures", "edit signature", "delete signature", "transaction isolation", "filtered search", "vector index memory", "filter bitmap memory",
  "candidate scan", "walk index", "chunk context", "trigram index", "thought indexes", "embedding contract", "vector models",
  "updated_at trigger", "re-embed pass", "consolidate pass", "proposals", "settled parts", "retag pass", "priority findings", "threads", "migration ledger", "plugin tables", "schema version", "query log", "tier", "workers", "sleep", "tasks", "slot relay",
];
/**
 * 020 gave match_thoughts and search_thoughts_hybrid the forms the servers
 * call; 027 last defines search_thoughts_hybrid (the relative floor) and 074
 * match_thoughts (041's body — 039's half-precision walk over 038's gate, run
 * with jit off and its two planner paths pinned — with min_trust beside it,
 * under a seventh argument; SMD-1724). A remedy
 * that applied 020 alone would leave 020's hybrid body over 027's — the
 * stale-body state the ledger then cannot see — and, since 074, 020's
 * 6-argument match_thoughts beside 074's, every 6-argument call ambiguous; so
 * the signature remedies name all three, in order.
 */
const APPLY_020 = "Apply db/migrations/020_match_thoughts_recency.sql, then 027_search_thoughts_relative_floor.sql, 074_min_trust.sql, 075_min_trust_hybrid.sql and 077_references_settled.sql (075 and 074 the last definers of search_thoughts_hybrid and match_thoughts, 077 of search_thoughts_current's 8-argument body, 027's body the hybrid's).";
const APPLY_074 = "Apply db/migrations/074_min_trust.sql.";
/**
 * The indexes on thoughts a read is planned around, by the migration that
 * builds each (SMD-3146): the definition pg_get_indexdef prints after the
 * index's name and table (UNIQUE kept: a unique index refuses writes another
 * takes, and the fingerprint's refuses a second row of one text), the
 * statement's tail that builds it, what reads slower without it, and — for a
 * migration that brings more than the index — the object of its schema the
 * reads are, so a brain whose ledger records the migration over a schema
 * without it is sent to the re-apply, never handed a CREATE that
 * names a column or function that is not there. The HNSW pair has the walk
 * index row and the trigram index its own; ob1_fp_backfill_idx serves only
 * 023's backfill.
 */
const THOUGHT_INDEXES: { name: string; migration: string; body: string; build: string; without: string; unique?: true; needs?: "fingerprint" | "derived_from" | "supersedes" | "ticket_head" | "trust_rank" }[] = [
  { name: "thoughts_created_at_idx", migration: "001", body: "USING btree (created_at DESC)", build: "(created_at DESC)", without: "list_thoughts' newest-first page can read and sort every thought" },
  { name: "thoughts_metadata_idx", migration: "001", body: "USING gin (metadata)", build: "USING gin (metadata)", without: "list_thoughts' filters and match_thoughts' narrow-filter branch (014) can scan every thought" },
  { name: "idx_thoughts_fingerprint", migration: "003", body: "UNIQUE USING btree (content_fingerprint) WHERE (content_fingerprint IS NOT NULL)", build: "(content_fingerprint) WHERE content_fingerprint IS NOT NULL", unique: true, without: "each capture's lookup of its own text scans every thought", needs: "fingerprint" },
  { name: "idx_thoughts_derived_from", migration: "025", body: "USING gin (derived_from)", build: "USING gin (derived_from)", without: "find_derivatives scans every thought", needs: "derived_from" },
  { name: "idx_thoughts_supersedes", migration: "025", body: "USING btree (supersedes) WHERE (supersedes IS NOT NULL)", build: "(supersedes) WHERE supersedes IS NOT NULL", without: "every search's superseded-by label and the node projection's triggers scan every thought", needs: "supersedes" },
  { name: "thoughts_issue_key_idx", migration: "068", body: "USING btree (((md5((metadata ->> 'issue'::text)))::uuid)) WHERE (metadata ? 'issue'::text)", build: "((md5(metadata->>'issue')::uuid)) WHERE metadata ? 'issue'", without: "ticket_status_inputs (each search whose hits name a ticket) and the node projection's triggers (each write of a ticket's row) read every ticket's rows, not the one ticket's", needs: "ticket_head" },
  { name: "thoughts_trust_rank_idx", migration: "074", body: "USING btree (ob1_trust_rank((metadata ->> 'trust'::text)))", build: "(ob1_trust_rank(metadata->>'trust'))", without: "match_thoughts' min_trust can scan every thought for its rank", needs: "trust_rank" },
  { name: "thoughts_vectorless_idx", migration: "100", body: "USING btree (id) WHERE (embedding IS NULL)", build: "(id) WHERE embedding IS NULL", without: "the vector mender's page (every tick, on each server) and brain_info's vectorless count can scan every thought" },
];
/** What each `needs` names, in a remedy. */
const NEEDS_WHAT = { fingerprint: "thoughts.content_fingerprint", derived_from: "thoughts.derived_from", supersedes: "thoughts.supersedes", ticket_head: "ob1_ticket_head", trust_rank: "ob1_trust_rank(text)" } as const;
/** Indexes on thoughts another row judges: the walk index row's two, the trigram index row's one. */
const OTHER_ROWS_INDEXES = ["thoughts_embedding_idx", "thoughts_embedding_halfvec_idx", "idx_thoughts_content_trgm"];
/** An index definition after its name and table — `UNIQUE ` kept in front; schema-qualified names (an off-path public) read as bare. */
const indexBody = (def: string): string => def.replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ /, "$1").replace(/\bpublic\./g, "");
/**
 * The sessions reindexing, altering or dropping each relation in this
 * database: a lock on it only those take (SHARE UPDATE EXCLUSIVE or ACCESS
 * EXCLUSIVE on an index; a reader takes ACCESS SHARE, a writer ROW
 * EXCLUSIVE) — each with the pids it waits on. Read once, joined by oid.
 * `table_runs`: the sessions running an index build or reindex while they
 * hold thoughts (a progress row whose pid holds or awaits SHARE UPDATE
 * EXCLUSIVE — a CONCURRENTLY one's — or SHARE — a plain CREATE INDEX's — on
 * the table; autovacuum's has no such row), which a REINDEX of any index on
 * thoughts would queue behind. A fresh CREATE INDEX CONCURRENTLY locks the
 * table, not its index, and the progress view shows a role without
 * pg_read_all_stats another backend's pid but not its target, so this is how
 * every role sees a build. A VACUUM or ANALYZE has no progress row here: a
 * REINDEX queues behind one unsaid. Catalog lookups by name only: the trigram index row
 * reads this too, and to_regclass('public.…') raises without USAGE on public.
 */
const BUSY_CTE = `WITH here AS (SELECT oid FROM pg_database WHERE datname = current_database()),
  thoughts_rel AS (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'thoughts'),
  running AS (
    SELECT relation AS rel, pid FROM pg_locks WHERE database = (SELECT oid FROM here) AND relation IS NOT NULL
       AND mode IN ('ShareUpdateExclusiveLock', 'AccessExclusiveLock') AND pid <> pg_backend_pid()),
  busy AS (SELECT rel, json_agg(json_build_object('pid', pid, 'by', pg_blocking_pids(pid)) ORDER BY pid) AS runs FROM running GROUP BY rel),
  table_runs AS (SELECT json_agg(json_build_object('pid', p.pid, 'by', pg_blocking_pids(p.pid)) ORDER BY p.pid) AS runs
                   FROM pg_stat_progress_create_index p
                  WHERE p.datid = (SELECT oid FROM here)
                    AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = p.pid AND l.relation = (SELECT oid FROM thoughts_rel) AND l.mode IN ('ShareUpdateExclusiveLock', 'ShareLock')))`;
/**
 * An INVALID index on thoughts with no operation of its own is held by
 * table_runs (a REINDEX of it would queue behind them): `runs` takes those,
 * and `on_table` says so — never for a valid index, or one on another table.
 */
const RUNS_COLUMNS = `COALESCE(b.runs, CASE WHEN i.indrelid = (SELECT oid FROM thoughts_rel) AND NOT i.indisvalid THEN (SELECT runs FROM table_runs) END) AS runs,
       b.runs IS NULL AND i.indrelid = (SELECT oid FROM thoughts_rel) AND NOT i.indisvalid AND (SELECT runs FROM table_runs) IS NOT NULL AS on_table`;
/** The duplicate fingerprints' remedy: the tool that lists them, and what to do. */
const RESOLVE_TWICE = "`cd db && bun reembed.ts --url … --status` lists up to ten groups a run, by id; keep one row of each and delete_thought the rest (its text stays in the audit row)";
// 075 also re-creates search_thoughts_current's 8-argument form; 077 last
// defines its body (SMD-2271), so a hand apply of 075 is followed by 077's.
const APPLY_075 = "Apply db/migrations/075_min_trust_hybrid.sql, then 077_references_settled.sql (077 last defines search_thoughts_current's 8-argument body).";
const APPLY_021 = "Apply db/migrations/021_embedding_model_per_row.sql.";
const APPLY_042 = "Apply db/migrations/042_thought_citations.sql.";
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
const APPLY_046 = "Apply db/migrations/046_thought_audit_event_shape.sql.";
const APPLY_055 = "Apply db/migrations/055_capture_event_payload.sql.";
const APPLY_060 = "Apply db/migrations/060_append_then_project.sql.";
const APPLY_061 = "Apply db/migrations/061_derivations.sql.";
const APPLY_063 = "Apply db/migrations/063_rebuild_derived.sql.";
const APPLY_066 = "Apply db/migrations/066_lineage_excludes_candidates.sql.";
const APPLY_067 = "Apply db/migrations/067_pass_settles_stale.sql, then db/migrations/150_rebuild_requeues_tags.sql — 150 last defines rebuild_derived (on 067's body), so 067 alone puts back a body that requeues no stale tags row.";
const APPLY_110 = "Apply db/migrations/110_listing_pages.sql.";
const APPLY_073 = "Apply db/migrations/073_thought_trust_on_the_row.sql.";
const APPLY_079 = "Apply db/migrations/079_linked_tickets_not_paired.sql.";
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
const THEN_173 = " Then apply db/migrations/173_support_records.sql — it last defines thought_facets_validate (on 169's body, so with every facet kind and the parent_of link), which 042, 134 and 169 also hold, so any of them applied alone puts back a validator that refuses every support record a write states, 042's and 134's every parent_of link too, and 042's every link, relation, subject and deliverable facet";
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
/**
 * The part decisions' file (SMD-4446 PR 3b-1) last defines review_settled_part, under one more argument, and drops
 * the six-argument form 151 makes. 151 applied by hand, which the chain asks for, makes that form again beside it,
 * and a call of six arguments or fewer is then refused as not unique (measured: test-schema's section for the file).
 * So where the seven-argument form stands, the chain is followed by that file, which drops the older form. On a
 * brain from before the file nothing is added: the migrator applies it in its turn, and its guard would refuse a
 * hand apply ahead of 166's helpers. The file by the name the tree gives it: test-preflight reads the name from the
 * tree, so a renumber fails its row until this follows.
 */
const PART_DECISIONS_FILE = "171_part_decisions.sql";
const THEN_PART_DECISIONS = ` Then apply db/migrations/${PART_DECISIONS_FILE}: it last defines review_settled_part, under one more argument, and 151 applied by hand makes its six-argument form again beside that one, where a decision called with six arguments or fewer is refused as not unique.`;
/** The settled parts row's remedy where the decision this server calls is missing, or an older form stands beside it (SMD-4446 PR 3b-2): the file makes the one and drops the other. */
const APPLY_PART_DECISIONS = `Apply db/migrations/${PART_DECISIONS_FILE}: it makes the seven-argument review_settled_part and drops the six-argument form (cd db && bun migrate.ts --url <the owner's connection string> --reapply runs every file in order).`;
/** 067's by-hand remedy, by what the schema holds: the parts' table (151), 164's read of the parts standing on a thought, and the part decisions' form of the decision. */
const apply067 = (hasParts: boolean, hasPartsOn: boolean, hasPartDecisions: boolean): string =>
  (!hasParts ? APPLY_067 : `${hasPartsOn ? APPLY_067_MARK : APPLY_067_PARTS}${hasPartDecisions ? THEN_PART_DECISIONS : ""}`);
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
/** 149's by-hand remedy, by what the schema holds: the parts' table (151), and 164's read of the parts standing on a thought. */
const apply149 = (hasParts: boolean, hasPartsOn: boolean): string => (!hasParts ? APPLY_149 : hasPartsOn ? APPLY_149_MARK : APPLY_149_PARTS);
/** The parts' table, where no ledger says whether its file is recorded: the migrator applies it and the files after it that the ledger does not record. */
const APPLY_151 = "Apply db/migrations/151_settled_parts.sql and the migrations after it: cd db && bun migrate.ts --url <the owner's connection string> applies each the ledger does not record.";
/**
 * 046's rule — the kind from the key, never the payload — stands when the audit
 * trigger's body carries its sentinel (046) or calls ob1_append_thought_event
 * and THAT body carries it (055). A trigger that calls the function it is
 * judged by, not the function's mere presence: 025 re-applied by hand beside
 * 055's function reads no key, and the function nobody calls proves nothing.
 */
const keyRuleHolds = (trigSrc: string, appendSrc: string): boolean =>
  /ob1_append_thought_event\(/.test(trigSrc) ? /ob1:audit-event-from-the-key/.test(appendSrc) : /ob1:audit-event-from-the-key/.test(trigSrc);
/** The most capture rows without content the `audit events` census derives one by one; above it the line says "at least" and the pass is the remedy (SMD-2115). */
const PAYLOAD_CENSUS_BOUND = 2000;
/**
 * Where the ledger already records the migration a check finds absent — a
 * body removed or replaced from outside the migrations — "apply it" is a
 * loop: a plain run skips a recorded file. The migrator's re-run is the remedy
 * (SMD-1193); the 014, 019 and 023 remedies read the ledger the same way.
 */
const REAPPLY = `The ledger records that migration but the schema installed is older — a body put there or removed from outside the migrations (an earlier migration re-applied by hand, a vendored schema's CREATE OR REPLACE or DROP; SMD-1250): re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — with the server and every worker stopped; a plain run skips a recorded file.`;

// ── Configuration ────────────────────────────────────────────────────────────

// The SQL store is the only one (change 97 made it the default, SMD-1797;
// SMD-3152 retired the PostgREST store and its Workers target). A PostgREST
// selection is refused by name, as createStore refuses it.
if (store === "postgrest") {
  add("store selection", "fail", "OB1_STORE=postgrest — the PostgREST store, retired", POSTGREST_RETIRED);
} else if (store !== "sql") {
  add("store selection", "fail", `OB1_STORE="${store}" is not a known store`,
      `Unset OB1_STORE: "${DEFAULT_STORE}" is the only store.`);
} else {
  add("store selection", "ok", env.OB1_STORE === undefined ? `OB1_STORE unset — ${DEFAULT_STORE}, the only store` : `OB1_STORE=${store}`);
}

// ── Model provider ──────────────────────────────────────────────────────────

add("model provider", "ok",
    `${shownBase(embEndpoint)} — embeddings${chatIsOwn ? "" : " and chat"}${localEmbeddings ? " (local — no credential needed)" : ""}`);
if (chatIsOwn) {
  // A second endpoint is a second row, so an operator reading the report sees
  // where each of the two calls goes; unsplit, the one row says "and chat".
  add("chat provider", "ok",
      `${shownBase(chatEndpoint)} — chat${env.OB1_CHAT_BASE_URL ? " (OB1_CHAT_BASE_URL)" : ", the embeddings endpoint with its own credential (OB1_CHAT_API_KEY)"}${localChat ? " (local — no credential needed)" : ""}`);
}
{
  const { resolveEmbeddingDimensions } = await import("../db/config.mjs");
  const truncate = resolveEmbeddingDimensions(env.OB1_EMBEDDING_DIMENSIONS, embDim, embModel);
  add("embedding model", "ok",
      `${embModel} @ ${embDim} dimensions${truncate ? " (requesting truncation)" : ""}`);

  // Fatal contradictions (asking to widen, a dim over the HNSW ceiling) and the
  // non-fatal smell of truncating a model not trained for it. Both come from
  // db/config.mjs so the migration runner and the server cannot disagree.
  const { validateEmbeddingConfig, embeddingConfigWarnings } = await import("../db/config.mjs");
  for (const p of validateEmbeddingConfig(embDim, embModel, truncate)) {
    add("embedding config", "fail", p, "Fix OB1_EMBEDDING_DIM / OB1_EMBEDDING_MODEL / OB1_EMBEDDING_DIMENSIONS.");
  }
  for (const w of embeddingConfigWarnings(embDim, embModel, truncate)) {
    add("embedding config", "warn", w, "Benchmark it on your own corpus — see evals/README.md.");
  }
}
{
  // The window a capture is split at, and where the number came from
  // (SMD-1305). The rule is db/config.mjs's — the call embed.ts makes — so this
  // prints what the server will do, not a second opinion of it. An explicit
  // limit over the model's window is the one configuration that defeats the
  // windows: a window that long is cut silently, which is what they exist to
  // prevent.
  const { resolveChunkTokens, MAX_WHOLE_TOKENS, DEFAULT_MODEL_WINDOW } = await import("../db/config.mjs");
  const chunk = resolveChunkTokens(env.OB1_CHUNK_TOKENS, embModel, DEFAULT_MAX_TOKENS);
  const windowText = chunk.window !== undefined
    ? `${embModel}'s ${chunk.window}-token window`
    : `${embModel}'s window, which db/config.mjs's KNOWN_MODEL_WINDOW does not list`;
  const rule = `captures over ${chunk.threshold} tokens are windowed at ${chunk.tokens}`;
  /** The most an explicit limit can be and keep the ratio the default keeps under this window. */
  const headroom = chunk.window !== undefined ? Math.floor((chunk.window * DEFAULT_MAX_TOKENS) / DEFAULT_MODEL_WINDOW) : undefined;
  if (chunk.from === "OB1_CHUNK_TOKENS" && chunk.window !== undefined && chunk.tokens > chunk.window) {
    add("chunk window", "warn",
        `OB1_CHUNK_TOKENS=${chunk.tokens} is over ${windowText} — a window that long is cut at ${chunk.window} tokens silently, which is the failure the windows exist to prevent`,
        `Unset OB1_CHUNK_TOKENS to derive the rule from the window, or set it under ${chunk.window}.`);
  } else if (chunk.from === "OB1_CHUNK_TOKENS" && headroom !== undefined && chunk.tokens > headroom) {
    // Under the window but over the headroom the estimate needs: chunk.ts
    // assembled a 1730-token window against a 1200 target on randomised prose
    // before its post-condition, and the estimate itself is a guess — the
    // ratio the constant fixes is the measured margin (second review pass).
    add("chunk window", "warn",
        `OB1_CHUNK_TOKENS=${chunk.tokens} leaves little headroom under ${windowText} — the token count is an estimate, and a window that overshoots is cut at ${chunk.window} tokens silently`,
        `Set OB1_CHUNK_TOKENS at or under ${headroom}, the ratio the default keeps, or unset it.`);
  } else if (chunk.from === "OB1_CHUNK_TOKENS") {
    add("chunk window", "ok", `${rule}, from OB1_CHUNK_TOKENS (${windowText})`);
  } else if (chunk.from === "window") {
    add("chunk window", "ok",
        `${rule}, derived from ${windowText}${chunk.capped ? ` — the threshold capped at ${MAX_WHOLE_TOKENS}, past which the whole vector alone was measured to lose recall, the window at the shipped size, which larger windows were measured not to beat (evals/README.md, SMD-1305)` : ""}`);
  } else {
    add("chunk window", "ok",
        `${rule}, the default for ${windowText} — set OB1_CHUNK_TOKENS if the provider embeds fewer than ${DEFAULT_MODEL_WINDOW} tokens in one request`);
  }
}
add("metadata model", "ok", metaModel);
{
  // The window db/extract-entities.ts extracts a long thought in, and where
  // the number came from (SMD-1879): entities.ts's one sentence, the worker's
  // banner verbatim. An explicit size whose text and answer would not fit the
  // model's served context beside the rules is the one configuration that
  // defeats the windows — the call is truncated or refused, which is what they
  // exist to prevent — so it warns, naming the most that fits.
  const { extractWindowThatFits, extractContextNeeded, EXTRACT_MIN_WINDOW_TOKENS } = await import("../db/config.mjs");
  const { describeExtractWindow } = await import("./entities.ts");
  // The one resolution of the environment this file makes (second review pass).
  const extractCfg = resolvedEmbed;
  // The resolver's own arithmetic (first review pass): a copy here omitted the
  // answer floor and the part marker, and recommended a value that requested
  // 280 tokens more than the context.
  const fits = extractCfg.extractModelWindow !== undefined ? extractWindowThatFits(extractCfg.extractModelWindow) : undefined;
  // A context that holds no window is a fact about the model whatever the
  // knob says (third review pass: with the knob set, the branch below
  // recommended a negative size). `unfit` is the resolver's answer for the
  // derived path; the same arithmetic decides the explicit one.
  if (fits !== undefined && fits < EXTRACT_MIN_WINDOW_TOKENS) {
    add("extraction window", "warn",
        `${metaModel}'s ${extractCfg.extractModelWindow}-token served context holds under ${EXTRACT_MIN_WINDOW_TOKENS} tokens of thought text beside the rules and an answer — no window fits it; ${extractCfg.extractChunkTokensUnfit ? `the default ${extractCfg.extractChunkTokens} is in force` : `OB1_EXTRACT_CHUNK_TOKENS=${extractCfg.extractChunkTokens} cannot fit either`} and every extraction call will be truncated or refused`,
        `Serve the model with a larger context (a Modelfile's num_ctx, or the provider's setting), or set OB1_METADATA_MODEL to one that has it.`);
  } else if (extractCfg.extractChunkTokensFrom === "OB1_EXTRACT_CHUNK_TOKENS" && extractCfg.extractChunkTokens < EXTRACT_MIN_WINDOW_TOKENS) {
    // The explicit path had no floor (third review pass): a 1-token window is
    // one model call per word.
    add("extraction window", "warn",
        `OB1_EXTRACT_CHUNK_TOKENS=${extractCfg.extractChunkTokens} is under ${EXTRACT_MIN_WINDOW_TOKENS} tokens — a window that small is one model call per few words of every thought`,
        `Set OB1_EXTRACT_CHUNK_TOKENS at or above ${EXTRACT_MIN_WINDOW_TOKENS}, or unset it to derive the window from the model's context.`);
  } else if (extractCfg.extractChunkTokensFrom === "OB1_EXTRACT_CHUNK_TOKENS" && fits !== undefined && extractCfg.extractChunkTokens > fits) {
    add("extraction window", "warn",
        `OB1_EXTRACT_CHUNK_TOKENS=${extractCfg.extractChunkTokens} — a window that long, its answer budget and the rules do not fit ${metaModel}'s ${extractCfg.extractModelWindow}-token served context; the call is truncated or refused`,
        `Unset OB1_EXTRACT_CHUNK_TOKENS to derive the window from the context, or set it at or under ${fits}.`);
  } else if (extractCfg.extractChunkTokensFrom === "default") {
    add("extraction window", "ok",
        `${describeExtractWindow(extractCfg)} — set OB1_EXTRACT_CHUNK_TOKENS if the model serves fewer than ${extractContextNeeded(extractCfg.extractChunkTokens)} tokens`);
  } else {
    add("extraction window", "ok", describeExtractWindow(extractCfg));
  }
}
// The judge's own row, so a report says which model db/consolidate.ts will
// pool under: the pass key carries the name, and a reader of the consolidate
// pass row below can match the two.
add("judge model", "ok", env.OB1_JUDGE_MODEL
    ? `${judgeModel} (OB1_JUDGE_MODEL)${judgeModel === metaModel ? " — the same as the metadata model" : ""}`
    : `${judgeModel} — the metadata model; OB1_JUDGE_MODEL gives the judge its own`);
// Decide mode (SMD-3115): the tier's model gives the pass's verdict and the judge's model only writes proposals.
// What it needs is said here; whether the tier answers, and with which model, is the decide tier row's when decide
// mode has a tier of its own (OB1_CONSOLIDATE_DECIDER_URL, SMD-3326), the jev tier row's when it asks the shared one.
// A warning, not a failure: the server never judges, and a pass's knob must not stop the server starting (the pass
// refuses).
if (resolvedEmbed.decider) {
  const tier = resolveDecideTier(env);
  if (!tier) add("consolidate decide mode", "warn", `OB1_CONSOLIDATE_DECIDER is ${resolvedEmbed.decider} and neither OB1_CONSOLIDATE_DECIDER_URL nor OB1_JEV_BASE_URL is set — db/consolidate.ts refuses to start; capture is unaffected`, `Point OB1_CONSOLIDATE_DECIDER_URL at the typed-decision tier serving ${resolvedEmbed.decider} (jev/h2o/README.md), or unset OB1_CONSOLIDATE_DECIDER for the judge.`);
  else if (!tier.own && tier.cfg.model && tier.cfg.model !== resolvedEmbed.decider) add("consolidate decide mode", "warn", `OB1_JEV_MODEL is ${tier.cfg.model} and OB1_CONSOLIDATE_DECIDER is ${resolvedEmbed.decider} — db/consolidate.ts refuses to start; capture is unaffected`, "Give decide mode a tier of its own (OB1_CONSOLIDATE_DECIDER_URL), or set the two to the same model.");
  else add("consolidate decide mode", "ok", `${resolvedEmbed.decider} gives each verdict through ${tier.own ? "its own tier (OB1_CONSOLIDATE_DECIDER_URL)" : "the shared tier (OB1_JEV_BASE_URL)"}; ${judgeModel} only names the settled parts of the pairs it calls outdates, and a whole-thought proposal where it says a thought falls whole (OB1_CONSOLIDATE_DECIDER, pass key ${consolidatePassKey(resolvedEmbed)})`);
}

/**
 * One credential row per endpoint. A hosted endpoint with no key and no
 * userinfo in its base is a hard failure naming the knob that sets one; a
 * local endpoint needs none, and a key sent to one is worth a warning, which
 * userinfo is not: it was put in that URL for that endpoint (SMD-2885). A key
 * beside userinfo is warned of too, since only the key is sent. `unshared`
 * names a key that IS set for the other endpoint and is not sent to this one
 * — embed.ts's rule that a different endpoint gets only its own credential,
 * said where an operator expecting the inherited key would look for it
 * (SMD-1902). `local` is the union above (localEmbeddings, localChat), and
 * `declareKnob` the knob that declares this endpoint local, named by the row
 * when it did (SMD-2893). The failure's remedy does not offer the declaration:
 * on a hosted base it would pass the row with no key and switch the egress
 * gate off for it; the egress row offers it, beside what it does (review).
 */
function credentialRow(row: string, at: ProviderEndpoint, local: boolean, declareKnob: string, keyKnob: string, baseKnob: string, unshared?: string): void {
  const aside = unshared ? ` — ${unshared} belongs to the other endpoint and is not sent here` : "";
  // Userinfo in the base is a credential too, sent as Basic — unless a key
  // takes the one Authorization header (embed.ts, SMD-2885).
  if (at.userinfo && !at.key) {
    add(row, "ok", `the user and password in ${baseKnob}, sent as Basic${aside}`);
    return;
  }
  if (at.userinfo) {
    const setKnob = keyKnob.split(" or ").find((k) => env[k]) ?? keyKnob;
    add(row, "warn", `${setKnob} and a user and password in ${baseKnob} are both set — the key is sent as Bearer and the user and password are not sent`,
        `Remove the user and password from ${baseKnob}, or unset ${setKnob} to send them as Basic.`);
  }
  if (!at.key) {
    if (at.local) {
      add(row, "ok", `not required for an endpoint declared local (${declareKnob})${aside}`);
    } else if (local) {
      add(row, "ok", `not required for a local endpoint${aside}`);
    } else {
      add(row, "fail", `no ${keyKnob}, and ${shownBase(at)} is not local${aside}`,
          `Set ${keyKnob}, or point ${baseKnob} at a local provider.`);
    }
    return;
  }
  add(row, "ok", `set (${at.key.length} chars)`);
  if (at.local) {
    // A declaration left over from a local setup beside a hosted base and its
    // key is the case worth the words: the gate does not judge what goes there.
    add(row, "warn", `a key is set but the endpoint is declared local (${declareKnob}) — it will be sent anyway, and the egress gate does not judge what goes there`,
        `Unset the key if this endpoint is on this machine or its private network and needs none; if it is not, unset ${declareKnob} so the gate judges it.`);
  } else if (local) {
    add(row, "warn", "a key is set but the endpoint is local — it will be sent anyway",
        "Unset it to keep local traffic credential-free.");
  }
}
/** The knob that declares this endpoint local (egress.ts's localKnob, over this run's two endpoints). */
const knobFor = (which: "embeddings" | "chat") => localKnob({ embeddings: embEndpoint, chat: chatEndpoint }, which);
credentialRow("provider credential", embEndpoint, localEmbeddings, knobFor("embeddings"), "OB1_LLM_API_KEY or OPENROUTER_API_KEY", "OB1_LLM_BASE_URL");
if (chatIsOwn) {
  // The same base spelled twice shares the embeddings key (embed.ts); only a
  // chat endpoint that stands alone — a different base, or its own userinfo
  // (SMD-2885) — leaves OB1_LLM_API_KEY behind, and only then is it named.
  const unshared = embEndpoint.key && !chatEndpoint.key && chatEndpoint !== embEndpoint
    ? (env.OB1_LLM_API_KEY ? "OB1_LLM_API_KEY" : "OPENROUTER_API_KEY")
    : undefined;
  if (chatEndpoint === embEndpoint) {
    // The same base in both knobs and no credential of its own: the embeddings
    // endpoint, whose row above is its credential — not OB1_CHAT_* knobs that
    // are not set (second review pass).
    add("chat credential", "ok", "the embeddings endpoint's — OB1_CHAT_BASE_URL names the same base, so the provider credential row is this one's too");
  } else {
    credentialRow("chat credential", chatEndpoint, localChat, knobFor("chat"), "OB1_CHAT_API_KEY", "OB1_CHAT_BASE_URL", unshared);
  }
}

// ── Is the local endpoint there at all? (SMD-1875) ──────────────────────────

/**
 * A local endpoint is dialled once, by default: one GET of `/models` with no
 * body and no credential, under a short timeout, and only the connection is
 * judged — any HTTP status is an endpoint that answers, a 5xx, 408 or 429 one
 * not ready yet (a warning, since SMD-2890's review pass 2); what it serves is
 * --deep's question. Until this row preflight's credential rule
 * (isLocalEndpoint, above) called an endpoint local by its hostname and
 * connected to nothing without --deep, so an address that reached nothing
 * — the container's own loopback (the code's default, inside a container), the
 * `ollama` service name with no profile, `host.docker.internal` where the
 * runtime does not provide it, a typo in the port — was `preflight OK`, and the
 * first capture failed in 7 ms with the server log ending at `Started server`
 * (measured 2026-09-21 on SMD-1843's baseline). Those still fail — the
 * name that does not resolve, in a container the loopback, a reset, an
 * untrusted certificate, anything unclassified, a failure through a proxy — but since
 * SMD-2890 a resolved name with nothing answering yet only warns, and the
 * server starts degraded (startsDegraded, provider-health.ts): a port typo
 * outside a container is now that warning. Local is the credential rule's
 * union since SMD-2893: a name local, or the endpoint declared local under any
 * name. A hosted endpoint is not dialled here: it costs a credential to prove
 * anything about, which is --deep.
 */
const LOCAL_PROBE_TIMEOUT_MS = PROVIDER_PROBE_TIMEOUT_MS;
const LOCAL_PROBE_SECONDS = `${LOCAL_PROBE_TIMEOUT_MS / 1000} s`;
/** Read once: whether this preflight runs in a container, where the loopback is the container's (startsDegraded). */
const IN_CONTAINER = inContainer();
/** The three spellings an operator reaches for, in the remedy's own words: the two host aliases, and the stack's own service. */
const HOST_ALIASES = "http://host.containers.internal:11434/v1 under podman or http://host.docker.internal:11434/v1 under Docker";
const STACK_OWN = "http://ollama:11434/v1 with --profile local-models";
const HOST_SPELLINGS = `an Ollama on the host is ${HOST_ALIASES}, and the stack's own is ${STACK_OWN}`;
/**
 * What went wrong at the connection, in words, from Bun's error for it — and
 * what the first capture would have done there, which differs by kind: a
 * refusal or an unresolved name fails it in milliseconds; a silent endpoint
 * (a SYN dropped, a listener that never answers) holds it for the whole
 * request budget (first review pass). Resolution is judged by the syscall,
 * not one code: ENOTFOUND is the common case, and a resolver that answers
 * ETIMEOUT or EAI_AGAIN inside the probe's window is the same finding with
 * its code shown; a resolver stalled past the window reads as the timeout
 * kind, which is why that kind says "up to" — measured on Linux, Bun's fetch
 * reports a blackholed resolver as `getaddrinfo ETIMEOUT` at about 2.5 s
 * (second review pass). "Up to" is one request budget, the default path: with
 * OB1_CHUNK_CONTEXT=on a windowed capture spends a blurb budget first, then
 * the embedding's (third review pass).
 */
function probeFailure(e: unknown): { kind: ProbeKind; why: string; then: string } {
  const err = e as Error & { code?: string | number; syscall?: string };
  const code = String(err.code ?? "");
  const fast = "the first capture would fail on it in milliseconds";
  if (err.name === "TimeoutError") return { kind: "silent", why: `no HTTP answer in ${LOCAL_PROBE_SECONDS}`, then: "the first capture would wait on it, up to the whole request timeout (OB1_LLM_TIMEOUT), and then fail" };
  if (err.syscall === "getaddrinfo" || code === "ENOTFOUND") return { kind: "unresolved", why: `the name does not resolve${code && code !== "ENOTFOUND" ? ` (${code})` : ""}`, then: fast };
  if (code === "ConnectionRefused" || code === "ECONNREFUSED") return { kind: "refused", why: "the connection was refused", then: fast };
  // No route to it: a LAN box asleep or booting behind a router that says so
  // at once (an on-link one is silent instead). The runtime's providerDown
  // counts both an outage, so the start does too (review pass 1).
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return { kind: "unroutable", why: `there is no route to it (${code})`, then: fast };
  // Accepted and closed with no HTTP: an https endpoint dialled as http, or a
  // listener that is not HTTP at all. Bun's message ends in advice about its
  // own `verbose` option, which is nothing to an operator (fifth review pass).
  if (code === "ECONNRESET") return { kind: "reset", why: "the connection was accepted and closed with no HTTP answer, as an https endpoint dialled as http does", then: fast };
  // Something answered and its certificate was refused; the server's own
  // calls fail the same way, and pass under the same trust (fifth review pass).
  if (/CERT|SSL|TLS/i.test(code) || /certificate/i.test(err.message)) return { kind: "tls", why: `its TLS certificate is not trusted (${code || err.message})`, then: "every capture would fail the same way" };
  return { kind: "other", why: err.message.replace(/\.?\s*For more information.*$/s, ""), then: fast };
}
/** The hostname of a base URL, lower-cased as the URL parser leaves it; "" for a value that is not a URL (which isLocalEndpoint already calls not local). */
function hostnameOf(base: string): string {
  try { return new URL(base).hostname.toLowerCase(); } catch { return ""; }
}
/** The remedy for the hostname's kind: which of the three spellings this one is, and what it needs. */
function probeRemedy(base: string, knob: string): string {
  const host = hostnameOf(base);
  if (LOCAL_PROVIDER_SERVICES.includes(host)) {
    return `\`${host}\` is the local-models profile's service and exists only under it: start the stack with --profile local-models, or set ${knob} to an Ollama on the host (${HOST_ALIASES}) or to a hosted provider with a key.`;
  }
  if (isLoopback(host)) {
    return `Inside a container ${host} is the container itself, not the host: ${HOST_SPELLINGS}. From a shell on the host, start the provider or fix the port in ${knob}.`;
  }
  if (host === "host.docker.internal" || host === "host.containers.internal") {
    return `Nothing on the host answers at that port, or this runtime does not provide the name: podman writes both names; Docker Desktop only host.docker.internal; Docker on Linux neither unless extra_hosts host-gateway is set, and deploy/compose.yaml sets it for host.docker.internal. Start the provider on the host and name it in ${knob} (${HOST_ALIASES}), or use the stack's own (${STACK_OWN}). On Linux Docker the alias is the host's bridge address, so an Ollama there must listen on it, not only on 127.0.0.1 (OLLAMA_HOST; SETUP.md).`;
  }
  return `Start the provider at that address or fix the host and port in ${knob}; ${HOST_SPELLINGS}.`;
}
const TLS_REMEDY = "Serve it over http:// on the box, or trust its issuer for the server (NODE_EXTRA_CA_CERTS=<ca.pem>); NODE_TLS_REJECT_UNAUTHORIZED=0 disables the check for every call the server makes.";
/**
 * Whether NO_PROXY / no_proxy exempts this base, by the rule Bun 1.4's fetch
 * applies (measured by SMD-2050's seventh review pass): `*` exempts every
 * host; an entry exempts its own host and every subdomain of it, with or
 * without a leading dot (`internal`, `.internal` and `b.internal` all exempt
 * `a.b.internal`); an entry with a port exempts only that port. Not matched,
 * as Bun does not: `*.internal`, CIDR ranges, `localhost` for 127.0.0.1.
 */
function noProxyExempts(base: string): boolean {
  let url: URL;
  try { url = new URL(base); } catch { return false; }
  const host = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const entries = [process.env.NO_PROXY, process.env.no_proxy].flatMap((v) => (v ?? "").split(",")).map((e) => e.trim().toLowerCase()).filter(Boolean);
  return entries.some((entry) => {
    if (entry === "*") return true;
    const at = entry.lastIndexOf(":");
    const [name, wantPort] = at > 0 && /^\d+$/.test(entry.slice(at + 1)) ? [entry.slice(0, at), entry.slice(at + 1)] : [entry, null];
    const bare = name.replace(/^\./, "");
    return (host === bare || host.endsWith(`.${bare}`)) && (wantPort === null || wantPort === port);
  });
}
/**
 * The proxy variable Bun's fetch reads for this base — HTTP_PROXY/http_proxy
 * for http, HTTPS_PROXY/https_proxy for https — or null, also when NO_PROXY
 * exempts the base (noProxyExempts). Loopback and private addresses go
 * through it too unless exempted, and so does every call the server makes, so
 * a failure here is the route's before it is the endpoint's; podman forwards
 * the host's proxy variables into containers by default (fifth review pass).
 */
function proxyKnobFor(base: string): string | null {
  if (noProxyExempts(base)) return null;
  const names = base.startsWith("https:") ? ["HTTPS_PROXY", "https_proxy"] : ["HTTP_PROXY", "http_proxy"];
  return names.find((n) => process.env[n]) ?? null;
}
/**
 * The name, resolved before anything is dialled, under the same bound as the
 * connection. Judged apart because on a GitHub runner the first run of PR #138
 * read the unknown `ollama` name as the TIMEOUT kind — the resolver took
 * longer than the probe's window to say NXDOMAIN, so the fetch aborted first —
 * and a resolver that never answers deserves its own words either way. An IP
 * literal resolves to itself. `Bun.dns.lookup` is the resolver the suite asks
 * too, so the two agree by construction (caught: CI, PR #138).
 */
async function resolveFirst(host: string): Promise<{ why: string; then: string } | null> {
  if (!host || /^[\d.]+$/.test(host) || host.startsWith("[")) return null;
  const outcome = await Promise.race([
    Bun.dns.lookup(host).then(() => null, (e) => (e as Error & { code?: string })),
    Bun.sleep(LOCAL_PROBE_TIMEOUT_MS).then(() => "stall" as const),
  ]);
  if (outcome === null) return null;
  if (outcome === "stall") return { why: `the name does not resolve within ${LOCAL_PROBE_SECONDS} — the resolver did not answer`, then: "the first capture would wait on the resolver, up to its request timeout (OB1_LLM_TIMEOUT), and then fail" };
  const code = String(outcome.code ?? "").replace(/^DNS_/, "");
  return { why: `the name does not resolve${code && code !== "ENOTFOUND" ? ` (${code})` : ""}`, then: "the first capture would fail on it in milliseconds" };
}
// The servers re-probe an embedding provider that does not answer (SMD-2890).
const REPROBE = reprobeIntervalFrom(env.OB1_PROVIDER_REPROBE_INTERVAL);
/**
 * What the server does while this endpoint does not answer, for a row that
 * warns rather than fails: a name that resolves with nothing answering is a
 * provider not up yet — Ollama on the host started after the stack, the
 * profile's container still starting — and the brain serves degraded meanwhile
 * (SMD-2888, SMD-2891) rather than restart-looping on a failed preflight
 * (SMD-2890). The embeddings row names the re-probe that ends it, and the
 * tags too when the chat calls share its base (no chat row of their own); the
 * chat row's state is per capture, so it ends when a capture's call is
 * answered. A silent endpoint costs each call its wait first (review pass 1).
 */
const SILENT_WAIT = "each first waiting on it up to the request timeout (OB1_LLM_TIMEOUT)";
const DEGRADED = {
  embeddings: (silent: boolean) =>
    `the server starts degraded — until it answers, a capture lands without its vector${chatIsOwn && chatEndpoint.base !== embEndpoint.base ? "" : " and untagged (no topics, no type)"} and a search answers by exact matches${silent ? `, ${SILENT_WAIT}` : ""}, and its keyed /health and brain_info say the provider is unreachable; ${REPROBE.intervalS > 0 ? `it re-probes every ${REPROBE.intervalS} s (OB1_PROVIDER_REPROBE_INTERVAL) and leaves degraded when it answers` : "OB1_PROVIDER_REPROBE_INTERVAL is off, so after its probe at start it leaves degraded on the first call that is answered"}`,
  chat: (silent: boolean) =>
    `the server starts — until it answers, a capture lands untagged (no topics, no type)${silent ? `, ${SILENT_WAIT}` : ""}; the first capture it answers is tagged again`,
};
async function probeLocal(row: string, at: ProviderEndpoint, knob: string, degraded: (silent: boolean) => string): Promise<void> {
  const started = performance.now();
  // Userinfo is not in the base (embed.ts takes it out, for the endpoint's
  // Basic header when there is no key) and this probe sends no credential, so
  // neither the request nor the log carries it; shownBase marks it `***@`,
  // maskUrl's shape for the DATABASE_URL row (fifth review pass; SMD-2885).
  const shown = shownBase(at);
  const unresolved = await resolveFirst(hostnameOf(at.base));
  if (unresolved) {
    add(row, "fail", `nothing answers at ${shown} — ${unresolved.why} (GET /models, ${LOCAL_PROBE_SECONDS} timeout); ${unresolved.then}`, probeRemedy(at.base, knob));
    return;
  }
  try {
    // No redirects followed: a 3xx is an answer from THIS address, and
    // following one would judge — and dial — wherever it points, off the box
    // included, under a row that names the base (first review pass).
    const r = await fetch(`${at.base}/models`, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS) });
    await r.body?.cancel();
    const ms = Math.max(1, Math.round(performance.now() - started));
    // A redirect is an answer from this address, but the brain's calls follow none (SMD-2908): if they are redirected
    // too, each fails. A warning, not a failure: /models may redirect where the calls do not, which --deep tells.
    if (isRedirect(r.status)) {
      const to = r.headers.get("location");
      add(row, "warn", `${shown} answers with a redirect — HTTP ${r.status} to GET /models${to ? `, to ${shownLocation(to, `${at.base}/models`)}` : ""}, in ${ms} ms; the brain's calls follow no redirect (SMD-2908), so if they are redirected too, each fails`,
          `Set ${knob} to where it points, or run --deep to see whether the calls are redirected.`);
      return;
    }
    // An outage's status (5xx, 408, 429) is the provider there and not ready — a
    // server still loading, a proxy whose backend is down: the runtime's probe
    // reads it as an outage, so the start does too (review pass 2).
    if (r.status >= 500 || r.status === 408 || r.status === 429) {
      add(row, "warn", `${shown} answers, but not yet — HTTP ${r.status} to GET /models in ${ms} ms; ${degraded(false)}`,
          "Wait for it, or read its log for why it answers that; the server needs no restart.");
      return;
    }
    add(row, "ok", `${shown} answers — HTTP ${r.status} to GET /models in ${ms} ms; what it serves is checked under --deep`);
  } catch (e) {
    const { kind, why, then } = probeFailure(e);
    const proxy = proxyKnobFor(at.base);
    const host = hostnameOf(at.base);
    const lead = kind === "tls" ? `${shown} answers, but ${why}` : `nothing answers at ${shown} — ${why}`;
    const route = proxy ? `; ${proxy} is set, so this call and every one the server makes go through that proxy unless NO_PROXY names ${host}` : "";
    // Resolved, dialled, and nothing there yet: a provider not up yet, which
    // the server outlasts degraded (SMD-2890); what is and is not, and why,
    // is startsDegraded's. A name that does not resolve fails above.
    // In a container the loopback is judged by what the name resolved to as well: an /etc/hosts alias for 127.0.0.1 is the container too (review pass 2).
    const addresses = IN_CONTAINER ? await Bun.dns.lookup(host).then((rs) => rs.map((r) => r.address), () => [] as string[]) : [];
    if (startsDegraded(kind, { host, proxy: proxy !== null, container: IN_CONTAINER, addresses })) {
      add(row, "warn", `nothing answers at ${shown} yet — ${why} (GET /models, ${LOCAL_PROBE_SECONDS} timeout); ${degraded(kind === "silent")}`,
          `Start the provider if it is not running; the server needs no restart. If it is running, or nothing is meant to answer there: ${probeRemedy(at.base, knob)}`);
      return;
    }
    // Failed only for being in a container: the loopback there is the container's own, where nothing will start.
    const ownLoopback = !proxy && startsDegraded(kind, { host, proxy: false, container: false });
    const own = ownLoopback ? `; this is a container, and ${host} in it is the container itself, where nothing will start answering unless it shares another's network (a pod, network_mode)` : "";
    add(row, "fail", `${lead} (GET /models, ${LOCAL_PROBE_SECONDS} timeout)${route}${own}; ${then}`,
        (proxy ? `Add ${host} to NO_PROXY (and no_proxy) for the server, or unset ${proxy} for it. Otherwise: ` : "") + (kind === "tls" ? TLS_REMEDY : probeRemedy(at.base, knob)));
  }
}
// Local is the credential rule's union (SMD-2893): a declared endpoint is
// dialled under any name — a second Ollama container, a LAN host — so one not
// up yet starts degraded as a loopback does, and the server's re-probe
// (probeable, provider-health.ts) reads the same rule the row promises.
if (localEmbeddings) await probeLocal("provider endpoint", embEndpoint, "OB1_LLM_BASE_URL", DEGRADED.embeddings);
// A chat endpoint at the same base is the same socket: one probe, unless only
// the chat endpoint is local there — its own key and OB1_CHAT_LOCAL beside an
// undeclared embeddings endpoint under a name not local — when the chat row is
// that socket's. Its own local base is its own row, so a down chat server
// fails by its own name.
if (chatIsOwn && localChat && (chatEndpoint.base !== embEndpoint.base || !localEmbeddings)) await probeLocal("chat endpoint", chatEndpoint, "OB1_CHAT_BASE_URL", DEGRADED.chat);

// ── Egress: what may leave the box (SMD-1903) ───────────────────────────────

/**
 * The gate's mode and terms, then per endpoint what a capture's text will do
 * — in words, before the first capture. A policy that did not parse FAILS:
 * the gate then refuses everything, and only this row says which line is
 * wrong. `off` is a warning, not a failure: the operator may choose it, and
 * this is where the choice is read back.
 */
const showTerms = (ts: EgressTerm[]) => (ts.length ? `${ts.length} term(s): ${ts.map((t) => `${t.unit}:${t.value}`).join(", ")}` : "no terms");
for (const problem of egress.problems) {
  add("egress policy", "fail", `${problem} — the gate fails closed (deny) until this is fixed`,
      `OB1_EGRESS_POLICY is deny, allow or off; OB1_EGRESS_ALLOW and OB1_EGRESS_DENY are comma-separated unit:value terms (units: ${EGRESS_UNITS.join(", ")}).`);
}
if (!egress.problems.length) {
  if (egress.mode === "off") {
    add("egress policy", "warn", "off — nothing decides what leaves the box; every model call carries the thought's full text to its endpoint",
        "Set OB1_EGRESS_POLICY=deny and declare the endpoints on this box (OB1_LLM_LOCAL=1, OB1_CHAT_LOCAL=1), or allow with OB1_EGRESS_DENY terms for what must stay.");
  } else if (egress.mode === "deny") {
    add("egress policy", "ok", `deny${egress.configured === undefined ? " (the default)" : ""} — a thought's text reaches an endpoint not declared local only under an OB1_EGRESS_ALLOW term; ${showTerms(egress.allow)}`);
  } else {
    add("egress policy", "ok", `allow — a thought's text reaches an endpoint not declared local unless an OB1_EGRESS_DENY term matches; ${showTerms(egress.deny)}`);
  }
  // A `source:` term does NOT gate a capture_thought capture: its `source` is
  // the caller's claim (SMD-1298), dodged by naming another label or none, so
  // the handler keeps it off the subject and no term can match it (SMD-1941).
  // It gates the row's OWN label — the value the server wrote — at an edit and
  // at the re-embed and consolidation passes that read the row back (and at
  // db/sync-linear.ts's captures, whose `source` is the server's). Who may
  // capture is `actor:`, which the key proves. Said here, where a policy is
  // read back (ninth review pass; SMD-1941).
  const sourceTerms = [...egress.allow, ...egress.deny].filter((t) => t.unit === "source");
  if (sourceTerms.length && egress.mode !== "off") {
    add("egress policy", "warn", `${sourceTerms.length} source: term(s) (${sourceTerms.map((t) => `source:${t.value}`).join(", ")}) do NOT gate a capture_thought capture — its \`source\` is the caller's claim, kept off the gate (SMD-1941); they gate a row's stored label at an edit and the re-embed/consolidation passes, and db/sync-linear.ts's captures`,
        "Gate who may capture with actor:<key name>; keep source: terms for what a row's label says, not for who may send.");
  }
  // A plugin: term names the plugin whose model call it gates. One naming no
  // plugin OB1_PLUGINS enables matches nothing — a typo that lets out, or
  // holds back, nothing it was written for (PR 3a's second review pass).
  const enabled = new Set(pluginNames(env.OB1_PLUGINS).map((n) => n.toLowerCase()));
  const strayPlugins = [...egress.allow, ...egress.deny].filter((t) => t.unit === "plugin" && !enabled.has(t.value.toLowerCase()));
  if (strayPlugins.length && egress.mode !== "off") {
    add("egress policy", "warn", `${strayPlugins.map((t) => `plugin:${t.value}`).join(", ")} name(s) no plugin OB1_PLUGINS enables (${[...enabled].join(", ") || "none"}) — such a term matches no call`,
        "Name an enabled plugin, as plugins/registry.ts spells it, or drop the term.");
  }
  // Under allow, a plugin's model call is one subject — its key, its plugin, its
  // text — though its text may hold rows other keys wrote: a row's deny term,
  // or one naming another key, never holds it (PR 3a's fourth review pass; the
  // gate judging each row it carries is SMD-4195). A chat endpoint declared
  // local is never judged, so nothing is said of it (PR 3a's fifth pass).
  const rowDeny = egress.deny.filter((t) => ["actor", "source", "type", "topic"].includes(t.unit));
  if (egress.mode === "allow" && rowDeny.length && enabled.size && !chatEndpoint.local) {
    add("egress policy", "warn", `${rowDeny.map((t) => `${t.unit}:${t.value}`).join(", ")} hold(s) no plugin's model call (ctx.model) whose text carries such a row — the gate sees the call's key, plugin and text, not whose rows the plugin read (SMD-4195); an actor: term holds that key's own calls alone`,
        "Hold a plugin's calls with OB1_EGRESS_DENY=plugin:<name>, or a marker its text carries; or run under deny, where only an OB1_EGRESS_ALLOW plugin: term lets one out.");
  }
  // Terms in the knob the mode does not read decide nothing — a natural
  // misreading (deny + OB1_EGRESS_DENY) that fails closed and silently
  // (first review pass). Said, with the knob the mode reads.
  const unread: [string, EgressTerm[]][] = egress.mode === "deny" ? [["OB1_EGRESS_DENY", egress.deny]] : egress.mode === "allow" ? [["OB1_EGRESS_ALLOW", egress.allow]] : [["OB1_EGRESS_ALLOW", egress.allow], ["OB1_EGRESS_DENY", egress.deny]];
  for (const [knob, terms] of unread) {
    if (!terms.length) continue;
    add("egress policy", "warn", `${knob} has ${terms.length} term(s) but the mode is ${egress.mode}, which reads ${egress.mode === "deny" ? "OB1_EGRESS_ALLOW" : egress.mode === "allow" ? "OB1_EGRESS_DENY" : "neither knob"} — they decide nothing`,
        egress.mode === "off" ? "Set OB1_EGRESS_POLICY to deny or allow for the terms to be read, or drop them." : `Move them to ${egress.mode === "deny" ? "OB1_EGRESS_ALLOW" : "OB1_EGRESS_DENY"}, or change OB1_EGRESS_POLICY.`);
  }
}
/** What a refused call costs, per endpoint, for the rows below. */
// What the servers do with such a capture depends on the mender's knob (SMD-2889).
const MEND = mendIntervalFrom(env.OB1_VECTOR_MEND_INTERVAL);
const EMB_REFUSED = MEND.intervalS > 0
  ? "captures land without a vector, findable by exact text only, until the gate allows the call (a changed policy takes a restart) — the servers' vector mender then embeds them (SMD-2889)"
  : "captures land without a vector, findable by exact text only — OB1_VECTOR_MEND_INTERVAL is off, so only a db/reembed.ts pass against an endpoint the gate allows embeds them";
const CHAT_REFUSED = "captures land untagged (no topics, no type), the entity and consolidation passes fail every row they claim, and an enabled plugin's model call (ctx.model) is refused unless an OB1_EGRESS_ALLOW plugin: term names it";
/**
 * One row per endpoint: declared local (the gate does not apply), or what
 * leaves and under what rule. An endpoint whose NAME is local (isLocalEndpoint)
 * but nothing declared so is the upgrade case — every stack from
 * before the gate — said with its one-line fix: the gate treats it as remote,
 * declared and not guessed, and under the default that refuses every call.
 * `chat`: the endpoint takes the chat calls, a plugin's model call among them.
 */
function egressRow(row: string, at: ProviderEndpoint, knob: string, calls: string, refusedMeans: string, chat: boolean): void {
  const host = hostOf(at.base);
  // An allow term over a unit no capture or pass carries lets none of their
  // calls out: a plugin: term reaches a plugin's model call alone, and that
  // goes to the chat endpoint (PR 3a's second review pass — such a term read
  // as "some capture might pass").
  const keyed = egress.allow.filter((t) => (KEYED_UNITS as readonly EgressUnit[]).includes(t.unit));
  const pluginOnly = egress.allow.filter((t) => t.unit === "plugin").map((t) => `plugin:${t.value}`).join(", ");
  const pluginNote = pluginOnly && !keyed.length
    ? chat
      ? `; its only OB1_EGRESS_ALLOW terms (${pluginOnly}) let out those plugins' model calls (ctx.model) and nothing else`
      : `; its only OB1_EGRESS_ALLOW terms (${pluginOnly}) reach a plugin's model call on the chat endpoint, never this one`
    : "";
  if (at.local) {
    add(row, "ok", `${shownBase(at)} is declared local (${knob}) — the ${calls} text stays on the box; the gate does not apply`);
    return;
  }
  if (isLocalEndpoint(at.base)) {
    // The consequence follows the mode (first review pass): under deny with
    // terms every call a term does not match is refused; under allow, any a
    // deny term matches; under off nothing is, today.
    const consequence = egress.problems.length
      ? `, and while the policy does not parse every ${calls} call is refused: ${refusedMeans}`
      : egress.mode === "deny"
        ? keyed.length
          ? `, and under deny every ${calls} call no OB1_EGRESS_ALLOW term matches is refused: ${refusedMeans}`
          : pluginNote
            ? `, and under deny with no allow term a capture or pass can match, every ${calls} call they make is refused${pluginNote}: ${refusedMeans}`
            : `, and under deny with no allow term every ${calls} call is refused: ${refusedMeans}`
        : egress.mode === "allow"
          ? `, and under allow any ${calls} call an OB1_EGRESS_DENY term matches is refused`
          : "; the gate is off, so nothing is refused today — a later deny would refuse every call";
    add(row, "warn", `${shownBase(at)} looks local but is not declared so — the gate treats it as remote${consequence}`,
        `Set ${knob}=1 if this endpoint is on this machine or its private network (declared, not guessed — SMD-1903).`);
    return;
  }
  if (egress.problems.length) {
    add(row, "warn", `every ${calls} call to ${host} is refused while the policy does not parse — ${refusedMeans}`);
    return;
  }
  switch (egress.mode) {
    case "off":
      add(row, "ok", `the full text of every ${calls} call leaves to ${host} — the gate is off`);
      return;
    case "allow":
      add(row, "ok", `the full text of every ${calls} call leaves to ${host}${egress.deny.length ? " unless an OB1_EGRESS_DENY term matches" : " — no OB1_EGRESS_DENY term holds any back"}`);
      return;
    case "deny":
      if (keyed.length) add(row, "ok", `the ${calls} text leaves to ${host} only under an OB1_EGRESS_ALLOW term; otherwise ${refusedMeans}`);
      else add(row, "warn", pluginNote
                 ? `every ${calls} call a capture or pass makes to ${host} is refused — deny with no OB1_EGRESS_ALLOW term over ${KEYED_UNITS.join(", ")}${pluginNote} — so ${refusedMeans}`
                 : `every ${calls} call to ${host} is refused — deny with no OB1_EGRESS_ALLOW term — so ${refusedMeans}`,
               `Declare the endpoint local (${knob}=1) if it is, name what may leave in OB1_EGRESS_ALLOW (actor:<key name>, marker:<tag>, …), or set OB1_EGRESS_POLICY=allow or off — in words, in deploy/.env.`);
  }
}
if (chatEndpoint === embEndpoint) {
  // One endpoint, either knob declares it; the row names the one that did
  // (the endpoint carries it), or OB1_LLM_LOCAL as the one to set.
  egressRow("embeddings egress", embEndpoint, localKnob({ embeddings: embEndpoint, chat: chatEndpoint }, "embeddings"), "embeddings and chat", `${EMB_REFUSED}; ${CHAT_REFUSED}`, true);
} else {
  egressRow("embeddings egress", embEndpoint, "OB1_LLM_LOCAL", "embeddings", EMB_REFUSED, false);
  egressRow("chat egress", chatEndpoint, localKnob({ embeddings: embEndpoint, chat: chatEndpoint }, "chat"), "chat", CHAT_REFUSED, true);
}

// ── Stop grace ───────────────────────────────────────────────────────────────

// Only when set (SMD-2250, review pass 4). Compose appends `s` to it for the
// server's stop_grace_period, so a value the server cannot read as whole
// seconds makes the two disagree — `1m` a 1 ms kill while the server plans
// 8 s of drain — and a container that refuses to start says so where a log
// warning would not.
if (env.OB1_STOP_GRACE) {
  const grace = drainBoundFrom(env.OB1_STOP_GRACE);
  if (grace.problem) {
    add("stop grace", "fail", grace.problem, "Set OB1_STOP_GRACE to the platform's grace period in whole seconds, no unit (30, not 30s), or unset it for Docker's 10.");
  } else {
    add("stop grace", "ok", `${grace.graceS} s (OB1_STOP_GRACE) — a stop drains what is in flight for up to ${grace.drainBoundMs / 1000} s`);
  }
}

// ── Vector mender ────────────────────────────────────────────────────────────

// Only when set, as the stop grace is (SMD-2889): unset is every 60 s. A value
// the servers cannot read is the default there, with a warning in their log
// that an operator may never read — said here as well.
if (env.OB1_VECTOR_MEND_INTERVAL !== undefined && env.OB1_VECTOR_MEND_INTERVAL !== "") {
  if (MEND.problem) add("vector mender", "warn", MEND.problem, "Set OB1_VECTOR_MEND_INTERVAL to whole seconds from 1 to 86400, or off, or unset it for 60.");
  else if (MEND.intervalS === 0) add("vector mender", "ok", "off (OB1_VECTOR_MEND_INTERVAL) — a thought saved without a vector keeps none until a db/reembed.ts pass gives it one");
  else add("vector mender", "ok", `every ${MEND.intervalS} s (OB1_VECTOR_MEND_INTERVAL) — the servers embed the thoughts saved without a vector once the provider answers and the egress gate allows`);
}
// The same for the re-probe (SMD-2890): only when set.
if (env.OB1_PROVIDER_REPROBE_INTERVAL !== undefined && env.OB1_PROVIDER_REPROBE_INTERVAL !== "") {
  if (REPROBE.problem) add("provider re-probe", "warn", REPROBE.problem, "Set OB1_PROVIDER_REPROBE_INTERVAL to whole seconds from 1 to 3600, or off, or unset it for 15.");
  else if (REPROBE.intervalS === 0) add("provider re-probe", "ok", "off (OB1_PROVIDER_REPROBE_INTERVAL) — the servers probe once at start, and a server serving degraded leaves it only when a call is answered (a capture's, an edit's, a search's, the vector mender's)");
  else add("provider re-probe", "ok", `every ${REPROBE.intervalS} s (OB1_PROVIDER_REPROBE_INTERVAL) while a local embedding provider does not answer — the servers leave degraded when it does`);
}

// The background slots in force (SMD-3379 PR 2b-2a), on by default since PR 2b-2b: a local model server's chat and
// embedding calls held to OB1_MODEL_SLOTS less one, the decide tier's to one, OB1_BACKGROUND_SLOTS' own shares over
// them, holding every endpoint. A value the servers and the passes cannot read leaves the defaults, with a line in each
// process's log an operator may never read; the host rule warns where a share leaves a model server no slot for live
// calls, and where a decide share above one queues background calls at a tier that answers one request at a time.
{
  const st = slotsSettingFrom(env.OB1_BACKGROUND_SLOTS, env.OB1_MODEL_SLOTS);
  const jevConfigured = resolveJevConfig(env);
  // Whether a share's endpoint is local, by its type (a model's override by its prefix): what the defaults hold.
  const endpointLocal = (k: string) => (k.startsWith("chat") ? chatEndpoint.local : k.startsWith("embed") ? embEndpoint.local : jevConfigured?.endpoint.local === true);
  const listed = (m: ReadonlyMap<string, number>) => [...m].map(([k, v]) => `${k}=${v}`).join(", ");
  const where = "background model calls held to these shares of each model's slots on its server (the decide tier's per server) across the brain's processes, a live call never; the workers' waits are on brain_info's Model calls row, the servers' in their metrics where a collector is named";
  // The local endpoints the defaults hold: chat and embeddings, one endpoint or two, and the decide tier's.
  const locals = [...new Set([embEndpoint.local ? (chatEndpoint === embEndpoint ? "embeddings and chat" : "embeddings") : "", chatEndpoint !== embEndpoint && chatEndpoint.local ? "chat" : "", jevConfigured?.endpoint.local ? "decide" : ""].filter(Boolean))];
  // The host rule: a chat or embedding share as large as the local server's slots leaves live calls none — set, on a
  // local endpoint, for OB1_MODEL_SLOTS speaks of the local server alone; by default, a server of one slot, where
  // some endpoint is local (review pass 1). The decide tier answers one request at a time, so a share of it above one
  // queues background calls ahead of a capture's live genre call.
  const ownShares = [...(st.set ?? new Map<string, number>())];
  const full = st.defaults === null ? [] : ownShares.filter(([k, v]) => !k.startsWith("decide") && endpointLocal(k) && v >= st.modelSlots).map(([k]) => k);
  // OB1_MODEL_SLOTS reaches a held share only through a local chat or embedding endpoint: the decide tier's is one
  // whatever it says (review pass 2).
  const noReserve = st.defaults !== null && st.modelSlots === 1 && (chatEndpoint.local || embEndpoint.local);
  const decideQueue = st.defaults === null || jevConfigured === null ? [] : ownShares.filter(([k, v]) => k === "decide" && v > 1).map(([, v]) => v);
  if (st.defaults === null) add("background slots", "ok", `off (OB1_BACKGROUND_SLOTS) — background model calls are not held`);
  else {
    const own = st.set ? `; ${listed(st.set)} set (OB1_BACKGROUND_SLOTS), every endpoint's` : "";
    // The defaults as they stand: a type the value's own share gives is its, everywhere (review pass 1); a type's
    // default only where its endpoint is local, a remote one's calls not held (review pass 2); none said where no
    // endpoint is local.
    const shown = new Map([...st.defaults].filter(([k]) => !st.set?.has(k) && endpointLocal(k)));
    const byDefault = !locals.length
      ? "none by default: no endpoint is declared local (OB1_LLM_LOCAL, OB1_CHAT_LOCAL, OB1_JEV_LOCAL)"
      : `${shown.size ? listed(shown) : "none"} by default on the local ${locals.join(", ")} endpoint(s)${chatEndpoint.local || embEndpoint.local ? ` (OB1_MODEL_SLOTS ${st.modelSlots}, ${st.modelSlots === 1 ? "none" : "one"} left for live calls)` : ""}`;
    const detail = `${byDefault}${own} — ${where}`;
    const problems = [...st.problems,
      ...(full.length ? [`${full.join(", ")} take${full.length === 1 ? "s" : ""} every one of the local server's OB1_MODEL_SLOTS ${st.modelSlots}, leaving live calls none`] : []),
      // One fault, one warning: a share of its own as large as a server of one slot is that fault already (review pass 3).
      ...(noReserve && !full.length ? ["OB1_MODEL_SLOTS 1 leaves live calls no slot: background calls take the one"] : []),
      ...(decideQueue.length ? [`decide=${decideQueue[0]} queues that many background calls ahead of a capture's live genre call at a tier that answers one request at a time`] : [])];
    if (problems.length) add("background slots", "warn", `${problems.join("; ")} — in force: ${detail}`, "Correct the value as the line says: a chat or embedding share below OB1_MODEL_SLOTS, decide=1, OB1_MODEL_SLOTS the model server's parallel calls per model (its OLLAMA_NUM_PARALLEL) — a server of one slot leaves live calls none, so raise its OLLAMA_NUM_PARALLEL and OB1_MODEL_SLOTS together to 2 or more — or OB1_BACKGROUND_SLOTS=off.");
    else add("background slots", "ok", detail);
  }
}

// ── Access keys ──────────────────────────────────────────────────────────────

// Parsed once; the `agent identity` row reads the same records (eighth review pass).
const accessKeys: ReturnType<typeof parseKeyRecords> = env.MCP_ACCESS_KEYS ? parseKeyRecords(env.MCP_ACCESS_KEYS) : { keys: [], problems: [] };
if (!env.MCP_ACCESS_KEYS && !env.MCP_ACCESS_KEY) {
  add("access keys", "fail", "neither MCP_ACCESS_KEYS nor MCP_ACCESS_KEY is set",
      "Mint one: bun keygen.ts --name laptop --scope write");
} else if (env.MCP_ACCESS_KEYS) {
  const { keys, problems } = accessKeys;
  if (problems.length) {
    for (const p of problems) add("access keys", "fail", p, "bun keygen.ts --name <client> --scope read|write|capture|forward");
  } else {
    // A capture-only key (SMD-1298) adds thoughts and reads nothing: it counts
    // as a capturer here and as a writer for the "every key can write" warning,
    // since either kind of leak can put a thought into the brain. A forwarder
    // (SMD-2284) is no server's caller: it is neither, and a list of
    // forwarders alone is a server no client can reach. The legacy single
    // key, set beside the list, is one more client, with write scope.
    const clients = keys.filter((k) => k.scope !== "forward");
    const legacyClient = env.MCP_ACCESS_KEY ? 1 : 0;
    const capturers = clients.filter((k) => k.scope !== "read").length + legacyClient;
    add("access keys", "ok",
        `${keys.length} key(s): ${keys.map((k) => `${k.name}(${k.scope})`).join(", ")}`);
    if (clients.length + legacyClient === 0) {
      add("access keys scope", "fail", "every key is a forwarder — a forward-scope key is no caller's, so no client can authenticate",
          "Mint a client key: bun keygen.ts --name laptop --scope write");
    } else if (capturers === 0) {
      add("access keys scope", "warn", "every key is read-only — capture_thought will not be registered for anyone",
          "Mint a write key (or a capture key for a hook) if you intend to capture thoughts.");
    }
    // Write keys alone here: a capture key can add a thought and nothing else,
    // so a laptop's write key beside a hook's capture key is not "every key
    // can write" (second review pass).
    const writers = clients.filter((k) => k.scope === "write").length + legacyClient;
    if (writers === clients.length + legacyClient && clients.length + legacyClient > 1) {
      add("access keys scope", "warn", "every client key can write",
          "Prefer --scope read for clients that only search, especially URL-embedded connectors.");
    }
  }
} else {
  // Legacy form: one raw key, full write access, stored in plaintext.
  add("access keys", "warn",
      "using the legacy single MCP_ACCESS_KEY — unhashed, unnamed, write scope, not individually revocable",
      "Move to MCP_ACCESS_KEYS: bun keygen.ts --name laptop --scope write");
}
// The raw key authenticates whenever it is set, beside MCP_ACCESS_KEYS too
// (auth.ts), so it is judged whenever it is set (SMD-2309 review: a short one
// beside a hashed list passed silently).
if (env.MCP_ACCESS_KEY && env.MCP_ACCESS_KEYS) {
  add("legacy access key", "warn",
      "MCP_ACCESS_KEY is set beside MCP_ACCESS_KEYS — it still authenticates, unhashed, with write scope",
      "Remove MCP_ACCESS_KEY once every client uses a key from MCP_ACCESS_KEYS");
}
// Refused, not warned (SMD-2309): nothing limits guessing a key at /mcp, by
// design (deploy/README.md, "No rate limits on `/mcp`"), so a short one is the
// endpoint's whole defence. The one key the server sees in plain; a hashed
// MCP_ACCESS_KEYS entry is only as strong as what was hashed.
if (env.MCP_ACCESS_KEY && env.MCP_ACCESS_KEY.length < 32) {
  add("access key strength", "fail",
      `${env.MCP_ACCESS_KEY.length} chars — this key alone opens the endpoint with write scope, and nothing limits guessing it`,
      "Generate 32 bytes: openssl rand -hex 32 (or move to MCP_ACCESS_KEYS with bun keygen.ts --name laptop --scope write, and unset MCP_ACCESS_KEY)");
}

// ── Plugins ──────────────────────────────────────────────────────────────────

// The plugins OB1_PLUGINS enables (SMD-2310). A name that is no plugin in this
// build, or a manifest the tree should not hold, is refused: the server would
// not start on it (root.ts's plugins), so the gate says why first. Silent when
// unset.
{
  const problem = pluginProblem(env.OB1_PLUGINS);
  const names = pluginNames(env.OB1_PLUGINS);
  if (problem) add("plugins", "fail", problem, "Name plugins from plugins/registry.ts in OB1_PLUGINS, comma-separated, or unset it");
  else if (names.length) add("plugins", "ok", `${names.join(", ")} — enabled`);
  // The webhooks (SMD-2310): OB1_HOOKS names enabled plugins with a webhook,
  // OB1_HOOK_SECRETS is well formed — the server does not start otherwise —
  // and a served plugin with no secret is said: its handler has nothing to
  // verify a delivery against, and the example's refuses every one.
  if (!problem && (env.OB1_HOOKS || env.OB1_HOOK_SECRETS)) {
    const { secrets, problem: secretProblem } = hookSecrets(env.OB1_HOOK_SECRETS);
    let hookProblem: string | null = secretProblem;
    let served: string[] = [];
    if (!hookProblem) {
      try {
        served = [...new Set(enabledHooks(loadPlugins(env.OB1_PLUGINS), env.OB1_HOOKS).map((h) => h.plugin))];
      } catch (e) {
        hookProblem = (e as Error).message;
      }
    }
    if (hookProblem) add("plugin webhooks", "fail", hookProblem, "Name plugins enabled in OB1_PLUGINS that have webhooks in OB1_HOOKS, and give OB1_HOOK_SECRETS as plugin=secret pairs separated by spaces");
    else {
      const unsecret = served.filter((n) => !secrets.has(n));
      const stray = [...secrets.keys()].filter((n) => !served.includes(n));
      if (unsecret.length || stray.length)
        add("plugin webhooks", "warn",
            `${served.join(", ") || "none"} served${unsecret.length ? `; no secret for ${unsecret.join(", ")}` : ""}${stray.length ? `; a secret for ${stray.join(", ")}, which OB1_HOOKS does not serve` : ""}`,
            "Give each served plugin a secret in OB1_HOOK_SECRETS (openssl rand -hex 32), and the sender the same one");
      else add("plugin webhooks", "ok", `${served.join(", ")} served at /hooks/<plugin>/<name>, each with its secret — public only with deploy/compose.hooks-public.yaml`);
    }
  }
}

// ── Public origin ────────────────────────────────────────────────────────────

// Configured (COMPOSE_PROFILES names auth) is ADR decision 16's switch; the
// origin is what the server advertises OAuth at (oauth-edge.ts, SMD-2382). A
// warning, not a failure: keys work in every state, and refusing to start
// would take them down with OAuth. The authorization server refuses an unsound
// origin itself (deploy/auth/config.ts). Silent on a stack with neither.
if (configuredIn(env.COMPOSE_PROFILES)) {
  const problem = originProblem(env.OB1_PUBLIC_ORIGIN);
  if (problem) {
    add("public origin", "warn",
        `${problem}, and COMPOSE_PROFILES names auth — the MCP server advertises no OAuth, and the authorization server will not start`,
        "Set OB1_PUBLIC_ORIGIN in deploy/.env to the origin clients reach the stack at, e.g. https://brain.example.com");
  } else {
    // The MCP server's, by name: the REST core's container runs this preflight
    // on the same environment, and advertises nothing itself.
    const { origin } = edgeSettings(env);
    add("public origin", "ok",
        `${origin} — configured for OAuth: the MCP server advertises ${origin}/mcp while it reaches the authorization server`);
  }
} else if (env.OB1_PUBLIC_ORIGIN) {
  // Named through originProblem, which never echoes a value holding an `@`.
  const problem = originProblem(env.OB1_PUBLIC_ORIGIN);
  if (problem) {
    add("public origin", "warn", `${problem} — unused while COMPOSE_PROFILES does not name auth (keys only); with it, the authorization server refuses to start`,
        "Set OB1_PUBLIC_ORIGIN to the origin alone, e.g. https://brain.example.com, or unset it");
  } else {
    add("public origin", "ok", `${new URL(env.OB1_PUBLIC_ORIGIN).origin} — COMPOSE_PROFILES does not name auth, so keys only (no OAuth)`);
  }
}

// The connection string, DATABASE_URL (store.ts:databaseUrl).
// Read here once and reused by every direct-connection check below, so the
// checks cannot dial a different database from the one the store was built on.
const conn = store === "sql" ? databaseUrl(env) : null;
if (store === "sql") {
  if (!conn) {
    const { problem, fix } = missingDatabaseUrl(env);
    add("DATABASE_URL", "fail", problem, fix);
  } else {
    add("DATABASE_URL", "ok", maskUrl(conn));
  }
  // SUPABASE_SERVICE_ROLE_KEY's "unused" warns only once the connection string is in
  // hand: with no DATABASE_URL the fail line above is the one to act on (first review pass).
  if (conn && env.SUPABASE_SERVICE_ROLE_KEY) {
    add("SUPABASE_SERVICE_ROLE_KEY", "warn", "set but unused with the SQL store",
        "Remove SUPABASE_SERVICE_ROLE_KEY: it was the retired PostgREST store's (SMD-3152).");
  }
  // A postgres:// SUPABASE_URL was read in DATABASE_URL's place, the SQL shim's spelling, until the alias went with the
  // shim (SMD-4739 part 2): one set now is read by none of the brain's servers, said so on an upgrade, DATABASE_URL set or
  // not (review pass 1).
  if (env.SUPABASE_URL) {
    add("SUPABASE_URL", "warn", "set, and read by none of the brain's servers: their connection string is DATABASE_URL alone (SMD-4739)",
        conn ? "Remove SUPABASE_URL, unless something else on this host reads it."
             : "Set DATABASE_URL to the brain's postgres:// connection string, and remove SUPABASE_URL unless something else on this host reads it.");
  }
}

// The generated version module against the tree it sits in (SMD-2041 review
// pass 4). In a checkout db/migrations/ is beside the server, and a migration
// added without `bun scripts/gen-version.ts` leaves version.ts naming the
// previous tree: the brain the migrator just brought up would read as "ahead"
// of this server. The image carries no db/migrations/, so there is nothing to
// compare there and no row; check 17e holds the committed file in CI.
{
  const { latestMigration } = await import("../db/version.mjs");
  const treeLast = latestMigration();
  {
    if (treeLast !== null && treeLast !== LATEST_MIGRATION)
      add("version module", "warn",
          `server-portable/version.ts says the tree ends at ${pad3(LATEST_MIGRATION)}, but db/migrations/ ends at ${pad3(treeLast)} — brain_info and the ledger rows would judge this brain against the wrong tree`,
          "Regenerate it: bun scripts/gen-version.ts");
    else if (treeLast !== null) add("version module", "ok", `server-portable/version.ts matches db/migrations/ (${pad3(treeLast)})`);
  }
}

const configFailed = results.some((r) => r.status === "fail");

// ── Connectivity and schema ──────────────────────────────────────────────────
// Only worth attempting once the configuration itself is coherent.

/** One overload of a core function as pg_proc gives it: its argument count, its signature and its body (SMD-5391). */
type ProcRow = { nargs: number; sig: string; src: string };
/**
 * A grant group's row, as each group's grants query reads it: whether its table stands, the group's functions that
 * are absent, and the privileges on its tables and sequences the role lacks (null when the table is absent) (SMD-5391).
 */
type GrantsRow = { has_table: boolean; missing: string[]; ungranted: string[] | null };

if (configFailed) {
  add("data layer", "skip", "skipped — fix the configuration above first");
  add("schema", "skip", "skipped — fix the configuration above first");
} else {
  let built: Awaited<ReturnType<typeof createStore>> | null = null;
  try {
    built = await createStore(env as StoreEnv);
    add("data layer", "ok", `${built.kind} store constructed`);
  } catch (e) {
    add("data layer", "fail", (e as Error).message, "Check the store configuration above.");
  }

  if (built) {
    // countThoughts is the cheapest call that proves the connection works, the
    // table exists and the credentials are accepted.
    try {
      const n = await built.countThoughts();
      add("schema", "ok", `thoughts table reachable, ${n} row(s)`);
    } catch (e) {
      const msg = (e as Error).message;
      /** GRANT CONNECT for the connection string's database and user, each as the server reads it (no case folding); placeholders where the URL names none. */
      const connectGrant = (url: string) => {
        let db = "<the database>", user = "<the role>";
        try {
          const u = new URL(url);
          if (u.username) user = quoteIdent(decodeURIComponent(u.username));
          if (u.pathname.length > 1) db = quoteIdent(decodeURIComponent(u.pathname.slice(1)));
          else if (u.username) db = user;
        } catch { /* placeholders stand */ }
        return `GRANT CONNECT ON DATABASE ${db} TO ${user};`;
      };
      // The count's failure, by SQLSTATE — never the message or severity,
      // which a server's lc_messages translates (review pass 3). On 42P01 or
      // 42501 a probe on a second connection reads the catalog, and the
      // remedy is the first of these that holds:
      // - public.thoughts present and not resolving (SMD-2062): no USAGE on
      //   public, public off the path, or both, each named with its statement
      //   (SMD-2242). The path is parsed, never echoed, and not read from
      //   current_schemas(), which hides a schema without USAGE
      //   (search-path.ts); with USAGE held, thoughts not resolving means off
      //   the path whatever the parse says. The GRANT names current_user,
      //   whose privilege the count used; the ALTER ROLE names session_user,
      //   whose settings load, IN DATABASE since a role's setting there
      //   outranks its plain one and the database's. A path from the
      //   connection (source `client`) or SET after login (`session`)
      //   outranks it; an unread source gets that caveat. The connection's
      //   path is replaced, never appended to: Bun joins two options with a
      //   comma, libpq keeps the last, and Bun's search_path= outranks options.
      // - thoughts resolving to another schema's table: another tool's, never
      //   granted on; public goes ahead of it, and then, if the brain's table
      //   is missing, the migrations.
      // - 42501 without SELECT on public.thoughts: the grant.
      // - 42501 with row_security off on a table with row-level security.
      // - otherwise (42P01, or 42501 with SELECT held): a read the count
      //   reaches, the row-level security policies a SELECT by this role meets.
      // The probe's query needs no privilege, so a 42501 on it is a refusal
      // at connection (no CONNECT, a connection-string setting the role may
      // not make, a login trigger), which the count met too. A probe that
      // fails otherwise (no connection slot) leaves the SQLSTATE's own remedy
      // below.
      const errno = sqlState(e);
      let probeErrno = "";
      let found: { detail: string; remedy: string } | null = null;
      if (conn && (errno === "42P01" || errno === "42501")) {
        try {
          const { SQL } = await import("bun");
          const probe = new SQL({ url: conn, max: 1 });
          try {
            // The policies a SELECT by this role meets: FOR SELECT or ALL, TO
            // PUBLIC or a role whose privileges it has.
            const [r] = (await probe`
              WITH pol AS (
                SELECT quote_ident(p.polname) AS name FROM pg_policy p
                 WHERE p.polrelid = to_regclass('thoughts') AND p.polcmd IN ('r', '*')
                   AND (0 = ANY (p.polroles) OR EXISTS (SELECT 1 FROM unnest(p.polroles) g WHERE g <> 0 AND pg_has_role(current_user, g, 'USAGE'))))
              SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                              WHERE n.nspname = 'public' AND c.relname = 'thoughts' AND c.relkind IN ('r', 'p')) AS present,
                     to_regclass('thoughts') IS NULL AS unresolved,
                     has_schema_privilege('public', 'USAGE') AS usage,
                     current_setting('search_path') AS path,
                     current_setting('server_version_num')::int AS version,
                     quote_ident(current_user::text) AS role,
                     quote_ident(session_user::text) AS login,
                     quote_ident(current_database()::text) AS db,
                     current_user::text AS "roleName",
                     (SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE c.oid = to_regclass('thoughts')) AS resolved,
                     (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE c.oid = to_regclass('thoughts')) AS "resolvedSchema",
                     has_table_privilege(to_regclass('thoughts'), 'SELECT') AS "canSelect",
                     (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = to_regclass('thoughts')) AS rls,
                     current_setting('row_security') AS "rowSecurity",
                     (SELECT string_agg(name, ', ' ORDER BY name) FROM pol) AS policies,
                     (SELECT count(*)::int FROM pol) AS "policyCount",
                     (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
                       WHERE e.extname = 'vector' AND to_regtype('vector') IS NULL) AS "vectorSchema"`) as {
              present: boolean; unresolved: boolean; usage: boolean; path: string; version: number; role: string; login: string; db: string;
              roleName: string; resolved: string | null; resolvedSchema: string | null; canSelect: boolean | null;
              rls: boolean | null; rowSecurity: string; policies: string | null; policyCount: number; vectorSchema: string | null;
            }[];
            if (r?.present && r.unresolved) {
              let source: string | null = null;
              try {
                source = ((await probe`SELECT source FROM pg_settings WHERE name = 'search_path'`) as { source: string }[])[0]?.source ?? null;
              } catch { /* unread: the ALTER ROLE statement stands */ }
              const schemas = searchPathSchemas(String(r.path ?? ""), Number(r.version));
              const causes: string[] = [];
              const fixes: string[] = [];
              if (!r.usage) {
                causes.push("no USAGE on schema public");
                fixes.push(`GRANT USAGE ON SCHEMA public TO ${r.role};`);
              }
              if (r.usage || !schemas.includes("public")) {
                causes.push(`public is not on its search_path, which is ${schemas.length ? schemas.map(quoteIdent).join(", ") : "empty"}`);
                // pgvector's schema too, when the type does not resolve, so this
                // row and `vector extension` print one path statement, which, run,
                // puts both on the path (SMD-2238). A missing USAGE on pgvector's
                // schema is the vector row's GRANT.
                fixes.push(`${pathFix({ schemas, extension: r.vectorSchema, login: r.login, role: r.role, db: r.db, source })}  Then reconnect.`);
              }
              found = {
                detail: `public.thoughts exists but does not resolve for this role (${causes.join("; ")})`,
                remedy: `${fixes.join("  then ").replace(/^./, (c) => c.toUpperCase())}  The table is there, so migrating would not make it resolve.`,
              };
            } else if (r?.resolved && r.resolvedSchema !== "public") {
              // Another schema's thoughts, first on the path: another tool's
              // table, never one to grant on or to call the brain's (review
              // pass 1: the GRANT printed for it, run, passed this row against
              // it). The brain's table missing is still a brain to migrate:
              // the migrator builds in public whatever the path puts first
              // (SMD-2247), but the server reads the first thoughts on it, so
              // the path is named either way. A schema named for the role is
              // the default path's "$user".
              const other = quoteIdent(String(r.resolvedSchema));
              const named = r.resolvedSchema === r.roleName && searchPathSchemas(String(r.path ?? ""), Number(r.version)).includes("$user") ? ` (the path's "$user")` : "";
              const putAhead = `put public ahead of ${other}${named} on this connection's search_path — the role's setting, or the connection string's where it sets one — or take ${other} off it`;
              found = r.present
                ? {
                    detail: `thoughts resolves to ${r.resolved}, not the brain's public.thoughts`,
                    remedy: `${r.usage ? "" : `GRANT USAGE ON SCHEMA public TO ${r.role};  then `}${putAhead}: the server reads the first thoughts on the path.  The brain's table is there, so migrating would not change it.`.replace(/^./, (c) => c.toUpperCase()),
                  }
                : {
                    detail: `thoughts resolves to ${r.resolved}, another tool's table; the brain's public.thoughts does not exist`,
                    remedy: `Apply the migrations, which build in public: cd db && bun migrate.ts --url $DATABASE_URL  and ${putAhead}: the server reads the first thoughts on the path.`,
                  };
            } else if (r?.resolved && errno === "42501" && r.canSelect === false) {
              // --grant takes the name raw, so it goes to the shell quoted.
              const grantArg = /^[A-Za-z0-9_.-]+$/.test(r.roleName) ? r.roleName : `'${r.roleName.replaceAll("'", `'\\''`)}'`;
              found = {
                detail: `role ${r.role} has no SELECT on ${r.resolved}`,
                remedy: `GRANT SELECT ON ${r.resolved} TO ${r.role};  — or, for the server's role, every privilege the capture path needs, as the tables' owner: cd db && bun migrate.ts --url <the owner's connection string> --grant ${grantArg}  (db/README.md, Grants for a capturing role)`,
              };
            } else if (r?.resolved && errno === "42501" && r.rls && r.rowSecurity === "off") {
              // row_security off: Postgres refuses a read a policy would
              // filter rather than skip the policies — no grant or policy
              // change fixes that.
              found = {
                detail: `row_security is off for this session and ${r.resolved} has row-level security, so Postgres refuses the read rather than skip its policies`,
                remedy: `Turn row_security back on for this connection (it is off in a role's or the database's settings, or the connection string), or, for a role that should read every row, ALTER ROLE ${r.role} BYPASSRLS;  (as a superuser).  The table is there, so migrating would not change it.`,
              };
            } else if (r?.resolved) {
              const whence = errno === "42501"
                ? `thoughts resolves (${r.resolved}) and this role may read it, so the refusal comes from`
                : `thoughts resolves (${r.resolved}), so the missing relation is read by`;
              const plural = r.policyCount > 1;
              const where = r.policies ? (plural ? "the policies" : "the policy") : "what the count reaches";
              found = {
                detail: r.policies
                  ? `${whence} what the count reaches: row-level security ${plural ? "policies" : "policy"} ${r.policies} on it`
                  : `${whence} something the count reaches, not the table itself`,
                remedy: `${errno === "42501"
                  ? `Grant this role what the error names, or change ${where} to use only what the role may.`
                  : `Fix ${where}, or a function called there, so nothing reads a relation that does not exist.`}  The table is there, so migrating would not change it.`,
              };
            }
          } finally {
            await probe.close();
          }
        } catch (pe) { probeErrno = sqlState(pe); }
      }
      add("schema", "fail",
          found ? `${msg} — ${found.detail}` : msg,
          found
            ? found.remedy
            // A connection refused before any query: the database it names is
            // not there (3D000), or the role is refused (28000: it does not
            // exist under trust auth — under a password, 28P01 hides that — it
            // may not log in, or pg_hba.conf has no line for it).
            : conn && errno === "3D000"
            ? `Correct the database name in $DATABASE_URL — or, for a new brain, create it (CREATE DATABASE, as a role that may) and apply the migrations: cd db && bun migrate.ts --url $DATABASE_URL`
            : conn && errno === "28000"
            ? `Check the role in $DATABASE_URL: the server refused it before any query — it must exist, be allowed to log in (LOGIN), and be admitted by pg_hba.conf from this host.`
            : conn && errno === "42501" && probeErrno === "42501"
            ? `The server refused this role at connection, before any query: grant it CONNECT on the database (${connectGrant(conn)}  as its owner), take out a setting $DATABASE_URL makes that the role may not (a parameter, or -c in options=), or, on PostgreSQL 17, see the login event triggers.`
            // A query's refusal the probe could not explain (it failed, or
            // opened no connection): the table's privilege, or a policy.
            : conn && errno === "42501"
            ? `Grant this role SELECT on public.thoughts — or, for the server's role, every privilege the capture path needs, as the tables' owner: cd db && bun migrate.ts --url <the owner's connection string> --grant <the role> — or, if it holds that, fix the row-level security policy on thoughts that refuses it.`
            : errno === "42P01" || /does not exist|relation/i.test(msg)
            ? `Apply the migrations: cd db && bun migrate.ts --url $DATABASE_URL`
            : "Check credentials and network reachability to the database.");
    }

    // The review list's check ran and had nothing to say (a brain before migration 159): the catch below must not
    // then call it unreached.
    let reviewListQuiet = false;
    let claimPlaceQuiet = false;
    // Every schema check below reads the catalog over a direct connection.
    if (conn) {
      try {
        const { SQL } = await import("bun");
        const sql = new SQL({ url: conn, max: 1 });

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
        // catch below (which the schema-qualified reads that follow avoid for
        // the same reason). First in DIRECT_CHECKS: a connection that fails
        // outright raises here and this name carries the error.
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
        // this row, `migration ledger` and `schema version` below report what
        // the tool reports. After the probe above, which carries a refused
        // connection by this check's name.
        // No counts or size: preflight reads neither, and on a large brain
        // they are its startup's cost (review pass 2).
        const facts = await readDatabaseFacts(sql, { stats: false });
        if (vec.resolves) {
          add("vector extension", "ok", `the vector type resolves${facts.pgvector ? ` (pgvector ${facts.pgvector.version} in schema ${facts.pgvector.schema})` : ""}`);
        } else if (!vec.schema) {
          // Not installed here at all — not this check's failure to raise:
          // migration 001 runs CREATE EXTENSION, and the schema check below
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
        // on PG15 — into the catch below, taking every later check with it).
        // The signature is built from pg_type's names, not regprocedure's
        // text: that text schema-qualifies `vector` when pgvector is off the
        // path (the shape the `vector extension` check above fails), and a
        // pick by it would then have called a present form missing (second
        // review pass, SMD-1250).
        // Whether the 3-argument upsert_thought carries 035's sentinel — set by
        // the `atomic capture` check from the body it reads below, read by the
        // `query log` check further down this block (cite rows, SMD-1719, are
        // logged only when that body answers `existed`). One detector of 035,
        // not a second grep of the same body (seventh review pass); scoped to
        // this block rather than the module (eighth). A boolean, not a
        // tri-state: the assignment is unconditional once the forms are read,
        // and a throw before it leaves this block through the catch below,
        // which reports the query-log check as not run (ninth).
        let threeArgIs035 = false;
        const forms = (await sql`
          SELECT p.proname || '(' || COALESCE((SELECT string_agg(t.typname, ',' ORDER BY a.n)
                                                 FROM unnest(p.proargtypes) WITH ORDINALITY AS a(o, n)
                                                 JOIN pg_type t ON t.oid = a.o), '') || ')' AS sig,
                 p.prosrc AS src
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'upsert_thought' AND n.nspname = 'public'`) as { sig: string; src: string }[];
        const { UPSERT_TWO_ARG_SHIPPED_RE, UPSERT_THREE_ARG_SHIPPED_RE, RELEASE_SHIPPED_RE, THOUGHT_STATS_SHIPPED_RE } = await import("../db/plan-config.mjs");
        /** A function's signature from pg_type's names — the same text on every search_path (see `forms` below). */
        const SIG_SQL = `p.proname || '(' || COALESCE((SELECT string_agg(t.typname, ',' ORDER BY a.n) FROM unnest(p.proargtypes) WITH ORDINALITY AS a(o, n) JOIN pg_type t ON t.oid = a.o), '') || ')'`;
        // Which of the migrations that have a ledger-aware remedy the ledger
        // records — read ONCE, in `facts` above, for every check below that
        // asks (014, 019, 020 for the search functions; 023 for the fingerprint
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
                          WHERE n.nspname = 'public' AND p.proname = 'record_support') AS has173`) as { has073: boolean; has139: boolean; has144: boolean; gate139: boolean; has162: boolean; has169: boolean; has173: boolean }[];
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
          const chain = (...then: string[]) => `${apply}${then.join(".")}${IN_ORDER}`;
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
          const forget = laterFiles.has139 ? [laterFiles.has144 ? THEN_139 : THEN_139_ALONE] : [];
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
          const last173 = laterFiles.has173 && byHand("173") ? [THEN_173] : [];
          const last169 = laterFiles.has169 && byHand("169") ? [last173.length > 0 ? THEN_169_UNDER_173 : THEN_169, ...last173] : [];
          const applied = migration === "046" ? chain(THEN_055, ...(writers ? [THEN_073] : []), ...forget, ...last162)
            : migration === "055" ? chain(THEN_060, ...(writers ? [THEN_073_AFTER_055] : []), ...forget, ...last162)
            // 055 re-applied by hand over 060 reads as a brain before 060, and
            // 060 holds no refusal trigger: where the gate is from before 139,
            // 060's remedy names 139 and 144 too, or, followed by hand, it
            // leaves every forget failing (SMD-5098). 055 put its stamps back
            // with its gate, so the 073 sentence says so, as after 055 (review
            // pass 2).
            : migration === "060" && gateBehind ? chain(...(writers ? [THEN_073_AFTER_055] : []), ...forget, ...last162)
            : (migration === "060" || migration === "061") && (byHand("073") || last162.length > 0) ? chain(...(byHand("073") ? [THEN_073] : []), ...last162)
            : migration === "139" && last162.length > 0 ? chain(...last162)
            // 042's delete-signature remedy names 060 after it (THEN_060_DELETE),
            // and 060 holds ob1_thought_events_in_order (review pass 4).
            : migration === "042" && (last162.length > 0 || last169.length > 0) ? chain(...last162, ...last169)
            : (migration === "079" || migration === "134") && last169.length > 0 ? chain(...last169)
            : migration === "169" && last173.length > 0 ? chain(...last173)
            // Likewise 073 before 080: the migrator applies 080 after it on a
            // brain whose ledger stops before 080 (SMD-2539).
            : migration === "073" && byHand("080") ? chain(THEN_080) : apply;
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
        // any kind on the audit trigger. CAPTURE_WRITES is db/config.mjs's list,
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
        const { CAPTURE_WRITES, EXTRACTION_TRIGGER_WRITES } = await import("../db/config.mjs");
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
            const apply139 = ledgerRemedy("139", laterFiles.has144 ? APPLY_139_144 : APPLY_139);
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
            // The group each table the census reads belongs to, as db/config.mjs's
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
                      OR (p.proname = 'upsert_thought' AND p.pronargs >= 3))`) as { records: boolean | null; n: number; trigger_on: boolean; has_063: boolean; marks_clear: boolean | null; replaces_stale: boolean | null; yields_stale: boolean | null; has_067: boolean; reopens_settled: boolean | null; has_parts: boolean; has_parts_on: boolean; has_part_decisions: boolean; reads_parts: boolean; reads_claims: boolean; excludes_lineage: boolean | null; excludes_tickets: boolean | null; lists_current: boolean | null; has_current_form: boolean; listing_forms: number }[];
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
                  ledgerRemedy("067", apply067(bodies.has_parts, bodies.has_parts_on, bodies.has_part_decisions)));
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
          // second review pass) — `write privileges` above has already failed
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
          // (one expression, no Set.add call: the suite reads every check-add in this block by its name)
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

        /**
         * Migration 012's function, checked because the tool that calls it is
         * registered unconditionally.
         *
         * A server built after SMD-944 running against a database still at 011
         * advertises `search_thoughts_keyword` in tools/list and answers every
         * call to it with `function search_thoughts_keyword(unknown) does not
         * exist`. Nothing else notices: the handshake succeeds, the liveness
         * probe passes, the other eight tools work. That is precisely the
         * failure this file exists to convert into a startup message, and every
         * other migration that backs a registered feature is already checked
         * here — 004, 008, 010, 011. This one was missed.
         *
         * A failure rather than a warning, matching `atomic capture` and `audit
         * trail`: the absence does not degrade the tool, it breaks it. The
         * compose stack runs the migrator to completion before the server
         * starts, so the ordinary upgrade path never reaches this.
         */
        const keyword = await sql`
          SELECT count(*)::int AS c FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'search_thoughts_keyword' AND n.nspname = 'public'`;
        if (Number(keyword[0].c) >= 1) add("keyword search", "ok", "search_thoughts_keyword present");
        else add("keyword search", "fail",
                 "search_thoughts_keyword is missing, but the tool that calls it is registered — every call to it would fail",
                 "Apply db/migrations/012_search_thoughts_keyword.sql. Then db/migrations/074_min_trust.sql, its last definer: 012's file alone re-creates the 4-argument form, without min_trust and with ROWS 1000 (SMD-1724).");

        /**
         * Migration 017's function. `search` and `search_thoughts` call it
         * unconditionally since SMD-958, so a database that stops at 016 breaks
         * the two most-used tools rather than a new one — the same shape of
         * failure as the 012 check above, on a bigger surface, same severity.
         */
        const hybrid = await sql`
          SELECT count(*)::int AS c FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'search_thoughts_hybrid' AND n.nspname = 'public'`;
        if (Number(hybrid[0].c) >= 1) add("hybrid search", "ok", "search_thoughts_hybrid present");
        else add("hybrid search", "fail",
                 "search_thoughts_hybrid is missing, but search and search_thoughts call it — every semantic search would fail",
                 "Apply the migrations through db/migrations/027_search_thoughts_relative_floor.sql (017_search_thoughts_hybrid.sql defines it; 020_match_thoughts_recency.sql redefines it with the arguments the server sends; 027's body is the one that stands — stopping at 020 would leave 020's body over 027's). Then db/migrations/074_min_trust.sql, 075_min_trust_hybrid.sql and 077_references_settled.sql: 020's file re-creates match_thoughts' 6-argument form, which beside 074's 7-argument one makes every 6-argument call 'function is not unique', 075 last defines the hybrid, its 8-argument min_trust form beside the 7 (SMD-1724), and 077 search_thoughts_current's 8-argument body (SMD-2271).");

        /**
         * Migration 024's function. On the SQL path thought_stats calls
         * thought_stats_summary() to aggregate the whole corpus in one statement
         * (SMD-1249); a database that stops at 023 has the tool registered but no
         * function behind it, so every thought_stats call fails with `function
         * thought_stats_summary() does not exist` while the other tools work —
         * the same shape the keyword and hybrid checks above convert to a startup
         * message. A fail, not a warn: the absence breaks the tool, it does not
         * degrade it.
         */
        const stats = await sql`
          SELECT p.prosrc AS src FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname = 'thought_stats_summary' AND n.nspname = 'public'`;
        // And whose body (SMD-1250): 024 took this function from the
        // edge-function-cost-optimization recipe (retired by SMD-1800) and hardened it — topics and
        // people unnested only when they are arrays, null elements dropped. The
        // recipe's migration, pasted onto a migrated brain, puts the recipe's
        // body back under the same signature with no error, and thought_stats
        // then raises on the first thought whose topics hold a null element.
        if (stats.length === 0) add("stats summary", "fail",
                 "thought_stats_summary is missing, but thought_stats calls it on the SQL path — every thought_stats call would fail",
                 ledgerRemedy("024", "Apply db/migrations/024_thought_stats_summary.sql."));
        else if (!stats.some((s: { src: string }) => THOUGHT_STATS_SHIPPED_RE.test(String(s.src)))) add("stats summary", "warn",
                 "thought_stats_summary present, but its body is not 024's — it does not guard the topics array by type, so a thought whose topics hold a null element or are not an array makes every thought_stats call raise (field name must not be null) — a CREATE OR REPLACE from outside the migrations put another there (the edge-function-cost-optimization recipe's migration, which 024 took this function from)",
                 ledgerRemedy("024", "Apply db/migrations/024_thought_stats_summary.sql."));
        else add("stats summary", "ok", "thought_stats_summary present, 024's body");

        /**
         * Migration 025's provenance functions (SMD-1253). trace_provenance and
         * find_derivatives back the store's read methods, and 025 also teaches
         * upsert_thought to write derived_from/supersedes and the search tools to
         * label a superseded hit. A database that stops at 024 has the OLD
         * upsert_thought, which ignores the derived_from/supersedes envelope keys
         * SILENTLY — a capture that names a source or a supersession is accepted
         * and the provenance dropped — and lacks the read/label functions. A
         * fail, not a warn: the write path accepts input it cannot honour, the
         * exact silent-and-wrong shape Daemonic Brain removes. (SQL-only, like
         * the checks around it; the store's label lookup is best-effort so search
         * itself survives a pre-025 schema — this check is how the operator
         * learns why the labels never appear.)
         */
        const prov = await sql`
          SELECT
            count(*) FILTER (WHERE p.proname = 'trace_provenance')::int AS t,
            count(*) FILTER (WHERE p.proname = 'find_derivatives')::int AS f,
            bool_or(p.proname = 'trace_provenance' AND p.prosrc LIKE '%ob1:provenance-walk-bounded%') AS bounded
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname IN ('trace_provenance', 'find_derivatives') AND n.nspname = 'public'`;
        // Per function, not a combined count: a double-overload of one plus the
        // other absent must still fail, as the sibling signature checks do
        // (review pass 1, SMD-1253). And whose body: 026 redefined
        // trace_provenance as a walk-global BFS under the sentinel
        // `ob1:provenance-walk-bounded` (SMD-1288); 025 re-applied by hand puts
        // 025's per-path walk back with no error. Upstream's provenance-chains
        // body, under the same signature, does NOT install over it — its
        // RETURNS TABLE differs, so CREATE OR REPLACE fails on the return type
        // — but does after the DROP its own rollback runs, and the migrator's
        // re-run then fails on the same return type until both functions are
        // dropped again (SMD-1250, fourth review pass, which ran it).
        const DROP_FIRST = " If the body there returns other columns than 026's (upstream's provenance-chains, installed after a DROP), the re-run fails with 'cannot change return type': run DROP FUNCTION trace_provenance(uuid, int, int), find_derivatives(uuid, int); first.";
        if (Number(prov[0].t) >= 1 && Number(prov[0].f) >= 1) {
          if (prov[0].bounded) add("provenance", "ok", "trace_provenance and find_derivatives present; trace_provenance's body is 026's, the walk bounded");
          else add("provenance", "warn",
                   "trace_provenance and find_derivatives present, but trace_provenance's body is not 026's — the bounded walk's sentinel is absent — so a CREATE OR REPLACE from outside the migrations put another there (025 re-applied by hand, or upstream's provenance-chains body after a DROP): a dense derivation graph expands multiplicatively again and a trace can run to the statement timeout (SMD-1288)",
                   ledgerRemedy("026", "Apply db/migrations/026_trace_provenance_bounded.sql.") + DROP_FIRST);
        } else add("provenance", "fail",
                 "migration 025's provenance functions are missing, but capture_thought accepts derived_from/supersedes (silently dropped by the pre-025 upsert_thought) and search labels superseded hits",
                 ledgerRemedy("025", "Apply db/migrations/025_thought_provenance.sql."));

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
         * 115's functions, so it adds no file to the by-hand remedies above.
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
            claimPlaceQuiet = true;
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
            reviewListQuiet = true;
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
          // The group's grants, each table and privilege a pair, read from db/config.mjs's ROLE_GRANTS — the list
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
                                               ELSE NOT has_table_privilege('public.' || g.o, g.p) END) END AS ungranted`)
            .then((r) => r as GrantsRow[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
          const ap = Array.isArray(aRows) ? aRows[0] : null;
          if (!ap) {
            add("approvals", "warn", `could not verify: ${(aRows as Error).message}`, "The check reads ticket_approvals and 174's functions in public; the message says why it failed.");
          } else if (!ap.has_table) {
            add("approvals", "skip", "not checked — ticket_approvals does not exist (migration 174 not applied)");
          } else if (ap.missing.length) {
            add("approvals", "fail", `migration 174's ${ap.missing.join(", ")} missing under 174's signature; the approval tools call them`,
                ledgerRemedy("174", "Apply db/migrations/174_ticket_approvals.sql."));
          } else if (ap.ungranted?.length) {
            // What each grant breaks: a SELECT every tool (each reads the tables); UPDATE both writers (an approval
            // closes the one it replaces, a withdrawal closes); INSERT approve_ticket alone (review pass 1).
            const fails = ap.ungranted.some((g) => g.endsWith(" SELECT")) ? "every approval tool fails"
              : ap.ungranted.some((g) => g.endsWith(" UPDATE")) ? "approve_ticket and withdraw_ticket_approval fail" : "approve_ticket fails";
            add("approvals", "warn", `the server's role holds no ${ap.ungranted.join(", ")}: ${fails} naming the table, and nothing else does`,
                "Grant the claims group (SMD-5000): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups claims (db/README.md, Grants for a capturing role).");
          } else {
            add("approvals", "ok", "approve_ticket, withdraw_ticket_approval and ticket_approvals present; the server's role holds the claims group's grants on ticket_approvals and approval_deciders");
          }
        }

        /**
         * Migration 176's ticket text provenance (SMD-5001 PR 2): the functions the provenance tools call, under 176's
         * signatures, and the server role's grants on ticket_text_provenance — the claims group's, which 176 carries to
         * every role holding INSERT on work_claims, as 174 does its own. Soft, as 174's row is: a role without them is
         * refused the provenance calls, and an approval read through 176's class, alone, naming the table. Nothing to read
         * before 176: a skip.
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
            add("provenance", "warn", `could not verify: ${(pRows as Error).message}`, "The check reads ticket_text_provenance and 176's functions in public; the message says why it failed.");
          } else if (!pv.has_table) {
            add("provenance", "skip", "not checked — ticket_text_provenance does not exist (migration 176 not applied)");
          } else if (pv.missing.length) {
            add("provenance", "fail", `migration 176's ${pv.missing.join(", ")} missing under 176's signature; the provenance tools call them`,
                ledgerRemedy("176", "Apply db/migrations/176_ticket_text_provenance.sql."));
          } else if (pv.ungranted?.length) {
            // What each grant breaks: SELECT every provenance tool, and an approval by a decider not of operator kind
            // (approve_ticket classes its text, ticket_approvals reads that class); UPDATE both writers (a record is
            // read FOR UPDATE, and a withdrawal closes one); INSERT record_ticket_text alone.
            const fails = pv.ungranted.some((g) => g.endsWith(" SELECT")) ? "every provenance tool, and approve_ticket and ticket_approvals on a decider not of operator kind, fail"
              : pv.ungranted.some((g) => g.endsWith(" UPDATE")) ? "record_ticket_text and withdraw_ticket_text fail" : "record_ticket_text fails";
            add("provenance", "warn", `the server's role holds no ${pv.ungranted.join(", ")}: ${fails} naming the table, and nothing else does`,
                "Grant the claims group (SMD-5001): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups claims (db/README.md, Grants for a capturing role).");
          } else {
            add("provenance", "ok", "record_ticket_text, withdraw_ticket_text and ticket_text_provenance present; the server's role holds the claims group's grants on ticket_text_provenance");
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
          const SUPPORT_GRANTS = ROLE_GRANTS.support.flatMap((g) => g.privileges.map((p) => [(g.table ?? g.view) as string, p] as const));
          const sRows = await sql.unsafe(`
            SELECT to_regclass('public.thought_support_entries') IS NOT NULL AS has_view,
                   ARRAY(SELECT f FROM unnest(ARRAY[${SUPPORT_FNS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS missing,
                   ARRAY(SELECT g.o || ' ' || g.p FROM (VALUES ${SUPPORT_GRANTS.map(([o, p]) => `('${o}', '${p}')`).join(", ")}) g(o, p)
                          -- CASE, not OR, as the deliverables row's: the text form raises for an object not there.
                          WHERE CASE WHEN to_regclass('public.' || g.o) IS NULL THEN true ELSE NOT has_table_privilege('public.' || g.o, g.p) END) AS ungranted`)
            .then((r) => r as (GrantsRow & { has_view: boolean })[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
          const sp = Array.isArray(sRows) ? sRows[0] : null;
          const missing = sp ? [...sp.missing, ...(sp.has_view ? [] : ["the view thought_support_entries"])] : [];
          if (!sp) {
            add("support", "warn", `could not verify: ${(sRows as Error).message}`, "The check reads 173's functions and thought_support_entries in public; the message says why it failed.");
          } else if (missing.length === SUPPORT_FNS.length + 1 && !ledger.has("173")) {
            add("support", "skip", "not checked — record_support does not exist (migration 173 not applied); until it is, update_thought with support alone, thought_support and thought_dependents fail, and a capture's or an edit's support record is not written (its reply says UNAVAILABLE, no_record_support, the thought standing)");
          } else if (missing.length) {
            add("support", "fail", `migration 173's ${missing.join(", ")} missing under 173's signature; capture_thought's and update_thought's support, thought_support and thought_dependents call them`,
                ledgerRemedy("173", "Apply db/migrations/173_support_records.sql."));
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
            add("support", "warn", `the server's role holds no ${sp.ungranted.join(", ")}: ${failing.length ? `${fail} naming the table, and ${unwritten}; ${rest}` : "no call of the server's fails, but the role is short of the support group"}`,
                "Grant the support group (SMD-3896): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups support (db/README.md, Grants for a capturing role).");
          } else {
            add("support", "ok", "record_support, support_of, support_dependents and thought_support_entries present; the server's role holds the support group");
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
                   ARRAY(SELECT f FROM unnest(ARRAY[${MARK_READ_FUNCTIONS.map((f) => `'${f}'`).join(", ")}]) f WHERE to_regprocedure('public.' || f) IS NULL) AS mark_read_missing,
                   ARRAY(SELECT f FROM unnest(ARRAY[${MARK_READ_FUNCTIONS.map((f) => `'${f}'`).join(", ")}]) f
                          WHERE to_regprocedure('public.' || f) IS NOT NULL AND NOT has_function_privilege(to_regprocedure('public.' || f), 'EXECUTE')) AS mark_read_closed,
                   -- CASE, not OR: the text form raises for a table not there.
                   ARRAY(SELECT t FROM unnest(ARRAY[${VALIDITY_TABLES.map((t) => `'${t}'`).join(", ")}]) t
                          WHERE CASE WHEN to_regclass('public.' || t) IS NULL THEN false ELSE NOT has_table_privilege('public.' || t, 'SELECT') END) AS unreadable`)
            .then((r) => r as { has_fn: boolean; has_parts: boolean; has_parts_on: boolean; has_mark: boolean; mark_read_missing: string[]; mark_read_closed: string[]; unreadable: string[] }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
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
                ledgerRemedy("149", apply149(vl.has_parts, vl.has_parts_on)));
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
            if (tables && mark) add("validity", "warn", `${tables.what}; and ${mark.what}`, `${tables.remedy} ${mark.remedy}`);
            else if (tables) add("validity", "warn", tables.what, tables.remedy);
            else if (mark) add("validity", "warn", `thought_validity present, but ${mark.what}`, mark.remedy);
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

        /**
         * Forgetting (SMD-1723 PR 2). `forget definer`: 144 made forget_thought a SECURITY DEFINER wrapper over 139's
         * body, its search_path pinned, and revoked it from PUBLIC; a re-applied 139 (CREATE OR REPLACE) puts the body
         * back under that name, running as its caller — the server's role meeting every store's privilege, or none. And whether
         * the server's role may run it at all: EXECUTE is the `server` group's, soft — without it the forget tool alone
         * fails. `forgotten`, the ticket's Work 3: every forgotten thought a store still holds the id or the text of
         * (144's ob1_forget_leftovers) — a write that raced the forget (SMD-4299) — named, since the brain promised those
         * gone. A warning, not the ticket's failure: preflight gates the server's start, and the sweep — a second
         * forget — runs through the server; the brain serves correctly meanwhile. Nothing to read before 144: a skip.
         */
        {
          const fRows = await sql.unsafe(`
            SELECT to_regprocedure('public.ob1_forget_leftovers()') IS NOT NULL AS has_144,
                   (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure('public.forget_thought(uuid, jsonb, boolean)')) AS definer,
                   (SELECT EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%pg_temp')
                      FROM pg_proc p WHERE p.oid = to_regprocedure('public.forget_thought(uuid, jsonb, boolean)')) AS pinned,
                   CASE WHEN to_regprocedure('public.forget_thought(uuid, jsonb, boolean)') IS NULL THEN NULL
                        ELSE has_function_privilege('public.forget_thought(uuid, jsonb, boolean)', 'EXECUTE') END AS may`)
            .then((r) => r as { has_144: boolean; definer: boolean | null; pinned: boolean | null; may: boolean | null }[], (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
          const fd = Array.isArray(fRows) ? fRows[0] : null;
          if (!fd) {
            add("forget definer", "warn", `could not verify: ${(fRows as Error).message}`, "The check reads forget_thought in pg_proc; the message says why it failed.");
          } else if (!fd.has_144) {
            add("forget definer", "skip", "not checked — ob1_forget_leftovers does not exist (migration 144 not applied)");
          } else if (fd.definer !== true || fd.pinned !== true) {
            add("forget definer", "warn", "forget_thought runs as its caller, not its owner: a re-applied 139 put its body back in place of 144's SECURITY DEFINER wrapper, so the forget tool fails for any role but the owner's, naming the first store it may not touch",
                ledgerRemedy("144", "Re-apply db/migrations/144_forget_thought_definer.sql."));
          } else if (fd.may !== true) {
            add("forget definer", "warn", "the server's role holds no EXECUTE on forget_thought: the forget tool fails naming the function, and nothing else does",
                "Grant the server group (SMD-1723): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups server (db/README.md, Grants for a capturing role).");
          } else {
            add("forget definer", "ok", "forget_thought runs as its owner, its search_path pinned; the server's role may run it");
          }

          if (!fd?.has_144) {
            add("forgotten", "skip", fd ? "not checked — ob1_forget_leftovers does not exist (migration 144 not applied)" : "not checked — forget_thought could not be read (the row above)");
          } else {
            // Bounded: preflight gates the start, and the read is every store's (review pass 1 measured 12 s at
            // 300,000 logged searches before it read each store once).
            const left = await sql.begin(async (tx) => {
              await tx.unsafe(`SET LOCAL statement_timeout = '${FORGOTTEN_TIMEOUT_MS}ms'`);
              return (await tx.unsafe(`SELECT thought_id::text AS id, store, n::int AS n FROM ob1_forget_leftovers()`)) as { id: string; store: string; n: number }[];
            }).then((r) => r, (e: unknown) => (e instanceof Error ? e : new Error(String(e))));
            if (!Array.isArray(left) && sqlState(left) === "57014") {
              add("forgotten", "warn", `not checked: reading every store forget_thought reaches took longer than ${FORGOTTEN_TIMEOUT_MS / 1000} s`,
                  "Run it by hand, unbounded: SELECT thought_id, store, n FROM ob1_forget_leftovers(); a row is a forgotten thought a store still holds, which forget_thought again sweeps.");
            } else if (!Array.isArray(left)) {
              add("forgotten", "warn", `could not verify: ${left.message}`,
                "ob1_forget_leftovers reads every store forget_thought reaches, as its owner (migration 144); a role without EXECUTE on it is granted the server group: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups server.");
            } else if (left.length) {
              const byId = new Map<string, string[]>();
              for (const r of left) byId.set(r.id, [...(byId.get(r.id) ?? []), `${r.store} ${r.n}`]);
              const named = [...byId.entries()].slice(0, 5).map(([id, stores]) => `${id} (${stores.join(", ")})`);
              add("forgotten", "warn", `${byId.size} forgotten thought(s) still held by a store, which the brain promised gone: ${named.join("; ")}${byId.size > 5 ? `; and ${byId.size - 5} more` : ""}`,
                  "A write that raced the forget left these (SMD-4299). Forget each again — the forget_thought tool with the id as `confirm`, or SELECT forget_thought('<id>'::uuid); a second forget sweeps what the first could not see. SELECT thought_id, store, n FROM ob1_forget_leftovers() lists them all.");
            } else {
              add("forgotten", "ok", "no store holds the id or the text of a forgotten thought");
            }
          }
        }

        /**
         * Migration 014: the metadata filter is applied inside the HNSW scan,
         * which is correct only when the scan is iterative — hnsw.iterative_scan
         * in force for the call, normally as the function's own SET clause,
         * possibly inherited from the database or role — AND only for 014's
         * body. 007's body applies the filter after its LIMIT, and no setting
         * repairs that. So the BODY is decided first — by the sentinel comment
         * `ob1:filter-inside-scan` in pg_proc.prosrc, which every CREATE OR
         * REPLACE rewrites, with a NULL-filter probe beside it that gets its
         * own verdict when it disagrees — then the setting, then the version — the
         * version only explains an absence or advises `ALTER EXTENSION vector
         * UPDATE` where the catalog record lags a working library.
         *
         * The lookup resolves the one signature the servers call, through
         * to_regprocedure, which is NULL rather than an error when the function
         * is not defined (an earlier draft matched by name and arity and read
         * the first of however many overloads existed). The migration ledger is
         * consulted to word the remedy: "apply 014" is a no-op when 014 is
         * recorded and a later redefinition dropped the clause.
         *
         * Everything here has its own error boundary. These catalog reads can
         * fail on a hardened server (pg_available_extensions is not always
         * readable), and a throw must not be reported as "atomic capture" or
         * take the checks after this one down with it.
         *
         * A WARNING throughout: without the setting the tool still answers,
         * with the recall it had before 014.
         */
        /**
         * The catalog rows the function checks read — every match_thoughts in
         * `public` with its arity and signature (the 6-argument form the
         * servers call since 020 first, so `mt[0]` is the one a call resolves
         * to when it exists; a lone earlier form otherwise, so the 014 and 019
         * checks can still describe a database that predates 020), every
         * search_thoughts_hybrid likewise, search_thoughts_keyword's row
         * estimate, and which of 014, 019 and 020 the ledger records — read
         * ONCE, so the checks judge the same definitions (second review pass
         * of 019). A failed read is re-thrown inside each check, whose catch
         * words it.
         */
        type Overload = { cfg: string; settings: Record<string, string>; src: string; rows: number; nargs: number; sig: string };
        // 039's walk: the statement's ORDER BY, not a word a comment could carry
        // (the walk index check, and the memory row's pairing, SMD-2871).
        const WALK_ORDERS_BY_CAST = /ORDER BY \w+\.embedding::halfvec\(\d+\) <=> query_embedding::halfvec\(\d+\)/;
        /**
         * Each table's two index names, shipped and staging, as 039's DO
         * block reads them (every index, valid or not), and the column's
         * width — the configured one where the catalog gives none. The walk
         * index check reads the shipped half; it and the memory row both hand
         * the pairs to plan039, so the two remedies name the same steps, a
         * table that is not there marked so that no statement names it
         * (SMD-2880).
         */
        const readPairs = async () => {
          const rows = (await sql`
            SELECT n.tbl, n.tbl || '_embedding_idx' AS name, to_regclass('public.' || n.tbl) IS NOT NULL AS present, pg_get_indexdef(i.indexrelid) AS def, i.indisvalid AS valid,
                   pg_get_indexdef(s.indexrelid) AS sdef, s.indisvalid AS svalid,
                   (SELECT a.atttypmod FROM pg_attribute a WHERE a.attrelid = to_regclass('public.thoughts') AND a.attname = 'embedding' AND NOT a.attisdropped)::int AS dim
              FROM (VALUES (1, 'thoughts'), (2, 'thought_chunks')) AS n(ord, tbl)
              LEFT JOIN pg_index i ON i.indexrelid = to_regclass('public.' || n.tbl || '_embedding_idx')
              LEFT JOIN pg_index s ON s.indexrelid = to_regclass('public.' || n.tbl || '_embedding_halfvec_idx')
             ORDER BY n.ord`) as { tbl: string; name: string; present: boolean; def: string | null; valid: boolean | null; sdef: string | null; svalid: boolean | null; dim: number | null }[];
          const width = Number(rows[0]?.dim);
          return {
            rows,
            pairs: rows.map((r) => ({ table: r.tbl, exists: r.present, shipped: r.def === null ? null : { def: r.def, valid: r.valid === true }, staging: r.sdef === null ? null : { def: r.sdef, valid: r.svalid === true } })),
            dim: width > 0 ? width : embDim,
          };
        };
        // What the ledger says of 039, in apply039's states: recorded; a later
        // file recorded without it (a row deleted or misspelt by hand, where a
        // plain run would apply 039 alone after 074 — review pass 2); read
        // and pending; no ledger, or one recording nothing (SMD-3325); locked (its read timed out, as a migration
        // holding it does — review pass 3); or unread, with whyUnread.
        const ledger039 = (): { state: "recorded" | "hole" | "pending" | "none" | "locked" | "unread"; why?: string } =>
          ledger.has("039") ? { state: "recorded" }
          : [...ledger].some((n) => n > "039") ? { state: "hole" }
          : ledgerRead && ledger.size === 0 ? { state: "none" }
          : ledgerRead ? { state: "pending" }
          : !ledgerPresent ? { state: "none" }
          : { state: ledgerUnread?.reason === "timeout" ? "locked" : "unread", why: whyUnread };
        let catalog: { mt: Overload[]; hy: ProcRow[]; kwRows: number | null; kwSig: string | null; ledger: Set<string> } | Error;
        try {
          const { parseSetConfig } = await import("../db/plan-config.mjs");
          const mtRows = await sql`
            SELECT p.proconfig AS cfg, p.prosrc AS src, p.prorows AS rows, p.pronargs AS nargs, p.oid::regprocedure::text AS sig
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname = 'match_thoughts' AND n.nspname = 'public'
            ORDER BY (p.pronargs = 7) DESC, (p.pronargs = 6) DESC, p.oid`;
          const hyRows = await sql`
            SELECT p.pronargs AS nargs, p.oid::regprocedure::text AS sig, p.prosrc AS src
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname = 'search_thoughts_hybrid' AND n.nspname = 'public'
            ORDER BY (p.pronargs = 7) DESC, p.oid`;
          // 074's five arguments (min_trust), else 012's four.
          const kw = await sql`SELECT p.prorows AS rows, p.oid::regprocedure::text AS sig FROM pg_proc p
                               WHERE p.oid = COALESCE(to_regprocedure('public.search_thoughts_keyword(text, integer, integer, jsonb, text)'),
                                                      to_regprocedure('public.search_thoughts_keyword(text, integer, integer, jsonb)'))`;
          catalog = {
            mt: mtRows.map((r: { cfg: string[] | null; src: string; rows: number; nargs: number; sig: string }) => ({ cfg: (r.cfg ?? []).join(","), settings: parseSetConfig(r.cfg) as Record<string, string>, src: String(r.src ?? ""), rows: Number(r.rows ?? 0), nargs: Number(r.nargs), sig: String(r.sig) })),
            hy: hyRows.map((r: ProcRow) => ({ nargs: Number(r.nargs), sig: String(r.sig), src: String(r.src ?? "") })),
            kwRows: kw.length ? Number(kw[0].rows) : null,
            kwSig: kw.length ? String(kw[0].sig) : null,
            ledger,
          };
        } catch (e) {
          catalog = e as Error;
        }

        /**
         * Migration 020 changed both search functions' signatures — two
         * defaulted parameters, recency_weight and half_life_days — by DROPPING
         * the earlier forms, and the store sends all the arguments. Two states
         * break every search and neither shows in the presence checks above:
         *
         *   * the functions predate 020 (the ledger stops at 019, or a hand
         *     re-apply of 007/014/019 or 017 replaced them): the call the
         *     server makes has no function to resolve to;
         *   * an earlier form was re-created BESIDE 020's — the same hand
         *     re-apply on a database that had reached 020: 020's function still
         *     answers the server, but every 4-argument (5-) call — PostgREST
         *     callers by name, hand-written SQL, community integrations — is
         *     "function is not unique", the ambiguity 004's header names.
         *
         * A failure in both, as `hybrid search` is: the absence does not
         * degrade a tool, it breaks it. The remedy for the second is the DROP
         * 020 itself runs, named with the exact signature the catalog holds.
         */
        try {
          if (catalog instanceof Error) throw catalog;
          const { mt, hy } = catalog;
          if (!mt.length || !hy.length) {
            add("search signatures", "skip", "not checked — a search function is missing, and the checks above say which");
          } else {
            // 074 (SMD-1724) gave match_thoughts a seventh argument, min_trust,
            // by dropping 020's 6-argument form — 020's mechanism, one form
            // later. The servers send six, so 020's form alone still answers
            // every search (a warning: min_trust is not on this brain); both
            // forms at once make every 6-argument call ambiguous (the failure
            // below, with the DROP).
            const mtNew = mt.some((r) => r.nargs === 7 || r.nargs === 6);
            const mt020Only = !mt.some((r) => r.nargs === 7) && mt.some((r) => r.nargs === 6);
            // 075 gave the hybrid an 8-argument form BESIDE the 7-argument one
            // the servers call, every argument required, so the two never
            // make a call ambiguous: the pair is the shipped state; the 7
            // alone with 027's body a brain before 075 (a warning, as 074's);
            // the 7 alone as 075's wrapper (ob1:seven-calls-eight) an 8
            // dropped by hand, and the 8 alone a 7 dropped by hand — each a
            // failure, every search the servers send failing (first review
            // pass: the wrapper alone was a warning that every search
            // answers, read by count, and every search failed).
            const hyNew = hy.some((r) => r.nargs === 7);
            const hy8 = hy.some((r) => r.nargs === 8);
            const hyWrapperAlone = !hy8 && hy.some((r) => r.nargs === 7 && /ob1:seven-calls-eight/.test(r.src));
            // …and the pair with a 7 that is not the wrapper: an earlier file
            // (017, 020, 027) re-applied by hand over 075 put its own body
            // there, which the servers' 7-argument call then runs instead of
            // the 8's — 020's absolute floor, say (first review pass, run-it).
            const hyStale7 = hy8 && hy.some((r) => r.nargs === 7 && !/ob1:seven-calls-eight/.test(r.src));
            const mtKeep = mt.some((r) => r.nargs === 7) ? 7 : 6;
            const extra = [...mt.filter((r) => r.nargs !== mtKeep), ...hy.filter((r) => r.nargs !== 7 && r.nargs !== 8)].map((r) => r.sig);
            // 075 refuses without 074, so a brain needing both is told both,
            // in order (second review pass: 075 alone was named, and refused).
            const then075 = mt020Only ? "Apply db/migrations/074_min_trust.sql, then 075_min_trust_hybrid.sql and 077_references_settled.sql." : APPLY_075;
            const behind = [
              ...(mt020Only ? ["match_thoughts' is 020's, from before migration 074"] : []),
              ...(hy8 ? [] : ["search_thoughts_hybrid has no 8-argument min_trust form, from before migration 075"]),
              ...(hyStale7 ? ["search_thoughts_hybrid's 7-argument form is not 075's — an earlier migration re-applied by hand over it — so the servers' call runs that body, not the 8-argument form's"] : []),
            ];
            if (mtNew && hyWrapperAlone && extra.length === 0) {
              add("search signatures", "fail",
                  `${hy[0].sig} is 075's 7-argument search_thoughts_hybrid, which calls its 8-argument form, and that form is missing — dropped by hand? — so every search would fail`,
                  `${then075} It re-creates the 8-argument form beside the 7.`);
            } else if (mtNew && hyNew && extra.length === 0 && behind.length) {
              add("search signatures", "warn", `${mt[0].sig} and ${hy[0].sig}: the forms the servers call since migration 020, one of each — but ${behind.join("; and ")}: every search answers, and min_trust (SMD-1724) ${mt020Only ? "is not on this brain" : hy8 ? "is on the 8-argument form alone" : "does not reach the hybrid the search tools read"}`,
                  mt020Only && hy8 && !hyStale7 ? APPLY_074 : then075);
            } else if (mtNew && hyNew && extra.length === 0) {
              add("search signatures", "ok", `${mt[0].sig} and ${hy[0].sig}: the forms the servers call since migrations 020 and 074, one of each, with min_trust's 8-argument hybrid beside them (075)`);
            } else if (mtNew && !hyNew && hy8 && extra.length === 0) {
              add("search signatures", "fail",
                  `${hy.map((r) => r.sig).join(", ")}: the 7-argument search_thoughts_hybrid the servers call is missing beside 075's 8-argument form — dropped by hand? — so every search would fail`,
                  `${then075} Its CREATE OR REPLACE puts the 7-argument form back, calling the 8.`);
            } else if (mtNew && hyNew) {
              add("search signatures", "fail",
                  `beside the forms the servers call there ${extra.length === 1 ? "is an earlier one" : `are ${extra.length} earlier ones`}: ${extra.join(", ")} — an earlier migration re-applied by hand over 020 or 074 — so every call that sends fewer arguments than the form it stands beside, which is every PostgREST caller by name, every hand-written SELECT and the servers' six-argument match_thoughts call, fails with "function is not unique"`,
                  `Drop the earlier form, as 020 and 074 do: ${extra.map((sig) => `DROP FUNCTION ${sig};`).join(" ")}`);
            } else {
              const old = [...(mtNew ? [] : mt), ...(hyNew ? [] : hy.filter((r) => r.nargs !== 8))].map((r) => r.sig);
              add("search signatures", "fail",
                  `${old.join(" and ")} ${old.length === 1 ? "is the form" : "are the forms"} from before migration 020; the server sends recency_weight and half_life_days, which only 020's forms take — so every search would fail`,
                  APPLY_020);
            }
          }
        } catch (e) {
          add("search signatures", "warn", `could not verify: ${(e as Error).message}`, "The catalog read behind this check needs SELECT on pg_proc.");
        }

        /**
         * Migrations 021 and 032 changed update_thought's signature the same
         * way — a defaulted parameter added (021 the model beside the vector,
         * 032 the provenance envelope), the earlier form dropped — and both
         * stores send all nine. The same two states break every edit and
         * neither shows in a presence check: the function predates 032 (the
         * call has no function to resolve to), or an old form was re-created
         * BESIDE 032's by a hand re-apply of 009/013/018/021 (032's answers
         * the server; every call with fewer arguments — a PostgREST caller by
         * name from before this change, hand-written SQL, community
         * integrations, reembed.ts's positional eight — is "function is not
         * unique").
         */
        try {
          const { UPDATE_THOUGHT_SIGNATURE } = await import("../db/plan-config.mjs");
          // The shipped arity, read from the signature the stores call rather
          // than spelled here — the next defaulted parameter moves one constant
          // (fifth review pass); the form one short of it is the one the
          // migration before the current one left.
          const ARITY = UPDATE_THOUGHT_SIGNATURE.split(",").length;
          const ut = (await sql`
            SELECT p.pronargs AS nargs, p.oid::regprocedure::text AS sig, p.prosrc AS src
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname = 'update_thought' AND n.nspname = 'public'
            ORDER BY (p.pronargs = ${ARITY}) DESC, p.oid`) as ProcRow[];
          // 046 (SMD-1730) gave update_thought a tenth argument, the write
          // event, by dropping the 9-argument form — 032's mechanism, one form
          // later; what a 9-argument form alone means under THIS server is
          // said with the 10-argument case below.
          const current = ut.filter((r) => Number(r.nargs) === ARITY);
          const extra = ut.filter((r) => Number(r.nargs) !== ARITY).map((r) => r.sig);
          // 061 (SMD-1731) gave update_thought an eleventh argument, the
          // lineage envelope, by dropping the 10-argument form — 046's
          // mechanism, one form later. A 10-argument form ALONE is a brain at
          // 060, a 9-argument form alone a brain at 044 — and under THIS
          // server both are the pre-032 case, not 046's warning: the store
          // sends eleven positional arguments, which only 061's form takes, so
          // every edit fails there ("function does not exist"), as it did for
          // p_provenance before 032. A FAIL naming 061, whose DROP chain reaches both (cold
          // read, third review pass of SMD-1731: the arms said "every edit
          // resolves", true when the servers sent ten by name).
          const tenAlone = ut.length === 1 && Number(ut[0].nargs) === ARITY - 1;
          const nineAlone = ut.length === 1 && Number(ut[0].nargs) === ARITY - 2;
          if (!ut.length) {
            add("edit signature", "fail", "update_thought is missing — the update_thought tool and db/reembed.ts call it", ledgerRemedy("046", APPLY_046));
          } else if (current.length && extra.length === 0 && !/ob1:capture-appends-then-projects/.test(current[0].src)) {
            // 060's sentinel (SMD-2116): the body appends the edit as an event
            // and projects the row from it. An 11-argument body without it is
            // a hand edit of 061's body, since 061 carries 060's.
            add("edit signature", "warn",
                `${current[0].sig}: the form the servers and reembed.ts call since migration 061, alone, but its body is not 060's (edited by hand?): the row is written first and the trigger derives the event after it — the log describes the edit, it does not decide it (SMD-1997, step 2)`,
                writersRemedy(APPLY_073));
          } else if (current.length && extra.length === 0 && !/ob1:write-stamps-trust/.test(current[0].src)) {
            // 073's sentinel (SMD-1724): the body folds the patch's trust into
            // the event and stamps a new text with it. An 11-argument body
            // without it is 061's re-applied by hand, or a hand edit.
            add("edit signature", "warn",
                `${current[0].sig}: the form the servers and reembed.ts call since migration 061, alone, but its body is from before migration 073 (061 re-applied by hand?): the trust an edit declares never reaches the row, and a patch's metadata.trust above the key is dropped without being filed (SMD-1724)`,
                writersRemedy(APPLY_073));
          } else if (current.length && extra.length === 0) {
            add("edit signature", "ok", `${current[0].sig}: the form the servers and reembed.ts call since migration 061 (${UPDATE_THOUGHT_SIGNATURE}), alone, with 073's body (which 088, 099 and 148 carry) — the edit appended as an event first, the row projected from it (060), the windows' and the tags' lineage recorded with it (061), the declared trust stamped on a new text (073)`);
          } else if (current.length) {
            add("edit signature", "fail",
                `beside the form the servers call there ${extra.length === 1 ? "is an earlier one" : `are ${extra.length} earlier ones`}: ${extra.join(", ")} — an earlier migration re-applied by hand over 061 — so every call that sends fewer than eleven arguments to update_thought, which is every PostgREST caller by name, every hand-written SELECT and db/reembed.ts's positional call, fails with "function is not unique"`,
                `Drop the earlier form, as 046, 060 and 061 do: ${extra.map((sig) => `DROP FUNCTION ${sig};`).join(" ")}`);
          } else if (tenAlone || nineAlone) {
            add("edit signature", "fail",
                `${ut[0].sig} is the form from before migration ${tenAlone ? "061 (046's, which 060 kept)" : "046"}; the servers send p_lineage (the windows' and the tags' recipes), which only 061's form takes — so every edit would fail, and db/reembed.ts, which resolves the body by ${UPDATE_THOUGHT_SIGNATURE}, refuses to run`,
                writersRemedy(`${APPLY_073} Its DROP chain reaches every older form and leaves the one the servers call.`, "Re-applied, 073's DROP chain (061's, carried) reaches every older form and leaves the one the servers call."));
          } else if (ut.some((r) => Number(r.nargs) === ARITY - 1) || ut.some((r) => Number(r.nargs) === ARITY - 2)) {
            // A 10- or 9-argument form among the leftovers and no 11: 046 or
            // 032 re-applied would drop the older forms and leave its own to be
            // named on the next start; 061's chain reaches all four (second
            // review pass of SMD-1730, one form later).
            add("edit signature", "fail",
                `${extra.join(" and ")} are forms from before migration 061 with none the servers call — every call with fewer than eleven arguments is "function is not unique"`,
                writersRemedy(`${APPLY_073} Its DROP chain reaches the 10-, 9-, 8- and 7-argument forms and leaves the one form.`, "Re-applied, 073's DROP chain (061's, carried) reaches the 10-, 9-, 8- and 7-argument forms and leaves the one form."));
          } else {
            // 061 is the remedy here too: its DROP chain reaches the 8- and
            // 7-argument forms and leaves the one form the servers call, where
            // 032's or 046's would leave its own form to be named on the next
            // start (run-it, third review pass of SMD-1730).
            add("edit signature", "fail",
                `${extra.join(" and ")} ${extra.length === 1 ? "is the form" : "are the forms"} from before migration 032; the server sends p_provenance, which only 032's form and its successors take — so every edit would fail, and db/reembed.ts refuses to run`,
                writersRemedy(`${APPLY_073} Its DROP chain reaches every older form and leaves the one the servers call.`, "Re-applied, 073's DROP chain (061's, carried) reaches every older form and leaves the one the servers call."));
          }
        } catch (e) {
          add("edit signature", "warn", `could not verify: ${(e as Error).message}`, "The catalog read behind this check needs SELECT on pg_proc.");
        }

        /**
         * Migration 042 changed delete_thought the way 021 and 032 changed
         * update_thought: a defaulted third parameter (p_detach), the
         * two-argument form dropped, the store sending all three. The same
         * two states break every delete and neither shows in a presence
         * check: the function predates 042 (the call has no function to
         * resolve to — a server deployed ahead of the migration fails at the
         * first user delete, not at start), or the two-argument form was
         * re-created BESIDE 042's by a hand re-apply of 009 or 036 (every
         * two-argument caller — the vendored servers' rpc by name, hand SQL —
         * is "function is not unique").
         */
        try {
          const dt = (await sql`
            SELECT p.pronargs AS nargs, p.oid::regprocedure::text AS sig, p.prosrc AS src
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname = 'delete_thought' AND n.nspname = 'public'
            ORDER BY (p.pronargs = 3) DESC, p.oid`) as ProcRow[];
          const current = dt.filter((r) => Number(r.nargs) === 3);
          const extra = dt.filter((r) => Number(r.nargs) !== 3).map((r) => r.sig);
          // 042's file alone puts 042's body back over 060's (SMD-2116): the
          // remedies that name it name 060 after it.
          const THEN_060_DELETE = " Then apply db/migrations/060_append_then_project.sql — it last defines delete_thought (the tombstone appended first, the row projected away).";
          if (!dt.length) {
            add("delete signature", "fail", "delete_thought is missing — the delete_thought tool calls it", ledgerRemedy("042", `${APPLY_042}${THEN_060_DELETE}`));
          } else if (current.length && extra.length === 0 && !/ob1:capture-appends-then-projects/.test(current[0].src)) {
            add("delete signature", "warn",
                `${current[0].sig}: the form the servers call since migration 042, alone, but its body is from before migration 060 (migration 060 not yet applied, or 042 re-applied by hand): the row is deleted first and the trigger derives the tombstone after it — the log describes the delete, it does not decide it (SMD-1997, step 2)`,
                ledgerRemedy("060", APPLY_060));
          } else if (current.length && extra.length === 0) {
            add("delete signature", "ok", `${current[0].sig}: the form the servers call since migration 042, alone, with 060's body — the tombstone appended first, the row projected away`);
          } else if (current.length) {
            add("delete signature", "fail",
                `beside the form the servers call there ${extra.length === 1 ? "is an earlier one" : `are ${extra.length} earlier ones`}: ${extra.join(", ")} — 009 or 036 re-applied by hand over 042 — so every call that sends two arguments to delete_thought, which is every PostgREST caller by name from before this change and every hand-written SELECT, fails with "function is not unique"`,
                `Drop the earlier form, as 042 and 060 do: ${extra.map((sig) => `DROP FUNCTION ${sig};`).join(" ")}`);
          } else {
            add("delete signature", "fail",
                `${extra.join(" and ")} ${extra.length === 1 ? "is the form" : "are the forms"} from before migration 042; the server sends p_detach, which only 042's form takes — so every delete would fail`,
                ledgerRemedy("042", `${APPLY_042}${THEN_060_DELETE}`));
          }
        } catch (e) {
          add("delete signature", "warn", `could not verify: ${(e as Error).message}`, "The catalog read behind this check needs SELECT on pg_proc.");
        }

        /**
         * Every lock-order argument in Daemonic Brain — 018's fingerprint lock,
         * 033's one order for the writers, 036's delete, 042's citation guard
         * — holds under READ COMMITTED, Postgres's default: a writer that
         * waits on a row lock re-reads the row the lock won. A connection whose
         * default is REPEATABLE READ or SERIALIZABLE (a role or database
         * setting, a pooler) reads its transaction's snapshot instead, and
         * 042's guard then cannot see a citation committed after that
         * snapshot — its source goes from under it. Before 068 a warning, not a
         * refusal: the server still worked, the guarantees named did not (third
         * review pass, SMD-1712).
         */
        // Since 068 REPEATABLE READ is more than a lost guarantee: the node_state
        // projection's triggers refuse, under it, every write that moves a
        // ticket's key, status or watermark or a supersedes pointer — captures
        // naming supersedes, and deletes of ticket rows or of any superseded
        // thought (the cascade nulling pointers to it), among them — so it
        // fails, and the image's entrypoint does not start the server;
        // SERIALIZABLE keeps the projection exact only if every ticket writer
        // is serializable (SMD-2256, second review pass). Since 071 its gate
        // refuses, under it, a write of a source row and a status move between
        // a known and an unknown status_type too (SMD-2267). The fix names where
        // the setting comes from (third review pass: a role-in-database or a
        // connection-string setting outranks the ALTER ROLE it used to name).
        try {
          const [{ level, projection, gate, relink, source, db }] = (await sql`SELECT current_setting('default_transaction_isolation') AS level,
                                                            to_regprocedure('public.ob1_node_projection_sync()') IS NOT NULL AS projection,
                                                            to_regprocedure('public.ob1_source_gate_status()') IS NOT NULL AS gate,
                                                            to_regprocedure('public.thread_relink(text, boolean)') IS NOT NULL AS relink,
                                                            (SELECT source FROM pg_settings WHERE name = 'default_transaction_isolation') AS source,
                                                            quote_ident(current_database()) AS db`) as { level: string; projection: boolean; gate: boolean; relink: boolean; source: string; db: string }[];
          // Since 120 a subject's writer is READ COMMITTED alone: thread_relink refuses any other at the commit.
          const refusedSubjects = relink ? `; and 120's thread_relink refuses ${level}, so every subject written or closed is refused at its commit (the extraction pass records none, the subject sweep's runs fail)` : "";
          const fixIsolation = source === "database" ? `Set it back where it was changed, on the database: ALTER DATABASE ${db} SET default_transaction_isolation = 'read committed';`
            : source === "database user" ? `Set it back where it was changed, on this role in this database: ALTER ROLE ${ident} IN DATABASE ${db} SET default_transaction_isolation = 'read committed';`
            : source === "user" ? `Set it back where it was changed, on the role: ALTER ROLE ${ident} SET default_transaction_isolation = 'read committed';`
            : source === "client" ? "It comes from the connection: remove default_transaction_isolation from the connection string's options (or the pooler's startup parameters)."
            : source === "configuration file" ? "It comes from the server's configuration: set default_transaction_isolation = 'read committed' in postgresql.conf (or ALTER SYSTEM) and reload."
            : `Set the connection's default back: ALTER ROLE ${ident} SET default_transaction_isolation = 'read committed'; (or at the database or pooler where it was changed — pg_settings says the source is ${source}).`;
          if (/^read (committed|uncommitted)$/i.test(level)) {
            add("transaction isolation", "ok", `default_transaction_isolation is ${level} — the level the writers' lock order (018/033/036) and the citation guard (042) are argued under`);
          } else if (projection && /^repeatable read$/i.test(level)) {
            add("transaction isolation", "fail",
                `default_transaction_isolation is ${level}: migration 068's node_state projection refuses, under it, every write that moves a ticket's key, status or watermark or a supersedes pointer (captures naming supersedes, and deletes of ticket rows or of any superseded thought, included)${gate ? ", and 071's gate every insert of a source row or move of one to another thought or system, and every status move between a known and an unknown status_type" : ""}${refusedSubjects} — and the writers' lock order (018/033/036) and the citation guard (042) are argued under read committed`,
                fixIsolation);
          } else {
            add("transaction isolation", "warn",
                `default_transaction_isolation is ${level}: the writers' lock order (018/033/036) and the citation guard (042) are argued under read committed — under ${level} a transaction reads its own snapshot, so a citation committed after it began is invisible to a delete of its source${projection ? `; and 068's node_state projection stays exact only if every writer of ticket rows is serializable${gate ? ", and 071's gate only if every writer of source rows and statuses is" : ""}` : ""}${refusedSubjects}`,
                fixIsolation);
          }
        } catch (e) {
          add("transaction isolation", "warn", `could not verify: ${(e as Error).message}`);
        }

        try {
          const { versionAtLeast } = await import("../db/config.mjs");
          const { HNSW_BOUNDS, HNSW_SEEDS, HNSW_SEED_MAX_SCAN_TUPLES, HNSW_SEED_SCAN_MEM_MULTIPLIER, BOUNDS_IN_FORCE_SQL } = await import("../db/plan-config.mjs");
          if (catalog instanceof Error) throw catalog;
          const mt = catalog.mt;
          // The body's semantics are declared by a sentinel comment in the body
          // itself, `ob1:filter-inside-scan`, which 014 carries and any successor
          // that keeps the in-scan filter must carry forward. In prosrc, not in
          // COMMENT ON FUNCTION: a replace rewrites the source but preserves
          // the OID that pg_description is keyed on, so a marker there survived
          // a successor that forgot its own COMMENT (eighth review pass). And
          // because a sentinel is still a claim, the behaviour it stands for is
          // probed too when there is a row to probe with: 014 treats a NULL
          // filter as unfiltered; every earlier body returned nothing for it.
          const sentinel = /ob1:filter-inside-scan/.test(String(mt[0]?.src ?? ""));
          let probed: boolean | null = null;
          if (mt.length) {
            try {
              const probe = new Array(embDim).fill(0);
              probe[0] = 1;
              const vec = `[${probe.join(",")}]`;
              const any = await sql`SELECT count(*)::int AS c FROM match_thoughts(${vec}::vector, -1.0, 1, ${{}}::jsonb)`;
              if (Number(any[0]?.c ?? 0) > 0) {
                const nul = await sql`SELECT count(*)::int AS c FROM match_thoughts(${vec}::vector, -1.0, 1, NULL::jsonb)`;
                probed = Number(nul[0]?.c ?? 0) > 0;
              }
            } catch {
              probed = null; // a call that fails proves nothing about the body
            }
          }
          // The sentinel and the probe answer different questions: the sentinel
          // is the successor's declaration that the filter sits inside the
          // scan; the probe checks one behaviour of 014's body (NULL is
          // unfiltered) that a successor may legitimately change. A sentinel
          // with a failed probe therefore gets its own verdict below, not the
          // pre-014 remedy — which would re-run 014 over the successor.
          const bodyIs014 = sentinel;
          const probeDisagrees = sentinel && probed === false;
          const cfgText = String(mt[0]?.cfg ?? "");
          const declared = /(^|,)hnsw\.iterative_scan=(relaxed_order|strict_order)(,|$)/.exec(cfgText)?.[2];
          const inherited = String((await sql`SELECT current_setting('hnsw.iterative_scan', true) AS v`)[0]?.v ?? "off");
          const inForce = declared ?? (inherited === "relaxed_order" || inherited === "strict_order" ? inherited : undefined);
          const pgv = await sql`
            SELECT e.extversion, a.default_version
            FROM pg_extension e LEFT JOIN pg_available_extensions a ON a.name = e.extname
            WHERE e.extname = 'vector'`;
          const installed = pgv.length ? String(pgv[0].extversion) : null;
          const available = pgv.length && pgv[0].default_version != null ? String(pgv[0].default_version) : null;
          const installedOld = installed !== null && !versionAtLeast(installed, 0, 8);
          const libraryNew = available !== null && versionAtLeast(available, 0, 8);
          const ledgerHas014 = catalog.ledger.has("014");
          const bounds = Object.fromEntries(
            (await sql.unsafe(BOUNDS_IN_FORCE_SQL)).map((r: { name: string; value: string | null }) => [r.name, r.value])
          ) as Record<string, string | null>;
          const boundsText = `walk bounded at ${bounds["hnsw.max_scan_tuples"] ?? "default"} tuples, memory x${bounds["hnsw.scan_mem_multiplier"] ?? "default"}`;
          // Whether the bounds are SET for THIS connection — from anywhere it
          // resolves them: ALTER DATABASE, ALTER ROLE on the server's role,
          // ALTER SYSTEM, a parameter group — not whether they are large, and
          // not merely whether a database-level row exists. An operator who
          // lowered one on purpose is tuning; one who set it on the role
          // because the platform refuses ALTER DATABASE has set it for the
          // role that matters here. (The migrator asks a different question —
          // set for EVERY role — and so does not count a role-level value.)
          // pg_settings.source is 'default' only when nothing has. The probe
          // above loaded pgvector, so hnsw.* rows are present; if the probe did
          // not run, load it here.
          await sql`SELECT '[1]'::vector`;
          // sql.array, not a bare `${HNSW_BOUNDS}`: Bun sends a bare array as
          // comma-joined text and Postgres rejects it (eleventh review pass).
          const srcRows = await sql`
            SELECT name, source FROM pg_settings WHERE name = ANY(${sql.array(HNSW_BOUNDS, "TEXT")})`;
          const boundsUnset = srcRows.length < HNSW_BOUNDS.length || srcRows.some((r: { source: string }) => r.source === "default");
          const seedBounds =
            `Run as the database owner, in one session: SELECT '[1]'::vector; ${Object.entries(HNSW_SEEDS).map(([n, v]) => `ALTER DATABASE <db> SET ${n} = ${v};`).join(" ")}  then restart the servers (the MCP server and the REST core) so their pools reconnect.`;
          const putBack =
            `Put it back: SELECT '[1]'::vector; ALTER FUNCTION ${mt[0]?.sig ?? "match_thoughts"} SET hnsw.iterative_scan = relaxed_order;  — a redefinition that dropped this clause dropped 019's, 040's and 041's too (the candidate scan check below says) — and carry them into the migration that redefined it.`;
          const staleRecord = installedOld && libraryNew;

          if (mt.length === 0) {
            add("filtered search", "warn", "match_thoughts is not defined, so nothing here can be checked", "Apply the migrations.");
          } else if (probeDisagrees) {
            add("filtered search", "warn",
                `match_thoughts declares the in-scan filter (sentinel present) but returned nothing for a NULL filter, which 014's body treats as unfiltered — a later redefinition changed NULL handling. Not a recall defect by itself; verify the redefinition was intended${inForce ? "" : ", and note no iterative scan is in force for it"}`,
                "If the redefinition is deliberate, no action; if not, compare the installed body with db/migrations/014_filtered_match_thoughts.sql.");
          } else if (bodyIs014 && inForce) {
            const source = declared ? "its own SET clause" : "hnsw.iterative_scan inherited from the database or role";
            if (boundsUnset) {
              add("filtered search", "warn",
                  `match_thoughts scans iteratively under a metadata filter (${inForce}, via ${source}) but the walk's bounds are at pgvector's defaults, set nowhere this connection resolves them from (${boundsText}; 014 seeds ${HNSW_SEED_MAX_SCAN_TUPLES} tuples, memory x${HNSW_SEED_SCAN_MEM_MULTIPLIER}) — on a large table a broad filter's walk returns short. 014's DO block could not seed them: a non-owner role, a ledger recording 014 unrun, or a platform refusing ALTER DATABASE`,
                  seedBounds);
            } else if (staleRecord) {
              add("filtered search", "warn",
                  `match_thoughts scans iteratively under a metadata filter (${inForce}, via ${source}; ${boundsText}) and works, but pg_extension records pgvector ${installed} while the server's library is ${available} — the extension was never updated after a binary upgrade`,
                  "ALTER EXTENSION vector UPDATE;  (advisable, not required for 014 — it keeps the catalog honest for the next migration that checks it)");
            } else {
              add("filtered search", "ok",
                  `match_thoughts scans iteratively under a metadata filter (${inForce}, via ${source}; ${boundsText}; pgvector ${installed ?? "unknown"})`);
            }
          } else if (bodyIs014) {
            add("filtered search", "warn",
                `match_thoughts has 014's body but no iterative scan in force${ledgerHas014 ? " although migration 014 is recorded as applied" : ""} — a later redefinition dropped its SET clause — so ${EXPOSURE}`,
                putBack);
          } else if (installedOld && !libraryNew) {
            add("filtered search", "warn",
                `pgvector ${installed} predates iterative HNSW scans, so migration 014 cannot apply and ${EXPOSURE} — near zero for a filter matching under 1% of the corpus`,
                `Upgrade the server's pgvector to 0.8.0 or later (deploy/compose.yaml pins 0.8.6), then ${ledgerHas014 ? `re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — since a plain run skips a recorded file` : "apply db/migrations/014_filtered_match_thoughts.sql"}.`);
          } else {
            // The body predates 014. Say what IS on the function accurately: a
            // SET clause an operator added by hand is present and useless here.
            // Recorded without 014's body in place has two causes and the ledger
            // cannot tell them apart: a body put there from outside the
            // migrations (the guide's 007, re-applied by hand), or a later
            // redefinition. Name both (eleventh review pass).
            const dropped = ledgerHas014
              ? " although migration 014 is recorded as applied — a body put there from outside the migrations, or a later redefinition, replaced its body"
              : " — migration 014 is not applied";
            const setting = declared
              ? `carries hnsw.iterative_scan=${declared} as a SET clause, which cannot help this body, whose LIMIT sits before the filter`
              : inForce
                ? `inherits hnsw.iterative_scan=${inForce} from the database or role, which cannot help this body, whose LIMIT sits before the filter`
                : "does not carry hnsw.iterative_scan";
            const stale = staleRecord ? `; pg_extension records pgvector ${installed} while the server's library is ${available}, so run ALTER EXTENSION vector UPDATE first` : "";
            add("filtered search", "warn",
                `match_thoughts ${setting}, and its body predates 014${dropped}${stale} — so ${EXPOSURE}`,
                ledgerHas014
                  ? `Re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — which restores the last definer's body (a plain run skips a recorded file), or carry the SET clause into the migration that redefined match_thoughts.`
                  : APPLY_014);
          }
        } catch (e) {
          add("filtered search", "warn", `could not verify: ${(e as Error).message}`,
              "The catalog reads behind this check need SELECT on pg_proc, pg_extension and pg_available_extensions.");
        }

        /**
         * SMD-1499: the server sized for the table. `vector index memory`
         * warns (a managed platform may not let the operator change the
         * setting) when the valid HNSW indexes over thoughts and
         * thought_chunks outgrow shared_buffers — found by access method, so
         * 039's halfvec swap and any later rename read alike; an INVALID
         * index the planner ignores is not counted. Nor is a staging index
         * built by hand that 039 is about to adopt, in the state it adopts
         * from — db/plan-config.mjs's residentIndexes has the rule — and the
         * row says what it left out (SMD-2871). `filter bitmap memory` is
         * information only, until SMD-1464 settles the plan mode the expensive
         * bitmap depends on. db/plan-config.mjs's memorySizing holds the
         * arithmetic and memoryRows the wording.
         */
        try {
          const { memorySizing, memoryRows, residentIndexes } = await import("../db/plan-config.mjs");
          const indexes = (await sql`
            SELECT c.relname AS name, t.relname AS "table", pg_relation_size(i.indexrelid)::bigint AS bytes, pg_get_indexdef(i.indexrelid) AS def
              FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_am a ON a.oid = c.relam
             WHERE a.amname = 'hnsw' AND i.indisvalid AND i.indrelid IN (to_regclass('thoughts'), to_regclass('thought_chunks'))`)
            .map((r: { name: string; table: string; bytes: string | number; def: string }) => ({ name: String(r.name), table: String(r.table), bytes: Number(r.bytes), def: String(r.def) }));
          const [m] = await sql`
            SELECT
              (SELECT atttypmod FROM pg_attribute WHERE attrelid = to_regclass('thoughts') AND attname = 'embedding' AND NOT attisdropped)::int AS dim,
              COALESCE(pg_relation_size(to_regclass('thoughts'), 'main'), 0)::bigint AS heap,
              current_setting('block_size')::int AS block,
              pg_size_bytes(current_setting('shared_buffers'))::bigint AS shared,
              pg_size_bytes(current_setting('work_mem'))::bigint AS work,
              to_regclass('thoughts') IS NOT NULL AS found`;
          if (!m.found) {
            // Sizes of nothing would read as fitting; say so instead.
            const why = "thoughts does not resolve on this connection (the schema row says why), so there is nothing to size";
            add("vector index memory", "skip", why);
            add("filter bitmap memory", "skip", why);
          } else {
            // Whether the body walks the vector column (before 039) or the
            // cast decides which of a pair is walked; unread, nothing is left out.
            const bodyCasts = catalog instanceof Error || !catalog.mt.length ? null : WALK_ORDERS_BY_CAST.test(catalog.mt[0].src);
            const s = memorySizing({
              ...residentIndexes({ indexes, dim: Number(m.dim), bodyCasts }),
              sharedBuffersBytes: Number(m.shared),
              heapBytes: Number(m.heap),
              blockSize: Number(m.block),
              workMemBytes: Number(m.work),
            });
            // The rows' wording is memoryRows', where test-schema holds every
            // branch. The pairs are read only for a staging index left out —
            // the one state its remedy has steps — and a failed read costs the
            // steps, never the size (review pass 2).
            let plan: ReturnType<typeof plan039> | undefined;
            if (s.resident.stagedCount > 0) {
              try { plan = plan039(await readPairs()); } catch { /* the steps go; the size stays */ }
            }
            for (const row of memoryRows(s, { ledger: ledger039(), plan })) add(row.name, row.status, row.detail, row.fix);
          }
        } catch (e) {
          // Both rows, so each direct check still prints exactly one.
          const why = `could not verify: ${(e as Error).message}`;
          const reads = "The reads behind these checks are pg_relation_size on thoughts, thought_chunks and their indexes, pg_index, pg_class, pg_am and pg_attribute, and the shared_buffers and work_mem settings.";
          add("vector index memory", "warn", why, reads);
          add("filter bitmap memory", "warn", why, reads);
        }

        /**
         * Migration 019: `SET enable_seqscan = off` on match_thoughts. At the
         * shipped width a vector is TOASTed and the planner's seq-scan estimate
         * never counts the detoast reads, so on brains up to some tens of
         * thousands of thoughts it chose a sequential scan of the chunk table
         * on every search and of both tables above the default count — five to
         * twenty times the buffers the index reads (019's header has the
         * table). The clause lives on the function and CREATE OR REPLACE drops
         * it silently, exactly as 014's does, so it is checked the same way and
         * by the same rule: the catalog says what the deployed function carries
         * (CI proves the plan; db/test-live.ts [5c]). The two row estimates 019
         * declares — match_thoughts ROWS 10, search_thoughts_keyword ROWS 25 —
         * are read beside it, since the same kind of redefinition resets each.
         * So is 040's `SET jit = off` (SMD-1624): without it a planner path an
         * operator disables at any level — enable_tidscan, enable_nestloop,
         * hashagg with sort — adds disable_cost to the gate's sample on
         * PostgreSQL 14–17 and the executor JIT-compiles it on every filtered
         * call, ~50 ms, with the plan, the rows and the ledger unchanged (040's
         * header has the table; 18 counts disabled nodes instead, and there
         * the clause guards the generic plan's flat estimate). And 041's two
         * pins (SMD-1677, SMD-1703): without `enable_nestloop = on` an
         * operator's `enable_nestloop = off` reaches every join in the call —
         * merge and hash joins over the whole table, 1.3–2.2 s a call at a
         * million rows, the unfiltered call included, the walk's rows changed;
         * without `enable_tidscan = on` PostgreSQL 18 under `enable_tidscan =
         * off` gives the gate's probe no TID Range path and scans the whole
         * heap eight times a call (041's header has the tables). A WARNING:
         * every search still answers, at the seq scan's, the compiler's or
         * the whole-table join's cost.
         */
        try {
          if (catalog instanceof Error) throw catalog;
          const { mt, kwRows, kwSig, ledger } = catalog;
          if (!mt.length) {
            add("candidate scan", "skip", "not checked — match_thoughts is not defined (filtered search says so)");
          } else {
            const seqOff = mt[0].settings["enable_seqscan"] === "off";
            const jitOff = mt[0].settings["jit"] === "off";
            // Each pin read on its own, so the warning names the one that is
            // missing — after the header's escape (`ALTER FUNCTION … RESET
            // enable_nestloop`) one is, and "both" would be false (review pass 1).
            const nestloopOn = mt[0].settings["enable_nestloop"] === "on";
            const tidscanOn = mt[0].settings["enable_tidscan"] === "on";
            const pinned = nestloopOn && tidscanOn;
            const rows = mt[0].rows;
            const kwOff = kwRows !== null && kwRows !== 25;
            const ledgerHas019 = ledger.has("019");
            const ledgerHas040 = ledger.has("040");
            const ledgerHas041 = ledger.has("041");
            // 074 last defines match_thoughts AND search_thoughts_keyword
            // (SMD-1724), each with its clauses and estimate: its file is the
            // remedy for both while the ledger does not record it.
            const ledgerHas074 = ledger.has("074");
            // Whether THIS server would compile at all: Supabase's images are
            // built without LLVM JIT and its upgrades set jit = off, so there a
            // missing clause costs nothing today and the warning says so.
            const [{ jitOn }] = await sql`SELECT pg_jit_available() AND current_setting('jit') = 'on' AS "jitOn"`;
            const today = jitOn ? "" : " (not on this server today: it has no JIT, or its own jit is off — Supabase ships both; the clause is for a server that compiles)";
            const missing019 = !seqOff || rows !== 10 || kwOff;
            const mtMissing = !seqOff || rows !== 10 || !jitOff || !pinned;
            // match_thoughts' five clauses and both row estimates are restored
            // by their LAST definer, 074, which defines search_thoughts_keyword
            // too (SMD-1724) — never by 019's file, whose CREATE is the forms
            // 020 and 074 dropped and would put a second overload beside each
            // shipped one (review pass 2 of SMD-1624) — named while the ledger
            // does not record 074, ALTERed once it does (a plain run skips a
            // recorded file).
            const mtAlter = mtMissing ? `ALTER FUNCTION ${mt[0].sig}${seqOff ? "" : " SET enable_seqscan = off"}${jitOff ? "" : " SET jit = off"}${nestloopOn ? "" : " SET enable_nestloop = on"}${tidscanOn ? "" : " SET enable_tidscan = on"}${rows !== 10 ? " ROWS 10" : ""};` : "";
            const kwAlter = kwOff ? `ALTER FUNCTION ${kwSig ?? "search_thoughts_keyword(text, int, int, jsonb, text)"} ROWS 25;` : "";
            const remedy = (mtMissing || kwOff) && !ledgerHas074
              ? `Apply db/migrations/074_min_trust.sql${!seqOff || rows !== 10 || kwOff ? " — the last definer of match_thoughts and search_thoughts_keyword, which carries 019's clauses and both estimates with its own (019's file alone would re-create the forms 020 and 074 dropped)" : ""}.`
              : `Put it back — after any re-apply of a migration body, since CREATE OR REPLACE resets these: SELECT '[1]'::vector; ${[mtAlter, kwAlter].filter(Boolean).join(" ")}  and carry them into the migration that redefined the function.`;
            const estimates = [
              ...(rows !== 10 ? [`match_thoughts' row estimate is ${rows} rather than 10`] : []),
              ...(kwOff ? [`search_thoughts_keyword's row estimate is ${kwRows} rather than 25`] : []),
            ];
            const jitNote = jitOff
              ? ""
              : `; and it does not carry jit = off${ledgerHas040 ? " although migration 040 is recorded as applied — a later redefinition dropped its SET clause" : " — migration 040 is not applied"}, so a planner path disabled at any level (enable_tidscan, enable_nestloop, hashagg with sort) JIT-compiles the gate's sample on every filtered call, ~50 ms, on PostgreSQL 14–17 (on 18 the clause guards the generic plan's flat estimate; 040's header has the table)${today}`;
            const missingPins = [...(nestloopOn ? [] : ["enable_nestloop = on"]), ...(tidscanOn ? [] : ["enable_tidscan = on"])].join(" and ");
            // One pin gone of two can only be a RESET — a redefinition drops both —
            // so that sentence leads with it (review pass 2, cut for space).
            const pinLedger = ledgerHas041
              ? (nestloopOn || tidscanOn
                ? " although migration 041 is recorded as applied — an ALTER FUNCTION … RESET took it off (a redefinition would have dropped both)"
                : " although migration 041 is recorded as applied — a later redefinition dropped them, or an ALTER FUNCTION … RESET took them off")
              : " — migration 041 is not applied";
            const pinWhy = [
              ...(nestloopOn ? [] : ["an operator's enable_nestloop = off at any level reaches every join in the call — the parent lookups and the walk's chunk join become merge and hash joins over the whole table, 1.3–2.2 s a call at a million rows, the unfiltered call included, and the walk's rows change"]),
              ...(tidscanOn ? [] : ["on PostgreSQL 18 enable_tidscan = off leaves the gate's probe no TID Range path, so every filtered call scans the whole heap eight times"]),
            ].join(" — and ") + " (041's header has the tables)";
            const pinNote = pinned ? "" : `; and it does not carry ${missingPins}${pinLedger}, so ${pinWhy}`;
            if (!missing019 && jitOff && pinned) {
              add("candidate scan", "ok", "match_thoughts declares enable_seqscan = off and ROWS 10, search_thoughts_keyword ROWS 25 (019), match_thoughts jit = off (040) and enable_nestloop = on with enable_tidscan = on (041): the candidate scan takes the HNSW indexes at the shipped width, callers plan against real row counts, no statement of the body is JIT-compiled, and the call's joins and the gate's probe keep their paths whatever the session sets");
            } else if (!seqOff) {
              add("candidate scan", "warn",
                  `match_thoughts does not carry enable_seqscan = off${ledgerHas019 ? " although migration 019 is recorded as applied — a later redefinition dropped its SET clause" : " — migration 019 is not applied"}${estimates.length ? `, and ${estimates.join(", and ")}` : ""} — so at the shipped width the planner seq-scans the chunk table on every search and both tables above the default count, on brains up to some tens of thousands of thoughts (019's header has the numbers)${jitNote}${pinNote}`,
                  remedy);
            } else if (estimates.length) {
              add("candidate scan", "warn",
                  `match_thoughts carries enable_seqscan = off but ${estimates.join(", and ")}${ledgerHas019 ? " — a redefinition reset what 019 declared" : " — migration 019 is not applied"}; every query composing the function is planned against that count (017's header records what a 1,000-row estimate cost)${jitNote}${pinNote}`,
                  remedy);
            } else if (!jitOff) {
              add("candidate scan", "warn",
                  `match_thoughts carries enable_seqscan = off and both row estimates hold, but not jit = off${ledgerHas040 ? " although migration 040 is recorded as applied — a later redefinition dropped its SET clause" : " — migration 040 is not applied"}: a planner path disabled at any level (enable_tidscan, enable_nestloop, hashagg with sort) JIT-compiles the gate's sample on every filtered call, ~50 ms, with the plan, the rows and the ledger unchanged, on PostgreSQL 14–17 (on 18 the clause guards the generic plan's flat estimate; 040's header has the table)${today}${pinNote}`,
                  remedy);
            } else {
              add("candidate scan", "warn",
                  `match_thoughts carries enable_seqscan = off, both row estimates hold and jit = off, but not ${missingPins}${pinLedger}: ${pinWhy}`,
                  remedy);
            }
          }
          // Not defined: the check above already said so.
        } catch (e) {
          add("candidate scan", "warn", `could not verify: ${(e as Error).message}`, "The catalog read behind this check needs SELECT on pg_proc.");
        }

        /**
         * Migration 039: match_thoughts' walk branches order by
         * `embedding::halfvec(D)`, and the two HNSW indexes are built over that
         * expression under 001's and 007's names. The planner matches the two
         * structurally, so they are one contract in two halves, and each half
         * can be moved by hand without the other: 037 or 020 re-applied over
         * 039 (a raw-column body over the halfvec index), 001's DDL re-run
         * after a drop (the cast body over a vector index), an interrupted
         * CREATE INDEX CONCURRENTLY left INVALID under the name. Each leaves
         * every unfiltered and broad-filter search a sequential scan of both
         * tables under `enable_seqscan = off` — exact, at 019's cost — and
         * nothing else reads as wrong: proconfig is intact, the ledger
         * records 039. Read from the catalog: the ORDER BY of the body (the
         * statement, not a word a comment could carry) and each index's
         * definition and validity. A WARNING, as 019's: searches answer.
         */
        try {
          if (catalog instanceof Error) throw catalog;
          const { mt, ledger } = catalog;
          if (!mt.length) {
            add("walk index", "skip", "not checked — match_thoughts is not defined (filtered search says so)");
          } else {
            const bodyCasts = WALK_ORDERS_BY_CAST.test(mt[0].src);
            const HALF = /USING hnsw \(\(\(embedding\)::(\w+\.)?halfvec\(\d+\)\) (\w+\.)?halfvec_cosine_ops\)$/;
            const { rows: idx, pairs, dim } = await readPairs();
            const problems: string[] = [];
            for (const r of idx) {
              if (r.def === null) problems.push(`${r.name} does not exist`);
              else if (r.valid === false) problems.push(`${r.name} is INVALID (an interrupted CREATE INDEX CONCURRENTLY), which the planner ignores`);
              else if (HALF.test(r.def) !== bodyCasts) problems.push(`${r.name} is over ${HALF.test(r.def) ? "embedding::halfvec" : /\(embedding vector_cosine_ops\)$/.test(r.def) ? "the vector column" : `another expression (${r.def.replace(/^.*USING /, "")})`}`);
            }
            const ledgerHas039 = ledger.has("039");
            if (!problems.length) {
              add("walk index", "ok", bodyCasts
                ? "match_thoughts orders its walk by embedding::halfvec and both HNSW indexes are over that expression (039)"
                : "match_thoughts orders its walk by the vector column and both HNSW indexes are over it (before 039)");
            } else {
              add("walk index", "warn",
                  `match_thoughts orders its walk by ${bodyCasts ? "embedding::halfvec" : "the vector column"} but ${problems.join("; ")}${ledgerHas039 ? " — although migration 039 is recorded as applied: an earlier definer re-applied by hand, or an index rebuilt by hand" : ""} — the planner has no index path for the walk, so every unfiltered and broad-filter search sequentially scans both tables (exact; 019's latency back)`,
                  walkRemedy({ ledger: ledger039(), plan: plan039({ pairs, dim }), bodyCasts }));
            }
          }
        } catch (e) {
          add("walk index", "warn", `could not verify: ${(e as Error).message}`, "The catalog reads behind this check need SELECT on pg_proc, pg_index, pg_class and pg_attribute.");
        }

        /**
         * Chunk context, checked in two directions because the flag and the
         * corpus can disagree in both.
         *
         * `OB1_CHUNK_CONTEXT` is read per capture, not at migration time, so a
         * server restarted with it on starts writing contextualized chunks
         * immediately. If migration 013 has not been applied, the column those
         * blurbs go into does not exist — and the chunk-writing functions from
         * 007 and 009 simply do not select the key, so every capture succeeds
         * while the context is dropped on the floor. The embedding includes the
         * blurb, the stored row does not record it, and nothing anywhere says
         * so. That is the one combination worth failing on.
         *
         * The other direction is a corpus holding both kinds of chunk, which is
         * legal, has no effect on any query, and is reported rather than
         * refused: it is what flipping the flag mid-life looks like, and the
         * only way to resolve it is a re-embed of the affected thoughts.
         */
        // Its own boundary (SMD-2062): thought_chunks read qualified raises for
        // a role with no USAGE on public, and a raise in this block with no
        // boundary of its own took every later check with it.
        try {
          const { CHUNK_CONTEXT: wantContext } = await import("../db/config.mjs");
          // pg_attribute, not information_schema, which hides the column from a
          // role with no privilege on the table and said "apply 013" (SMD-2238).
          const ctxCol = await sql`
            SELECT count(*)::int AS c FROM pg_attribute a
              JOIN pg_class r ON r.oid = a.attrelid JOIN pg_namespace n ON n.oid = r.relnamespace
            WHERE n.nspname = 'public' AND r.relname = 'thought_chunks' AND a.attname = 'context' AND a.attnum > 0 AND NOT a.attisdropped`;
          const haveCtxCol = Number(ctxCol[0].c) >= 1;
          if (wantContext && !haveCtxCol) {
            add("chunk context", "fail",
                "OB1_CHUNK_CONTEXT is on but thought_chunks.context does not exist — the chunk writers from 007 and 009 do not select the key, so every blurb would reach the VECTOR and none would be recorded: captures would silently become contextualized with nothing able to tell them apart from bare ones afterwards",
                "Apply db/migrations/013_chunk_context.sql.");
          } else if (!haveCtxCol) {
            add("chunk context", "ok", "off (migration 013 not applied)");
          } else {
            /**
             * Counted from the rows rather than read from ob1_config, because the
             * config row records what was INTENDED at the last migration and the
             * rows record what actually happened. Only the second one can be wrong
             * in a way anybody cares about.
             */
            const split = await sql`
              SELECT count(*) FILTER (WHERE context IS NOT NULL)::int AS with_ctx,
                     count(*)::int AS total
              FROM public.thought_chunks`;
            const withCtx = Number(split[0].with_ctx);
            const total = Number(split[0].total);
            const bare = total - withCtx;
            if (total === 0) {
              add("chunk context", "ok", `${wantContext ? "on" : "off"}, no chunks stored yet`);
            } else if (withCtx > 0 && bare > 0) {
              add("chunk context", "warn",
                  `${withCtx} of ${total} chunks carry a situating context and ${bare} do not — the corpus was captured under both settings, so those thoughts are not ranked on comparable vectors`,
                  "Re-capture the affected thoughts under one setting, or leave it: the effect is a ranking inconsistency, not an error.");
            } else if (withCtx === total && !wantContext) {
              add("chunk context", "warn",
                  `all ${total} chunks carry a context but OB1_CHUNK_CONTEXT is off — the next long capture will be inconsistent with everything already stored`,
                  "Set OB1_CHUNK_CONTEXT=on, or re-capture the existing thoughts.");
            } else if (bare === total && wantContext) {
              add("chunk context", "warn",
                  `OB1_CHUNK_CONTEXT is on but none of the ${total} stored chunks has one — everything captured so far predates the setting`,
                  "Expected right after turning it on; new captures will differ from old ones until they are re-embedded.");
            } else {
              add("chunk context", "ok", wantContext ? `on, ${withCtx}/${total} chunks` : `off, ${total} bare chunks`);
            }
          }
        } catch (e) {
          add("chunk context", "warn", `could not verify: ${(e as Error).message}`, "The check reads pg_attribute and thought_chunks.");
        }

        /**
         * The trigram flag is read only when migration 011 applies. Migrations
         * run once, so someone who changes OB1_TRGM_INDEX against a database
         * that already has 011 in its ledger and re-runs the migrator gets a
         * clean "skipped, already applied" and no change to the index. That is a
         * silent no-op on an explicit instruction, which is exactly the kind of
         * quiet Daemonic Brain keeps removing — so the two are compared here.
         *
         * This matters more since SMD-944 flipped the default to on: every
         * deployment that applied 011 before then is in the mismatched state by
         * default, with a working `search_thoughts_keyword` that sequentially
         * scans. This check is the only thing that tells them.
         *
         * A warning either way, never a failure: the index changes how fast a
         * pattern match runs, never what it returns. Refusing to serve over it
         * would be absurd.
         */
        const { TRGM_INDEX: wantTrgm } = await import("../db/config.mjs");
        // Its validity too (SMD-3146): an INVALID index under the name — a
        // CONCURRENTLY build or drop that did not finish — is present to a
        // name lookup and ignored by the planner, and the CREATE … IF NOT
        // EXISTS below keeps it. Read by name from the catalog, which needs
        // no USAGE on public, in a boundary of its own: a raise here would
        // take every later check with it.
        try {
          const trgmIdx = (await sql.unsafe(`${BUSY_CTE}
            SELECT i.indisvalid AS valid, i.indisready AS ready, ${RUNS_COLUMNS}
              FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
              LEFT JOIN busy b ON b.rel = c.oid
             WHERE n.nspname = 'public' AND c.relname = 'idx_thoughts_content_trgm' AND i.indrelid = (SELECT oid FROM thoughts_rel)`)) as { valid: boolean; ready: boolean; runs: { pid: number; by: number[] }[] | null }[];
          const haveTrgm = trgmIdx.length >= 1;
          if (wantTrgm && haveTrgm && !trgmIdx[0].valid && trgmIdx[0].runs) {
            const pids = trgmIdx[0].runs.map((r) => r.pid).join(", ");
            add("trigram index", "warn",
                `enabled, but idx_thoughts_content_trgm is INVALID while an index operation holding thoughts runs now (pid ${pids}), so search_thoughts_keyword sequentially scans meanwhile`,
                `Wait for pid ${pids} to finish, then run preflight again.`);
          } else if (wantTrgm && haveTrgm && !trgmIdx[0].valid) {
            add("trigram index", "warn",
                "enabled, but idx_thoughts_content_trgm is INVALID — a CONCURRENTLY build or drop that did not finish — which the planner ignores, so search_thoughts_keyword sequentially scans",
                "REINDEX INDEX CONCURRENTLY idx_thoughts_content_trgm;  (CREATE … IF NOT EXISTS keeps an INVALID one)");
          } else if (wantTrgm === haveTrgm) {
            add("trigram index", "ok", haveTrgm ? "enabled and present" : "disabled (OB1_TRGM_INDEX=off)");
          } else if (wantTrgm) {
            add("trigram index", "warn",
                "OB1_TRGM_INDEX is on but idx_thoughts_content_trgm does not exist — migration 011 already applied with it off, so the setting is doing nothing and search_thoughts_keyword sequentially scans",
                "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_thoughts_content_trgm ON thoughts USING gin (content gin_trgm_ops);");
          } else {
            add("trigram index", "warn",
                trgmIdx[0].ready ? "idx_thoughts_content_trgm exists but OB1_TRGM_INDEX is off — every capture pays for an index this configuration says it does not want"
                  : "idx_thoughts_content_trgm exists (INVALID, not kept up) but OB1_TRGM_INDEX is off — nothing reads it, and nothing will",
                "DROP INDEX CONCURRENTLY IF EXISTS idx_thoughts_content_trgm;  (or set OB1_TRGM_INDEX=on)");
          }
        } catch (e) {
          add("trigram index", "warn", `could not verify: ${(e as Error).message}`, "The catalog reads behind this check need SELECT on pg_index, pg_class, pg_locks and pg_stat_progress_create_index.");
        }

        /**
         * The indexes on thoughts the reads are planned around (SMD-3146): an
         * index the ledger records can still be gone — a CONCURRENTLY build
         * or drop that did not finish
         * (INVALID, which the planner ignores and an IF NOT EXISTS re-run
         * keeps), a drop or rename by hand — and then each read is slower,
         * answers right, and nothing says so. Looked up by name in thoughts'
         * schema, as 100 looks for its own. Whatever holds a name is judged;
         * a name nothing holds is not looked for when the ledger does not
         * record its migration (a plain run applies it — a hole too, which
         * the ledger row, reading the highest number, does not show) or, with
         * no ledger read, when its migration's schema is not here. An
         * INVALID index with a build, reindex or drop of it running, or a
         * session holding thoughts for one, is waited for, never REINDEXed
         * into the queue behind it (a missing or misshapen one gets its
         * statements, which queue behind any such session and then run); an
         * INVALID index on thoughts under another name is a REINDEX's copy
         * or a copy of one of these (dropped) or someone's index (rebuilt).
         * A WARNING: the brain answers, only slower.
         */
        try {
          const [{ present }] = (await sql`SELECT to_regclass('public.thoughts') IS NOT NULL AS present`) as { present: boolean }[];
          if (!present) {
            add("thought indexes", "skip", "not checked — public.thoughts is not there (the schema row says so)");
          } else {
            const [have] = (await sql`
              SELECT 'content_fingerprint' = ANY (a.cols) AS fingerprint, 'derived_from' = ANY (a.cols) AS derived_from, 'supersedes' = ANY (a.cols) AS supersedes,
                     to_regclass('public.ob1_ticket_head') IS NOT NULL AS ticket_head,
                     to_regprocedure('public.ob1_trust_rank(text)') IS NOT NULL AS trust_rank
                FROM (SELECT array_agg(attname::text) AS cols FROM pg_attribute WHERE attrelid = to_regclass('public.thoughts') AND attnum > 0 AND NOT attisdropped) a`) as Record<NonNullable<(typeof THOUGHT_INDEXES)[number]["needs"]>, boolean>[];
            type Run = { pid: number; by: number[] };
            // Constants only: the names below are this file's.
            const named = (await sql.unsafe(`${BUSY_CTE}
              SELECT c.relname AS name, c.relkind::text AS kind, i.indrelid = (SELECT oid FROM thoughts_rel) AS on_thoughts,
                     i.indisvalid AS valid, i.indisready AS ready, pg_get_indexdef(c.oid) AS def, i.indrelid::regclass::text AS of_table, ${RUNS_COLUMNS}
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_index i ON i.indexrelid = c.oid LEFT JOIN busy b ON b.rel = c.oid
               WHERE n.nspname = 'public' AND c.relname IN (${THOUGHT_INDEXES.map((x) => `'${x.name}'`).join(", ")})`)) as { name: string; kind: string; on_thoughts: boolean | null; valid: boolean | null; ready: boolean | null; def: string | null; of_table: string | null; runs: Run[] | null; on_table: boolean | null }[];
            // Every index on thoughts: one of a shape under another name (the
            // reads take it, nothing need be built), and the INVALID ones.
            const onThoughts = (await sql.unsafe(`${BUSY_CTE}
              SELECT c.relname AS name, pg_get_indexdef(c.oid) AS def, i.indisvalid AS valid, ${RUNS_COLUMNS}
                FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid LEFT JOIN busy b ON b.rel = c.oid
               WHERE i.indrelid = (SELECT oid FROM thoughts_rel)`)) as { name: string; def: string; valid: boolean; runs: Run[] | null; on_table: boolean }[];
            const ours = new Set([...THOUGHT_INDEXES.map((x) => x.name), ...OTHER_ROWS_INDEXES]);
            const problems: string[] = [];
            const waits: string[] = [];
            const steps: string[] = [];
            const older: string[] = [];
            const running: string[] = [];
            const judgedAfter: string[] = [];
            const unrecorded: typeof THOUGHT_INDEXES = [];
            const unledgered: typeof THOUGHT_INDEXES = [];
            const waited = new Set<number>();
            let checked = 0;
            let resolveFirst = false;
            let slower = false;
            const pids = (runs: Run[]) => runs.map((r) => r.pid).join(", ");
            // One wait per pid, with what that pid itself waits on — an idle
            // transaction's snapshot, which a CONCURRENTLY operation waits out.
            const wait = (runs: Run[]) => {
              for (const r of runs) {
                if (waited.has(r.pid)) continue;
                waited.add(r.pid);
                waits.push(`pid ${r.pid}${r.by.length ? ` (itself waiting on pid ${r.by.join(", ")} — as a superuser, a member of pg_read_all_stats or that session's own role, \`SELECT pid, state, xact_start FROM pg_stat_activity WHERE pid IN (${r.by.join(", ")})\` shows it; a session idle in a transaction keeps it waiting until that transaction ends)` : ""}`);
              }
            };
            // A free name to move something out of the way to.
            const movedName = async (name: string) => {
              const taken = new Set(((await sql`SELECT relname FROM pg_class WHERE relname LIKE ${`${name}_moved%`} UNION SELECT typname FROM pg_type WHERE typname LIKE ${`${name}_moved%`}`) as { relname: string }[]).map((r) => r.relname));
              let n = `${name}_moved`;
              for (let k = 2; taken.has(n); k++) n = `${name}_moved${k}`;
              return n;
            };
            for (const x of THOUGHT_INDEXES) {
              const at = named.find((r) => r.name === x.name);
              const isIndex = at !== undefined && (at.kind === "i" || at.kind === "I");
              const shaped = isIndex && at.on_thoughts === true && indexBody(at.def ?? "") === x.body;
              if (shaped && at.valid !== false) { checked++; continue; }
              const needsOk = !x.needs || have[x.needs];
              const recorded = ledgerRead && ledger.has(x.migration);
              // A twin: valid and of the shape under another name, or one
              // being built of it right now (waited for, then renamed in).
              const shapedHere = needsOk ? onThoughts.filter((o) => !ours.has(o.name) && indexBody(o.def) === x.body) : [];
              const twin = shapedHere.find((o) => o.valid) ?? shapedHere.find((o) => o.runs);
              const state = !at ? "missing"
                : !isIndex ? `a relation of kind ${at.kind}`
                : !at.on_thoughts ? `an index on ${at.of_table}`
                : shaped ? `INVALID — a CONCURRENTLY build or drop that did not finish${x.unique ? ", or a unique build that met two rows of one fingerprint" : ""} — which the planner ignores`
                : `of another shape (${at.def}${at.valid === false ? ", and INVALID" : ""})`;
              // The fingerprint's uniqueness: an INVALID index still ready
              // still refuses a second row; gone or not ready, captures and
              // edits still merge under the fingerprint lock, and only a
              // record ingest or a raw write can add one.
              const without = !x.unique ? x.without
                : shaped && at.ready ? `${x.without} (while ready it still refuses a second row of one text)`
                : `${x.without}, and a record ingest or a raw write can add a second row of one text (captures and edits still merge under the fingerprint lock)`;
              if (at?.runs) {
                problems.push(`${x.name} (${x.migration}) is ${state}, while ${at.on_table ? "a session holding thoughts runs an index build or reindex, which a REINDEX of it would queue behind," : "another session builds, reindexes, alters or drops it"} now (pid ${pids(at.runs)})${twin?.valid ? `, and ${twin.name}, of its shape, serves the reads meanwhile` : `, so ${without}`}`);
                wait(at.runs);
                if (!twin?.valid) slower = true;
                continue;
              }
              // Fingerprints held by more than one row — what fails a unique
              // build, a REINDEX, or the migration's own run — counted under a
              // short timeout (the index that would make it cheap is the one
              // not whole); unknown when it runs out.
              let twinsOfText: number | null = null;
              if (x.unique && needsOk && !at?.runs) {
                twinsOfText = await sql.begin(async (tx) => {
                  await tx`SET LOCAL statement_timeout = '2s'`;
                  const [{ n }] = (await tx`SELECT count(*)::int AS n FROM (SELECT 1 FROM thoughts WHERE content_fingerprint IS NOT NULL GROUP BY content_fingerprint HAVING count(*) > 1) d`) as { n: number }[];
                  return n;
                }).catch(() => null);
              }
              const twiceHeld = twinsOfText ? `${twinsOfText} fingerprint${twinsOfText === 1 ? " is" : "s are"} held by more than one row, so a unique build or REINDEX of ${x.name}, or migration ${x.migration}'s own run, fails until each is held by one` : "";
              if (!at && !twin && ledgerRead && !recorded) {
                if (!twinsOfText) { unrecorded.push(x); continue; }
                problems.push(`${x.name} (${x.migration}) is missing and the ledger does not record ${x.migration}; ${twiceHeld}`);
                resolveFirst = true;
                continue;
              }
              if (!at && !needsOk && !ledgerRead) { unledgered.push(x); continue; }
              // What holds the name, cleared first: thoughts' own index
              // dropped; another table's index or a relation that is no index
              // someone else's, renamed out of the way.
              const clear = !at ? "" : isIndex && at.on_thoughts ? `\`DROP INDEX CONCURRENTLY ${x.name};\``
                : `\`ALTER ${at.kind === "c" ? "TYPE" : isIndex ? "INDEX" : "TABLE"} ${x.name} RENAME TO ${await movedName(x.name)};\``;
              if (!needsOk) {
                problems.push(`${x.name} (${x.migration}) is ${state}, and ${NEEDS_WHAT[x.needs!]}, which ${x.migration} also brings, is absent too — ${recorded ? `the ledger records ${x.migration} over a schema from before it` : `${x.migration} has not run here`}`);
                if (clear) steps.push(`${clear}${recorded ? "" : ` — then migration ${x.migration} builds the index`}`);
                if (recorded) older.push(x.migration);
                continue;
              }
              if (twin) {
                problems.push(twin.valid
                  ? `${x.name} (${x.migration}) is ${state}, but ${twin.name} is of its shape — the reads take it; the name is what the migrations and this check look for`
                  : `${x.name} (${x.migration}) is ${state}, but ${twin.name}, of its shape, is being built now — the reads take it once it is valid, so meanwhile ${without}`);
                if (!twin.valid) slower = true;
                if (twin.runs) wait(twin.runs);
                steps.push(`${clear ? `${clear} then ` : ""}\`ALTER INDEX ${twin.name} RENAME TO ${x.name};\``);
                continue;
              }
              slower = true;
              const create = `CREATE ${x.unique ? "UNIQUE " : ""}INDEX CONCURRENTLY ${x.name} ON thoughts ${x.build};`;
              if (twinsOfText) resolveFirst = true;
              const dupes = x.unique && twinsOfText === null ? ` (a unique build fails while two rows share a fingerprint: ${RESOLVE_TWICE})` : "";
              if (shaped) {
                problems.push(`${x.name} (${x.migration}) is ${state}, so ${without}`);
                steps.push(`\`REINDEX INDEX CONCURRENTLY ${x.name};\` (or \`DROP INDEX CONCURRENTLY ${x.name};\` then \`${create}\`)${dupes} — ${x.migration === "100" ? "100's file refuses an INVALID one, so a run of it stops there until this is done" : `re-applying ${x.migration} does not mend it: its IF NOT EXISTS keeps an INVALID one`}`);
              } else {
                problems.push(at && isIndex && at.on_thoughts
                  ? `${x.name} (${x.migration}) is ${state}, which the reads may not take — without it, ${without}`
                  : `${x.name} (${x.migration}) is ${state}, so ${without}`);
                steps.push(`${clear ? `${clear} then ` : ""}\`${create}\`${dupes}${!at && !ledgerRead && !x.needs && x.migration !== "001" ? ` (if migration ${x.migration} has not run here, apply it instead: it builds the index)` : ""}`);
              }
              if (twinsOfText) problems.push(twiceHeld);
            }
            // INVALID indexes under other names: one being reindexed or
            // dropped now (a lock on it) is said as running, not warned of (a
            // routine REINDEX of a valid index runs through one); one while a
            // session holds thoughts for an index build — the build's own
            // index, which locks only the table, or a stale one — is said to
            // be judged once that ends; a REINDEX's copy (its base beside it)
            // or a copy of one of the shapes above is dropped; anything else
            // is someone's index, rebuilt.
            for (const o of onThoughts) {
              if (o.valid || ours.has(o.name)) continue;
              if (o.runs) {
                if (o.runs.some((r) => !waited.has(r.pid))) (o.on_table ? judgedAfter : running).push(o.on_table ? o.name : `${o.name} (pid ${pids(o.runs)})`);
              } else if ((/_cc(new|old)\d*$/.test(o.name) && onThoughts.some((b) => b.name === o.name.replace(/_cc(new|old)\d*$/, ""))) || THOUGHT_INDEXES.some((x) => indexBody(o.def) === x.body)) {
                problems.push(`${o.name} is an INVALID copy on thoughts — what a REINDEX CONCURRENTLY, or a build under another name, that did not finish leaves — which no read takes, though while it is ready every write to thoughts still updates it`);
                steps.push(`\`DROP INDEX CONCURRENTLY ${o.name};\``);
              } else {
                problems.push(`${o.name} is INVALID — a CONCURRENTLY build, reindex or drop of it that did not finish — which the planner ignores, though while it is ready every write to thoughts still updates it`);
                steps.push(`\`REINDEX INDEX CONCURRENTLY ${o.name};\` (or, if it is not wanted, \`DROP INDEX CONCURRENTLY ${o.name};\`)`);
              }
            }
            const list = (xs: typeof THOUGHT_INDEXES) => xs.map((x) => `${x.name} (${x.migration})`).join(", ");
            const notes = [
              unrecorded.length ? `not looked for, the ledger not recording their migration (a plain migrate run applies it): ${list(unrecorded)}` : "",
              unledgered.length ? `not looked for, their migration's schema not here and no ledger read to say it ran: ${list(unledgered)}` : "",
              running.length ? `an index operation runs now on ${running.join(", ")}` : "",
              judgedAfter.length ? `judged once the session holding thoughts for an index build or reindex ends (pid ${pids(onThoughts.find((o) => o.on_table)!.runs!)}): ${judgedAfter.join(", ")}` : "",
            ].filter(Boolean).join("; ");
            if (!problems.length) {
              const all = checked ? `${checked === THOUGHT_INDEXES.length ? "all" : `${checked} of`} ${THOUGHT_INDEXES.length} indexes thoughts' reads are planned around are present, valid and of their migrations' shape` : "";
              add("thought indexes", "ok", [all, notes].filter(Boolean).join("; "));
            } else {
              const olderList = [...new Set(older)];
              add("thought indexes", "warn",
                  `${slower ? "the reads answer right, only slower: " : ""}${problems.join("; ")}${notes ? `; ${notes}` : ""}`,
                  [waits.length ? `First wait for ${waits.join("; and ")} to finish (a build or reindex shows in pg_stat_progress_create_index, a drop or ALTER only in pg_locks).` : "",
                   resolveFirst ? `${waits.length ? "Then resolve" : "First resolve"} the fingerprints held twice: ${RESOLVE_TWICE}.` : "",
                   steps.length ? `${waits.length || resolveFirst ? "Then run" : "Run"} in psql against the brain's database, as thoughts' owner, one statement at a time (CONCURRENTLY refuses a transaction block, and leaves writes to thoughts running): ${steps.map((st, k) => `${k + 1}) ${st}`).join(" ")}.` : "",
                   olderList.length ? `The ledger records ${olderList.join(", ")} but the schema installed is from before ${olderList.length === 1 ? "it" : "them"} (removed from outside the migrations): re-apply the recorded migrations with the migrator — ${REAPPLY_COMMAND} — with the server and every worker stopped; a plain run skips a recorded file.` : "",
                   waits.length ? "Then run preflight again: what was waited for has its own remedy once it ends." : ""].filter(Boolean).join(" "));
            }
          }
        } catch (e) {
          add("thought indexes", "warn", `could not verify: ${(e as Error).message}`, "The reads behind this check need USAGE on thoughts' schema and SELECT on pg_class, pg_index, pg_attribute, pg_locks and pg_stat_progress_create_index.");
        }
        // ob1_config records the width and model the schema was created with.
        // A same-width model from a different family produces numerically valid,
        // semantically meaningless vectors — search degrades and nothing errors.
        let recorded: Record<string, string> = {};
        try {
          const cfg = await sql`
            SELECT key, value FROM ob1_config WHERE key IN ('embedding_dim','embedding_model','retag_key')`;
          recorded = Object.fromEntries((cfg as { key: string; value: string }[]).map((r) => [r.key, r.value]));
        } catch (e) {
          // Never swallow this: a silent catch here previously made the whole
          // embedding-contract check disappear without a trace.
          add("embedding contract", "warn", `could not read ob1_config: ${(e as Error).message}`,
              "Apply db/migrations/006_embedding_config.sql.");
        }
        // The column's width, for where the record has none (a hand-applied
        // schema): the re-embed pass check judges a key's width by it, as
        // reembed.ts does, so the two agree on which keys are superseded — this
        // server's OB1_EMBEDDING_DIM stood in before, and a server misconfigured
        // for another width called the live pass one nothing could finish
        // (SMD-1067's second review pass).
        let columnWidth: number | undefined;
        try {
          const [w] = (await sql`SELECT atttypmod AS width FROM pg_attribute WHERE attrelid = 'thoughts'::regclass AND attname = 'embedding'`) as { width: number }[];
          if (w && Number(w.width) > 0) columnWidth = Number(w.width);
        } catch {
          // The schema checks below report a missing table or column.
        }
        if (recorded.embedding_dim && Number(recorded.embedding_dim) !== embDim) {
          add("embedding contract", "fail",
              `schema was built for ${recorded.embedding_dim} dimensions, but OB1_EMBEDDING_DIM=${embDim}`,
              "Match the running config to the schema, or migrate and re-embed.");
        } else if (recorded.embedding_model && recorded.embedding_model !== embModel) {
          add("embedding contract", "warn",
              `schema was built with ${recorded.embedding_model}, now configured for ${embModel}`,
              "Same width, different family: existing vectors are not comparable to new ones. Re-embed.");
        } else if (recorded.embedding_dim) {
          add("embedding contract", "ok", `${recorded.embedding_model} @ ${recorded.embedding_dim} dimensions, matching`);
        }
        // The chain above reports nothing for a record without a width — 006's table
        // present but its embedding_dim row gone, or a record written by a tool that
        // set only the model — and a check that prints nothing looks like one that passed.
        if (!recorded.embedding_dim && results.every((r) => r.name !== "embedding contract")) {
          add("embedding contract", "warn", `ob1_config records no embedding_dim${recorded.embedding_model ? ` (only embedding_model = ${recorded.embedding_model})` : ""} — the width the schema was built for is unrecorded, so nothing here can compare it to OB1_EMBEDDING_DIM=${embDim}`,
              "Apply db/migrations/006_embedding_config.sql, or record the width: INSERT INTO ob1_config (key, value) VALUES ('embedding_dim', '<width>').");
        }

        /**
         * The rows themselves (migration 021, SMD-1068). ob1_config records the
         * model the corpus is MEANT to be at and the claim table (below) says
         * how far a pass got; neither is a fact about a row, and the claim rows
         * vanish when an operator clears them. Since 021 every vector carries
         * the model that produced it, written by the same statement — so this
         * is the one check that reads what the corpus IS at. Counted from the
         * rows as the chunk-context check is: every labelled vector at the
         * recorded model (the configured one when 006 recorded none) is ok;
         * vectors at another model are a warning, whether or not any claim row
         * remembers the pass that left them — the remedy is the pass, which
         * takes exactly those rows; unlabelled vectors (a row from before 021 no
         * pass vouched for, a raw INSERT, a writer naming no model) are detail:
         * unknown, not wrong. A vector at another model whose thought the
         * operator ACCEPTED — a failed row `reembed.ts --accept-failed` marked
         * succeeded under a key naming the recorded model, and nothing has
         * written the thought since — is detail too (SMD-1067): the acceptance
         * is the operator's word about exactly that vector, and clearing the
         * claim table brings the warning back, which is right. The column
         * absent under this server is a failure: every capture would drop the
         * label and every edit would fail (update_thought writes the column
         * too — `edit signature` above reads its form).
         */
        let haveLabel = false;
        try {
          // pg_attribute: information_schema hides the column from a role with
          // no privilege on thoughts, and said --reapply 021 (SMD-2238).
          const labelCol = await sql`
            SELECT count(*)::int AS c FROM pg_attribute a
              JOIN pg_class r ON r.oid = a.attrelid JOIN pg_namespace n ON n.oid = r.relnamespace
            WHERE n.nspname = 'public' AND r.relname = 'thoughts' AND a.attname = 'embedding_model' AND a.attnum > 0 AND NOT a.attisdropped`;
          haveLabel = Number(labelCol[0].c) >= 1;
          if (!haveLabel) {
            add("vector models", "fail",
                "thoughts.embedding_model does not exist — the server records the model on every vector it stores, and the writers before migration 021 cannot hold it: captures would silently lose the label and edits would fail",
                ledgerRemedy("021", APPLY_021));
          } else {
            // The queries and the arithmetic are pass-keys.mjs's, shared with reembed.ts.
            const { ACCEPTED_BY_MODEL_SQL, ACCEPTED_CAVEAT_PREFIX, CORPUS_BY_MODEL_SQL, summariseCorpusByModel } = await import("../db/pass-keys.mjs");
            const atModel = recorded.embedding_model ?? embModel;
            // The column's width first: the key reembed.ts writes is at the
            // column's width whatever a hand-edited record says (third review pass).
            const atDim = Number(columnWidth ?? recorded.embedding_dim ?? embDim);
            const corpus = (await sql.unsafe(CORPUS_BY_MODEL_SQL)) as { model: string | null; c: number }[];
            // The acceptances — under the recorded model's OWN key, exactly
            // (pass-keys.mjs says why) — are read only when a vector at another
            // model needs explaining, and only where the claim table exists: a
            // relation named in a statement is resolved when it is parsed.
            let acceptedRows: { model: string | null; accepted: number }[] = [];
            if (corpus.some((r) => r.model !== null && r.model !== atModel)) {
              const [{ haveClaims }] = await sql`SELECT to_regclass('thought_work_claims') IS NOT NULL AS "haveClaims"`;
              if (haveClaims) acceptedRows = (await sql.unsafe(ACCEPTED_BY_MODEL_SQL, [reembedKey(atModel, atDim), ACCEPTED_CAVEAT_PREFIX])) as { model: string | null; accepted: number }[];
            }
            const { at, unlabelled, others, otherCount, acceptedCount, unaccepted } = summariseCorpusByModel(corpus, atModel, acceptedRows);
            // What is known about the rows NOT at the model: said the same way in
            // every branch, so an accepted vector never drops out of one of them.
            const rest = [
              acceptedCount ? `${acceptedCount} at another model accepted by the operator (${others.filter((r) => r.accepted).map((r) => `${r.model}: ${r.accepted}`).join(", ")})` : null,
              unlabelled ? `${unlabelled} unlabelled (model unknown)` : null,
            ].filter((s): s is string => s !== null);
            const detail = [`${at} at ${atModel}`, ...rest].join(", ");
            // A running sleep scheduler re-embeds them itself, first in each
            // sleep with work (SMD-2679 PR 4b, review pass 3): no hand run
            // offered beside it, whose writes on a vectorless row, audited and
            // not marked background, wake it (review pass 7: not every write).
            // Who runs them, the re-embed pass row's own answer
            // (reembedRunner): the scheduler, or a follower run by hand. A
            // width or model name that forms no key a row carries keeps
            // re-embed out of sleep (sleep.ts's REEMBED_OK): no scheduler to
            // credit (review pass 5, SMD-3486). The scheduler's own key where
            // its fresh row carries one, a checkout's configuration aside
            // (review passes 5 and 6).
            const ownKey = embUnfit === null ? reembedKey(embModel, embDim) : null;
            const sleepRow = facts.workers ? sleepBeatOf(facts.workers.heartbeats) : undefined;
            const schedulerKey = (sleepRow && freshBeat(sleepRow) && sleepRow.reembedJob) || ownKey;
            const runner = schedulerKey === null ? ({ by: "nobody" } as const) : reembedRunner(facts.workers?.heartbeats, schedulerKey, ownKey ?? schedulerKey, recorded.embedding_model, embModel);
            // A switch the scheduler set aside: the sleep row's two ways out, not a hand run beside it (review pass 5).
            // Only where its row shows the switch: a record changed while it is awake is set aside at its next sleep, until then the row says nothing (review pass 6).
            const byAside = runner.by === "aside" && runner.beat.aside?.reembed.kind === "model-switch" ? "The sleep scheduler has re-embed set aside for this switch — the sleep row gives both ways out." : null;
            const accepted = acceptedCount ? "; the accepted rows return through --retry-fallbacks, or when their thought is edited" : "";
            const bySchedule = runner.by === "scheduler" && runner.conflicts.length === 0
              ? `The sleep scheduler re-embeds them, first in each sleep with work — the re-embed pass and sleep rows say where it stands${accepted}.`
              : runner.by === "follower" ? `The re-embed follower running here takes them — the re-embed pass row says where it stands${accepted}.`
              // Not a hand run beside a running scheduler (the acceptance run of review pass 4): its sleep row says the way on.
              : runner.by === "scheduler" ? `The sleep scheduler re-embeds them once the re-embed follower run by hand beside it is stopped — the sleep row says which${accepted}.`
              : runner.by === "stopped" ? `The sleep scheduler, stopped now, re-embeds them once started again (the sleep row) — or by hand, cd db && bun reembed.ts --url $DATABASE_URL: one or the other, not both${accepted}.`
              : null;
            if (unaccepted > 0) {
              // Judged against the RECORD — what the corpus is meant to be at.
              // When the record and this server's configuration disagree the
              // rows are mid-switch and the direction is the operator's: a
              // `--switch-model` from this shell would record THIS model and
              // re-embed the rows at the recorded one — reverting the switch
              // whose finished rows are the majority (first review pass).
              const recordDiffers = recorded.embedding_model !== undefined && recorded.embedding_model !== embModel;
              add("vector models", "warn",
                  `${unaccepted} vector(s) at another model (${others.filter((r) => r.c > r.accepted).map((r) => `${r.model}: ${r.c - r.accepted}`).join(", ")}) beside ${detail} — searches rank across the two${recordDiffers ? `; the record says ${recorded.embedding_model} and this server embeds with ${embModel}` : ""}`,
                  byAside ?? (recordDiffers
                    ? `The record (${recorded.embedding_model}) and this server (${embModel}) disagree, so which rows are out of place depends on which stands. Finish the switch to ${recorded.embedding_model}: cd db && OB1_EMBEDDING_MODEL=${shellWord(recorded.embedding_model)} bun reembed.ts --url $DATABASE_URL, and configure the server for it (and the sleep scheduler, which reads it once: recreate api and sleep); or, if ${embModel} stands: cd db && bun reembed.ts --url $DATABASE_URL --switch-model, which re-embeds the rows at ${recorded.embedding_model} instead.`
                    : bySchedule ?? `Re-embed them: cd db && bun reembed.ts --url $DATABASE_URL — the pass takes exactly the rows not at ${embModel}.`));
            } else if (at + unlabelled + otherCount === 0) {
              add("vector models", "ok", "no vectors stored yet");
            } else if (at === 0) {
              // The migration's own motivating corpus: a switch that died, its
              // claim rows cleared, nothing labelled — every vector unknown and
              // none known to be at the model the record names. Unknown is not
              // wrong, but a corpus with NO vector known to be at its model is
              // the state this column exists to make visible (third review pass
              // of SMD-1068) — and so is one whose every vector is at another
              // model with the operator's acceptance: a switch during an outage,
              // every row failed and accepted with --all, would otherwise be
              // green with no vector at the model the server embeds with
              // (SMD-1067's first review pass).
              const recordDiffers = recorded.embedding_model !== undefined && recorded.embedding_model !== embModel;
              add("vector models", "warn",
                  `no vector is known to be at ${atModel}: ${rest.join(", ")} — ${acceptedCount ? "nothing is at the model the record names" : "nothing vouches for them, and the corpus may be at any model the record was ever moved to"}`,
                  byAside ?? bySchedule ?? `Re-embed them: cd db && bun reembed.ts --url $DATABASE_URL${recordDiffers ? " --switch-model" : ""} — the pass takes every row nothing vouches for, and labels it${acceptedCount ? "; the accepted rows return through --retry-fallbacks, or when their thought is edited" : ""}.`);
            } else {
              add("vector models", "ok", detail);
            }
          }
        } catch (e) {
          add("vector models", "warn", `could not verify: ${(e as Error).message}`, "The check reads thoughts.embedding_model.");
        }

        /**
         * 001's updated_at trigger, still enabled. 021's backfill holds it off
         * inside one DO block, so nothing Daemonic Brain ships can leave it
         * off; a hand DISABLE, or an interrupted statement of the operator's
         * own, can — and from then on no raw or community UPDATE moves
         * updated_at, so 009's if_unchanged_since guard and 021's evidence rule
         * degrade silently. Its own try, before the corpus scan, so a scan that
         * fails cannot hide it (fourth review pass). Read once per start; the
         * remedy is one line.
         */
        try {
          const trg = await sql`SELECT tgenabled AS e FROM pg_trigger WHERE tgrelid = 'thoughts'::regclass AND tgname = 'thoughts_updated_at'`;
          if (!trg.length) add("updated_at trigger", "fail", "thoughts_updated_at is missing — updated_at would never move", "Apply db/migrations/001_core_schema.sql.");
          else if (trg[0].e === "D") add("updated_at trigger", "fail", "thoughts_updated_at is disabled, so updated_at no longer moves on an update — the if_unchanged_since guard and 021's evidence rule are blind to edits", "ALTER TABLE thoughts ENABLE TRIGGER thoughts_updated_at;");
          else add("updated_at trigger", "ok", "thoughts_updated_at enabled");
        } catch (e) {
          add("updated_at trigger", "warn", `could not verify: ${(e as Error).message}`, "The check reads pg_trigger.");
        }

        /**
         * An unfinished re-embed pass (SMD-1024). `db/reembed.ts --switch-model`
         * records the new model in ob1_config before any row is re-embedded —
         * deliberately: that is what lets a server configured for the new model
         * pass the check above and be switched while the pass runs. So the line
         * above says "matching" for a pass that died at 5%, or was never re-run
         * after --retry-failed, while most vectors are another model's and every
         * search ranks across the two. The claim table is the record of the
         * pass (migration 015's fourth principle) and reembed.ts writes the
         * record and the pool in one transaction, so its counts are the whole
         * signal: a pass is unfinished while any row under its key is pending,
         * leased or failed — passUnfinished() in db/pass-keys.mjs, the rule
         * reembed.ts prints by, in the phrase formatPassCounts() gives both. No
         * marker row: a second record could disagree with the first and would
         * need clearing across processes. Every key with the tool's prefix is
         * read, so a backfill under --job is reported too; extraction keys are
         * not — 016's trigger keeps that pool fed between worker runs. Thoughts
         * with no row under a key are detail, not a signal: after a finished
         * switch every new capture is one.
         *
         * A warning, as the model mismatch above is: the server answers, and
         * ranks across the old and the new vectors until the pass is finished.
         * A row the provider refuses permanently is the operator's to accept
         * (`reembed.ts --accept-failed`), and a superseded key's record theirs
         * to retire (`--retire`); the remedies name both, in place of the hand
         * DELETE they named before (SMD-1067).
         */
        try {
          const { ACCEPTED_CAVEAT_PREFIX, formatPassCounts, passUnfinished, poolModelFor, REEMBED_KEY_PREFIX } = await import("../db/pass-keys.mjs");
          const [{ present }] = await sql`SELECT to_regclass('thought_work_claims') IS NOT NULL AS present`;
          if (!present) {
            add("re-embed pass", "skip", "not checked — thought_work_claims does not exist (migration 015 not applied)");
          } else {
            // A prefix LIKE cannot use the key's btree index under a non-C
            // collation, so this reads the claim table once per start; it is
            // one row per (thought, pass), grouped, and the corpus count is
            // evaluated only when there are groups.
            const rows = (await sql`
              SELECT work_type, status, count(*)::int AS c, count(*) FILTER (WHERE last_error IS NOT NULL)::int AS noted,
                     count(*) FILTER (WHERE last_error IS NOT NULL AND starts_with(last_error, ${ACCEPTED_CAVEAT_PREFIX})
                                      AND EXISTS (SELECT 1 FROM thoughts x WHERE x.id = thought_id AND COALESCE(x.updated_at, x.created_at) <= COALESCE(claimed_at, finished_at, '-infinity'::timestamptz)))::int AS accepted,
                     (SELECT count(*)::int FROM thoughts) AS thoughts, count(*) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now()))::int AS live,
                     count(*) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now())::int AS expired,
                     to_char(max(ttl_expires_at) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now())) AT TIME ZONE 'UTC', 'HH24:MI') AS live_until
              FROM thought_work_claims WHERE work_type LIKE ${REEMBED_KEY_PREFIX + "%"} GROUP BY work_type, status`) as
              ({ work_type: string; status: string; c: number; noted: number; accepted: number; thoughts: number } & LeaseRow)[];
            const byKey = new Map<string, PassCounts>();
            const leases = leasesByKey(rows);
            for (const r of rows) {
              const c = byKey.get(r.work_type) ?? { thoughts: Number(r.thoughts), succeeded: 0, fellBack: 0, accepted: 0, failed: 0, claimed: 0, pending: 0, unpooled: Number(r.thoughts) };
              const n = Number(r.c);
              if (r.status === "succeeded") { c.succeeded = n; c.fellBack = Number(r.noted); c.accepted = Number(r.accepted); }
              else if (r.status === "failed") c.failed = n;
              else if (r.status === "claimed") c.claimed = n;
              else if (r.status === "pending") c.pending = n;
              c.unpooled -= n;
              byKey.set(r.work_type, c);
            }
            // "Not yet in the pool" is what a run under the key would add, and
            // reembed.ts builds its pool by the key's shape: under a model's own
            // key (`reembed:<model>@<dim>`, nothing after) the thoughts NOT AT
            // THAT MODEL — no vector, or another or no label — with no row under
            // it, rather than every thought with no row, which after a finished
            // switch is every new capture; under any other key (a suffix, or no
            // model named) every thought with no row, as every pass did before
            // 021 — a backfill's reason is not the model. One rule, poolModelFor
            // in db/pass-keys.mjs, read by both tools, or the two would print
            // different numbers for one key (the first review pass found a key
            // naming no model counted two ways; the second, a key naming another
            // model).
            if (haveLabel) {
              for (const [key, c] of byKey) {
                // Only for the keys whose counts are printed: a finished key's
                // count is never shown, and each is a scan of thoughts.
                const poolModel = poolModelFor(key);
                if (poolModel === null || !passUnfinished(c)) continue;
                const [{ n }] = await sql`
                  SELECT count(*)::int AS n FROM thoughts t
                  WHERE (t.embedding IS NULL OR t.embedding_model IS DISTINCT FROM ${poolModel})
                    AND NOT EXISTS (SELECT 1 FROM thought_work_claims c WHERE c.thought_id = t.id AND c.work_type = ${key})`;
                c.unpooled = Number(n);
              }
            }
            const configuredKey = reembedKey(embModel, embDim);
            // The command has to be one reembed.ts will run: --switch-model when
            // the record disagrees with the configuration (it refuses without) —
            // unless the command sets the recorded model in its environment,
            // where there is no disagreement; and the model the key names in the
            // environment when that is not this shell's (it refuses a --job
            // naming another model).
            const recordDiffers = recorded.embedding_model !== undefined && recorded.embedding_model !== embModel;
            const cmd = (envPrefix: string, flags: string) => `${envPrefix}bun reembed.ts --url $DATABASE_URL${flags}`;
            const finishIt = (envPrefix: string, jobFlag: string, c: PassCounts, needsSwitch: boolean) =>
              `Finish it: cd db && ${cmd(envPrefix, `${jobFlag}${needsSwitch ? " --switch-model" : ""}`)}` +
              // Acceptance is a command of its own, under the KEY (the shell's
              // default key is another pass), and not offered beside
              // --switch-model: reembed.ts refuses it under a model change, and
              // refuses the two flags together (second review pass).
              `${c.failed ? ` (--retry-failed for the ${c.failed} failed row(s) once their cause is fixed${needsSwitch ? "" : `, or ${cmd(envPrefix, `${jobFlag} --accept-failed <thought-id…>`)} for one the provider refuses permanently`})` : ""}; ` +
              `${cmd(envPrefix, `${jobFlag} --status`)} shows where it stands.`;
            let unfinished = 0;
            for (const [key, c] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
              if (!passUnfinished(c)) continue;
              unfinished++;
              // A worker holds a live lease: the pass is running, whatever key
              // it is under — an ok row, no remedy that would start a second
              // worker (SMD-2423).
              const l = leases.get(key) ?? NO_LEASES;
              if (l.live > 0) {
                // The configured key's pass still leaves two models side by side until it ends.
                const mixed = key === configuredKey ? "; until it finishes, the rows it has not reached carry what they had before it" : "";
                const r = runningRow(key, c, `${key}: ${formatPassCounts(c)} — ${runningWords(l, c)}${mixed}`);
                add("re-embed pass", r.status, r.detail, r.fix);
                continue;
              }
              // A running worker's failed rows: retried once their cause is
              // fixed, or one the provider refuses permanently accepted — a
              // retry of that fails again at every pass (review passes 1 and 2:
              // main's way out was lost). Under the key's own model, by --job
              // where it is not the shell's; not under a model change, which
              // refuses acceptance.
              const named = parseReembedKey(key);
              const keyEnv = named && named.model !== embModel ? `OB1_EMBEDDING_MODEL=${shellWord(named.model)} ` : "";
              const failedFix = (taker: string) =>
                `Once their cause is fixed, the retry_failed tool (work_type ${key}) puts the failed rows back to pending, which ${taker} takes${recordDiffers && keyEnv === "" ? "" : `; for one the provider refuses permanently, cd db && ${keyEnv}bun reembed.ts --url $DATABASE_URL${key === configuredKey ? "" : ` --job ${key}`} --accept-failed <thought-id…>`}.`;
              // Who runs re-embed under this key: the one answer every row reads
              // (brain-info.ts's reembedRunner, SMD-2679 PR 4b-2, review pass 4).
              const runner = reembedRunner(facts.workers?.heartbeats, key, configuredKey, recorded.embedding_model, embModel);
              // A re-embed follower run by hand, fresh on this key: between its
              // polls it holds no lease, and "finish it" would start a second
              // worker beside it (SMD-2679 PR 4b, as the consolidate row's).
              if (runner.by === "follower") {
                const follower = runner.beat;
                const words = `${key}: ${formatPassCounts(c)} — a follower is running this key (stamped ${ago(follower.ageS)} ago${follower.running && follower.waitingMidPass?.length ? ", waiting for the embedding provider mid-pass" : ""}): ${c.pending} pending${follower.running ? "" : " between its polls"}${l.expired ? `, ${l.expired} left by a worker that died, which its next poll reclaims` : ""}`;
                if (c.failed) add("re-embed pass", "warn", `${words}; ${c.failed} failed row(s) the running pass will not retry`, failedFix("the follower"));
                else add("re-embed pass", "ok", words);
                continue;
              }
              // The sleep scheduler, fresh, on its row's own key: it runs
              // re-embed first in each period with work, and between its
              // periods holds no lease (SMD-2679 PR 4b). Set aside, the key falls
              // to the record's own words below, as its sleep row says. A dead
              // worker's expired leases are its work too — it reclaims them when
              // it next works the key — so they add a clause and the reclaim, not
              // "finish it" beside it (SMD-3485). The scheduler's key is its
              // row's (`reembedJob`, review pass 5); a row without one runs no
              // re-embed (review pass 6).
              if (runner.by === "scheduler") {
                const sleeping = runner.beat;
                // Resting after a sleep its budget stopped, quiet alone wakes nothing: the next begins after a live call, as the sleep row says (review pass 2).
                const awake = sleeping.resting ? "awake, resting — the next sleep begins after a live call and the quiet" : "idle, no period running";
                const words = `${key}: ${formatPassCounts(c)} — the sleep scheduler runs this key, re-embed first in each period with work (stamped ${ago(sleeping.ageS)} ago; ${passWords(sleeping, "reembed", awake, runner.down !== null || runner.clears !== null)})`;
                // Its failed rows: retried once their cause is fixed, or one the
                // provider refuses permanently accepted — a retry of that fails
                // again, every period (review pass 1: main's way out was lost).
                const failedWords = c.failed ? `; ${c.failed} failed row(s) it will not retry` : "";
                const made = runner.clears ? `; set aside until ${runner.clears === "poll" ? "its next poll" : "its next sleep"} — the brain records this stack's model now, or none — and the next sleep with work takes this key up` : "";
                // A hand follower beside it: it refuses at its next poll and ends, so the key is not its for long (review pass 4).
                const conflict = runner.conflicts.length ? `; a re-embed follower run by hand runs beside it (${runner.conflicts.map((b) => b.job ?? b.key).join(", ")}), so it refuses at its next poll and ends` : "";
                const conflictFix = runner.conflicts.length ? " Stop that follower first, as the sleep row says, or the scheduler ends." : "";
                // A dead worker's expired claims: the scheduler reclaims them when it next works this key —
                // once re-embed runs again after a set-down, or the followers beside it, which end it,
                // stopped; those come first in the words and the fix (review passes 1 and 2).
                const beside = followersBeside(facts.workers?.heartbeats ?? [], sleeping);
                const workersBeside = beside.filter((b) => b.worker !== "reembed");
                const until = runner.down ? `, once re-embed runs again${beside.length ? " and the follower(s) beside it stop" : ""}` : besideWords(beside);
                const died = l.expired ? `; ${l.expired} left by a worker that died, which the scheduler reclaims when it next works this key${until}` : "";
                const diedFix = l.expired ? reclaim(key).trim() : "";
                if (runner.down) {
                  add("re-embed pass", "warn", `${words}; re-embed ${runner.down === "statement" ? "held until a restart" : `set down for ${sleeping.running ? "this" : "its last"} period`} (${runner.down})${failedWords}${conflict}${died}`,
                      fixOf(`${reembedDownRemedy(runner.down, false, sleeping.budget?.statementTimeoutS === 0).replace(/^./, (ch) => ch.toUpperCase())}. ${runner.down === "statement" ? "It is held until the scheduler restarts" : "The next period with work tries it again"}, with no second worker.`, c.failed ? failedFix("its next period") : "", conflictFix, died ? besideFix(workersBeside) : "", diedFix));
                } else if (c.failed || conflict || died) {
                  add("re-embed pass", "warn", `${words}${made}${failedWords}${conflict}${died}`, fixOf(c.failed ? failedFix("its next period") : "", conflictFix, died ? besideFix(workersBeside) : "", diedFix));
                } else {
                  add("re-embed pass", "ok", `${words}${made}`);
                }
                continue;
              }
              // A scheduler stopped or stale here takes the configured key up
              // again once started: the choice is named, not two workers (review
              // pass 3: "finish it" beside the sleep row's "start it again").
              const schedulerStopped = runner.by === "stopped";
              // Superseded: the key names a model or width that is not the
              // current one — the recorded model, or this server's when nothing
              // is recorded (as reembed.ts's --retire judges, so the two agree:
              // with no record a stale key fell to "finish it under X", which
              // would have re-embedded the corpus to X — SMD-1067's third review
              // pass); the COLUMN's width, before any record (a hand-edited
              // record must not make the one finishable key superseded — third
              // pass; before that, a missing width row made every width "other"
              // — SMD-1024's second review pass — then no width at all, then
              // this server's configured width, which a misconfigured server
              // made wrong — SMD-1067's first and second passes).
              const currentModelHere = recorded.embedding_model ?? embModel;
              const otherModel = named !== null && named.model !== currentModelHere;
              const widthHere = Number(columnWidth ?? recorded.embedding_dim ?? embDim);
              const otherWidth = named !== null && named.dim !== widthHere;
              // The tool's own flag, not a hand DELETE: it refuses the recorded
              // model's keys and a key with a live lease (SMD-1067).
              const retire = `retire its record: cd db && ${cmd("", ` --retire ${shellWord(key)}`)}`;
              if (otherModel) {
                // A switch that was abandoned or reverted: the recorded model
                // has moved on, so finishing this pass under the current shell
                // would write the wrong model's vectors — reembed.ts refuses
                // it. Either that switch is completed, or its record retired.
                // Judged before the configured key: a server still configured
                // for the model the record moved on from has THIS key, and its
                // operator has the same two choices — the first review pass's
                // "finish it" alone offered no way to let the revert stand
                // (third review pass).
                add("re-embed pass", "warn",
                    `${key}: ${formatPassCounts(c)} — a pass to ${named.model} @ ${named.dim}, which is ${recorded.embedding_model === undefined ? `not this server's model (${embModel}; nothing is recorded)` : `no longer the recorded model (${recorded.embedding_model} @ ${recorded.embedding_dim ?? widthHere})`}; its rows describe a switch that was abandoned or reverted`,
                    `Either finish that switch — cd db && ${cmd(`OB1_EMBEDDING_MODEL=${shellWord(named.model)} OB1_EMBEDDING_DIM=${named.dim} `, " --switch-model")} — or, if the revert stands, ${retire}`);
              } else if (key === configuredKey) {
                add("re-embed pass", "warn",
                    `the pass to ${embModel} @ ${embDim} has not finished: ${formatPassCounts(c)} — until it does, the rows it has not reached carry what they had before it (another model's vector, after --switch-model), and searches rank across the two${l.expired > 0 ? `; ${diedWords(l)}` : ""}`,
                    `${l.expired > 0 ? reclaim(key) : ""}${finishIt("", "", c, recordDiffers)}${schedulerStopped ? " Or start the sleep scheduler again (the sleep row), which runs it first in its next sleep with work — one or the other, not both." : ""}`);
              } else if (otherWidth) {
                // The same model at another width. Migration 006 keeps the
                // recorded width equal to the column's, so no run can finish
                // this: a width change is a schema migration that does not
                // exist, and reembed.ts refuses one. Only the record can go.
                add("re-embed pass", "warn",
                    `${key}: ${formatPassCounts(c)} — a pass to ${named.model} at ${named.dim} dimensions, where the column and the record are ${widthHere}; a width change is a schema migration that does not exist yet, so no run can finish this`,
                    `Nothing can complete it (reembed.ts refuses a width other than the column's); ${retire}`);
              } else {
                const envPrefix = named && named.model !== embModel ? `OB1_EMBEDDING_MODEL=${shellWord(named.model)} ` : "";
                add("re-embed pass", "warn",
                    `${key}: ${formatPassCounts(c)} — ${l.expired > 0 ? diedWords(l) : "a pass under this key stopped before it finished"}`,
                    `${l.expired > 0 ? reclaim(key) : ""}${finishIt(envPrefix, ` --job ${shellWord(key)}`, c, recordDiffers && envPrefix === "")}`);
              }
            }
            if (unfinished === 0) add("re-embed pass", "ok", "none unfinished");
          }
        } catch (e) {
          add("re-embed pass", "warn", `could not verify: ${(e as Error).message}`,
              "The check reads thought_work_claims and counts thoughts.");
        }

        /**
         * An unfinished consolidation pass (SMD-1294).
         * db/consolidate.ts is the third consumer of the claim table, under
         * keys with the consolidate: prefix (one per judge model and prompt
         * version), and its product is migration 029's proposal table. The
         * same rule as the re-embed check — a pass is unfinished while any
         * row under its key is pending, leased or failed — read from the same
         * counts; "not yet in the pool" is the worker's own pool rule, the
         * thoughts WITH entities and no row under the key, since a thought
         * without entities has no candidates and is not pooled. The queue a
         * pass leaves for a reviewer is the proposals row's, below (SMD-2680).
         */
        try {
          const { CONSOLIDATE_KEY_PREFIX, formatPassCounts, passUnfinished } = await import("../db/pass-keys.mjs");
          const [{ claimsPresent, proposalsPresent }] = await sql`
            SELECT to_regclass('thought_work_claims') IS NOT NULL AS "claimsPresent", to_regclass('supersession_proposals') IS NOT NULL AS "proposalsPresent"`;
          if (!claimsPresent) {
            add("consolidate pass", "skip", "not checked — thought_work_claims does not exist (migration 015 not applied)");
          } else if (!proposalsPresent) {
            add("consolidate pass", "skip", "not checked — supersession_proposals does not exist (migration 029 not applied)");
          } else {
            // The universe and "not yet in the pool" both come from migration
            // 029's consolidation_pool — the worker's own rule, one definition
            // — the second counted per key rather than subtracted: a thought
            // re-extracted to no entities keeps its claim row, and a
            // subtraction went negative (review pass 1; the second pass found
            // three copies of the rule and made it one).
            const rows = (await sql`
              SELECT work_type, status, count(*)::int AS c,
                     (SELECT count(*)::int FROM consolidation_pool(NULL)) AS thoughts, count(*) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now()))::int AS live,
                     count(*) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now())::int AS expired,
                     to_char(max(ttl_expires_at) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now())) AT TIME ZONE 'UTC', 'HH24:MI') AS live_until
              FROM thought_work_claims WHERE work_type LIKE ${CONSOLIDATE_KEY_PREFIX + "%"} GROUP BY work_type, status`) as
              ({ work_type: string; status: string; c: number; thoughts: number } & LeaseRow)[];
            const leases = leasesByKey(rows);
            const byKey = new Map<string, PassCounts>();
            for (const r of rows) {
              const c = byKey.get(r.work_type) ?? { thoughts: Number(r.thoughts), succeeded: 0, fellBack: 0, accepted: 0, failed: 0, claimed: 0, pending: 0, unpooled: Number(r.thoughts) };
              const n = Number(r.c);
              if (r.status === "succeeded") c.succeeded = n;
              else if (r.status === "failed") c.failed = n;
              else if (r.status === "claimed") c.claimed = n;
              else if (r.status === "pending") c.pending = n;
              byKey.set(r.work_type, c);
            }
            let unfinished = 0;
            for (const [key, c] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
              if (!passUnfinished(c)) continue;
              unfinished++;
              const [{ n: unpooled }] = await sql`SELECT count(*)::int AS n FROM consolidation_pool(${key})`;
              c.unpooled = Number(unpooled);
              // The key names who judged: the judge's model before the prompt
              // version, `<model>@p<n>`, or decide mode's decider and writer,
              // `<decider>+<writer>@p<n>d<m>` (SMD-3115). The command has to run
              // under that configuration, or consolidate.ts pools under another
              // key; the judge's own knobs since SMD-1901, so the remedy leaves
              // the extractor where it is. A key of this server's own models
              // needs none, whatever its versions, as before decide mode.
              const rest = key.slice(CONSOLIDATE_KEY_PREFIX.length);
              const decided = decideKeyModels(key);
              const judged = decided ? undefined : /^(.+)@p\d+$/.exec(rest)?.[1];
              // The key the scheduler runs now: this configuration's, whatever a
              // model name holds — the parse splits a `+` in a name wrongly
              // (review pass 2).
              const currentKey = key === consolidatePassKey(resolvedEmbed);
              const ownKey = currentKey || (resolvedEmbed.decider ? decided?.decider === resolvedEmbed.decider && decided.writer === judgeModel : judged === judgeModel);
              // The names are text read from the store, each printed as one shell word (review pass 5: unquoted, a
              // name with a space or a semicolon in it printed a command that ran something else).
              const envPrefix = ownKey ? ""
                : decided ? `OB1_CONSOLIDATE_DECIDER=${shellWord(decided.decider)} OB1_JUDGE_MODEL=${shellWord(decided.writer)} `
                : judged ? `${resolvedEmbed.decider ? "OB1_CONSOLIDATE_DECIDER= " : ""}OB1_JUDGE_MODEL=${shellWord(judged)} ` : "";
              const counts = formatPassCounts(c).replace(/ thoughts — /, " thoughts with entities — ");
              // Running: a worker holds a live lease, or the key's follower
              // stamped a fresh heartbeat and has not ended — between its polls
              // it holds none (SMD-2423, SMD-2261 item 7). An ok row, with no
              // remedy that would start a second worker.
              const l = leases.get(key) ?? NO_LEASES;
              const beat = facts.workers?.heartbeats.find((h) => h.worker === "consolidate" && h.job === key);
              const follower = beat && !beat.stale && !beat.ended ? beat : undefined;
              // The sleep scheduler, fresh, on this server's own key (SMD-1794):
              // heartbeat:sleep carries no job, so only the key this server's
              // configuration names can be its (SMD-2678's own row can match
              // the scheduler's), decide mode's included (SMD-3115).
              const sleeping = ownKey
                ? facts.workers?.heartbeats.find((h) => h.worker === "sleep" && !h.stale && !h.ended)
                : undefined;
              // A follower killed outright leaves its claims' leases live until
              // they lapse (900 s by default) while its heartbeat goes stale: the
              // heartbeat is the fresher word, so the row says the follower is
              // gone rather than "running" beside a workers row that says it is
              // (review pass 3, a walkthrough) — unless the scheduler is asleep,
              // whose own claims those live leases may be, beside an old
              // workers-profile row (SMD-1794 review pass 3).
              if (beat && !follower && l.live > 0 && !sleeping?.running) {
                add("consolidate pass", "warn",
                    `${key}: ${counts} — its follower is not running (the workers row says so), and ${l.live} claim(s) it held keep live leases until ${l.liveUntil ?? "they lapse"} UTC`,
                    `Start it again as the workers row says: it reclaims them once their leases lapse; the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now.`);
                continue;
              }
              if (l.live > 0 || follower) {
                const followerWords = follower
                  ? `a follower is running this key (stamped ${ago(follower.ageS)} ago${follower.running && follower.waitingMidPass?.length ? ", waiting for the provider mid-pass" : ""}): ${c.pending} pending${follower.running ? "" : " between its polls"}${l.expired ? `, ${l.expired} left by a worker that died, which its next poll reclaims` : ""}`
                  : "";
                const r = runningRow(key, c, `${key}: ${counts} — ${l.live > 0 ? runningWords(l, c) : followerWords}`);
                add("consolidate pass", r.status, r.detail, r.fix);
                continue;
              }
              // An earlier prompt or decide version of this judge's key, which
              // ownKey also matches: no worker runs it any more — consolidate.ts
              // has no --job, and runs the current key as the scheduler does —
              // whether a scheduler runs here or not. Said so, with nothing to
              // finish or retry, its expired claims and failed rows included
              // (SMD-3485 review passes 1 to 3: it read as the scheduler's, and
              // "Finish it" ran the current key, beside it where it ran).
              if (ownKey && !currentKey) {
                add("consolidate pass", "ok", `${key}: ${counts} — an earlier prompt or decide version's pool, which no worker runs any more: consolidate.ts and the sleep scheduler judge these thoughts under ${consolidatePassKey(resolvedEmbed)}, nothing here to finish or retry${l.expired ? `; ${l.expired} claim(s) left by a worker that died, which nothing takes up` : ""}`);
                continue;
              }
              // No lease live, no follower: the sleep scheduler works the key it
              // runs now between its periods — its followers stamp through
              // heartbeat:sleep, and idle it holds no lease. The row is its, with
              // no remedy that starts a worker beside it, where it would read
              // stopped (an old workers-pass row included). A dead worker's
              // expired leases are its work too — it reclaims them when it next
              // works the key — so they add a clause and the reclaim, not "finish
              // it" beside it (SMD-3485; SMD-1794's review pass 2 had left them
              // their words below).
              if (sleeping) {
                const beside = followersBeside(facts.workers?.heartbeats ?? [], sleeping);
                const died = l.expired ? `; ${l.expired} left by a worker that died, which the scheduler reclaims when it next works this key${besideWords(beside)}` : "";
                const diedFix = l.expired ? fixOf(besideFix(beside), reclaim(key)) : "";
                const words = `${key}: ${counts} — the sleep scheduler runs this key (stamped ${ago(sleeping.ageS)} ago; ${passWords(sleeping, "consolidate", "idle, no period running")})`;
                if (sleeping.outcome === "failed") {
                  const failedRows = c.failed ? ` The retry_failed tool (work_type ${key}) puts its ${c.failed} failed row(s) back to pending once their cause is fixed.` : "";
                  // Waiting mid-pass, the cause is the provider, by the row's own word (SMD-2905) — consolidation's wait,
                  // not another pass's, the subject sweep's on the same chat endpoint among them (SMD-3306 PR 6b-2).
                  add("consolidate pass", "warn", `${words}, and its last pass failed${died}`,
                      fixOf(sleeping.running && sleeping.waitingMidPass?.includes("consolidate")
                        ? `The provider stopped answering mid-pass — check it, and the model provider rows here (--deep probes chat); the scheduler's pass goes on by itself once it answers, with no second worker.${failedRows}`
                        : `The scheduler's log says why — a pass refused at its start, which it retries, or the provider kept failing — with no second worker.${failedRows}`, diedFix));
                } else {
                  const r = runningRow(key, c, words, died);
                  if (l.expired) add("consolidate pass", "warn", r.detail, fixOf(r.fix ?? "", diedFix));
                  else add("consolidate pass", r.status, r.detail, r.fix);
                }
                continue;
              }
              // A follower of this key that stopped or went stale: the workers
              // row names its restart, which finishes the pass — a one-shot run
              // here as well would be a second remedy, and a second worker
              // (review pass 2).
              const stoppedFollower = facts.workers?.heartbeats.some((h) => h.worker === "consolidate" && h.job === key);
              const failedNote = c.failed ? ` (--retry-failed for the ${c.failed} failed row(s) once their cause is fixed)` : "";
              add("consolidate pass", "warn",
                  `${key}: ${counts} — ${l.expired > 0 ? diedWords(l) : "a consolidation pass under this key stopped before it finished"}`,
                  `${l.expired > 0 ? reclaim(key) : ""}${stoppedFollower
                    ? `Its follower is not running: start it again as the workers row says${failedNote}; it finishes the pass.`
                    : `Finish it: cd db && ${envPrefix}bun consolidate.ts --url $DATABASE_URL${failedNote}; ${envPrefix}bun consolidate.ts --url $DATABASE_URL --status shows where it stands.`}`);
            }
            if (unfinished === 0) add("consolidate pass", "ok", `none unfinished`);
          }
        } catch (e) {
          add("consolidate pass", "warn", `could not verify: ${(e as Error).message}`,
              "The check reads thought_work_claims and consolidation_pool().");
        }

        // The review queue (SMD-2680): what consolidation proposed and nobody
        // has decided, from the record's own read (brain-info.ts), so this row,
        // brain_info and keyed /health say one thing. A backlog, not a broken
        // brain: it warns once the oldest pending row has waited past the
        // threshold, and never fails. Relations are not here — nothing waits
        // on one.
        {
          const p = facts.proposals;
          const knob = proposalsWarnDays(env.OB1_PROPOSALS_WARN_DAYS);
          if (p === null) {
            const u = facts.unread.proposals;
            if (!u) add("proposals", "skip", "no supersession_proposals — migration 029 is not applied.");
            // The queue's read touches supersession_proposals alone.
            else if (u.reason === "refused")
              add("proposals", "warn", `could not verify: ${u.message}`,
                  "Grant the server's role SELECT on supersession_proposals — the server group's row (SMD-2680): cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture,server (db/README.md, Grants for a capturing role).");
            else if (u.reason === "invisible")
              add("proposals", "warn", `could not verify: ${u.message}`, "Put that schema on the server role's search_path (ALTER ROLE … SET search_path), or GRANT USAGE on it.");
            else add("proposals", "warn", `could not verify: ${u.message}`,
                     u.reason === "timeout"
                       ? "A migration or a long transaction may hold supersession_proposals, or the scan outran the statement cap; run preflight again once it has finished."
                       : "The check reads supersession_proposals; the message says why it failed.");
          } else {
            // The board pairs are a read of their own (review pass 2): one
            // that did not answer is said, never shown as none (review pass
            // 3), and a refusal — the function's EXECUTE, or a table 079's
            // predicate reads — warns with its grant.
            const bu = facts.unread["proposals.boardPairs"];
            const denied = bu?.reason === "refused" ? deniedObject(bu.message) : null;
            const boardFix = bu?.reason !== "refused" ? null
              : denied?.kind === "function"
                ? `GRANT EXECUTE ON FUNCTION ${denied.name}(jsonb, jsonb) TO <the server's role>; — PUBLIC holds it unless a REVOKE took it (079).`
                : `Grant the server's role SELECT on ${denied?.name ?? "thoughts and thought_facets"} — the capture group's rows: cd db && bun migrate.ts --url <the owner's connection string> --grant <role> --groups capture,server (db/README.md, Grants for a capturing role).`;
            const board = bu
              ? `; board pairs not counted (${bu.reason === "refused" ? bu.message : bu.reason === "timeout" ? "not read in time" : bu.reason === "deadline" ? "not read before the deadline" : bu.message})`
              : p.boardPairs ? `; ${p.boardPairs} pair two tickets the board does not link` : "";
            // A judge-mode server's pass leaves a stale proposal on a pair that holds an undecided settled part to a
            // decide-mode pass: it neither judges the pair, settles the proposal nor pools its thought for it
            // (SMD-4446 PR 2b-2, review pass 5: this row said of every stale proposal that the next pass settles
            // it, and that pass, run twice, left them). Counted where this server runs judge mode and its role may
            // read the parts, with the bound the census reads to; a read that fails says nothing more than before.
            let staleLeft = 0;
            if (p.stale > 0 && !resolvedEmbed.decider) {
              try {
                const [store] = (await sql.unsafe(PARTS_STORE_SQL)) as PartsStoreRow[];
                if (store?.has && store.reads) {
                  const [l] = (await sql.unsafe(`SELECT count(*)::int AS n FROM (SELECT 1 FROM public.supersession_proposals p WHERE p.status = 'stale' AND ${pairHoldsPartSql("p")} LIMIT 10001) x`)) as { n: number }[];
                  staleLeft = Math.min(Number(l.n), p.stale);
                }
              } catch { /* said as before */ }
            }
            const NEXT_PASS = "replaces one it finds in conflict again and settles one it does not";
            const LEFT = "on a pair that holds an undecided settled part: this server's judge-mode pass leaves those to a decide-mode pass";
            const stale = !p.stale ? ""
              : staleLeft === 0 ? `; ${p.stale} stale (${STALE_WHY}; the next pass ${NEXT_PASS})`
              : staleLeft === p.stale ? `; ${p.stale} stale (${STALE_WHY}, each ${LEFT}, which ${NEXT_PASS})`
              : `; ${p.stale} stale (${STALE_WHY}; the next pass ${NEXT_PASS}, but for ${staleLeft} ${LEFT})`;
            const settles = staleLeft === 0 ? "the next pass settles them" : staleLeft === p.stale ? "a decide-mode pass settles them" : "the next pass settles the others, and a decide-mode pass those";
            const words = p.pending === 0
              ? `none pending${stale}`
              : `${p.pending} pending review, the oldest judged ${p.oldestPendingS === null ? "at an unknown time" : `${ago(p.oldestPendingS)} ago`}${board}${stale}`;
            const old = p.pending > 0 && p.oldestPendingS !== null && p.oldestPendingS > knob.days * 86400;
            const review = `cd db && bun consolidate.ts --url $DATABASE_URL --list${p.stale ? " (--list stale for the stale ones)" : ""}, or the list_supersession_proposals tool, then --accept or --reject each`;
            // A knob that is not whole days and a refused board count warn on
            // their own; an old queue still says so beside them, with its remedy.
            const backlog = `A backlog, not a fault: review them — ${review}. OB1_PROPOSALS_WARN_DAYS (${knob.days}) sets how long after its verdict a proposal may wait before this row warns; a pass that re-judges a stale proposal restarts its clock.`;
            const knobFix = knob.problem ? `Set OB1_PROPOSALS_WARN_DAYS to whole days, 1 to 3650, or unset it for ${PROPOSALS_WARN_DAYS}.` : null;
            // The remedies in the detail's order: the board, the backlog, the knob (review pass 4).
            const fixes = [boardFix, old ? backlog : null, knobFix].filter((f): f is string => f !== null);
            const detail = `${words}${old ? ` — unreviewed past ${knob.days} day(s)` : ""}${knob.problem ? `${old ? ";" : " —"} ${knob.problem}, so ${PROPOSALS_WARN_DAYS} days are used` : ""}`;
            if (fixes.length) add("proposals", "warn", detail, fixes.join(" "));
            // Stale alone: the next pass settles them, or a decide-mode pass those this server's pass leaves
            // (`settles`), and --list stale shows each with the decision it takes (review pass 5).
            else add("proposals", "ok", p.pending > 0 ? `${words} — review with ${review}`
              : p.stale > 0 ? `${words} — ${settles}; to decide one sooner, cd db && bun consolidate.ts --url $DATABASE_URL --list stale shows each with its --accept or --reject`
              : words);
          }
        }

        // The settled parts' queue (SMD-4446 PR 3a-3, migration 151): what a decide-mode pass recorded and no
        // reviewer has decided. A queue, not a fault: a pending or a stale part never warns. Which parts wait for
        // the pass, and for what, is the lineage row's.
        //
        // The row is decided in one function, settledPartsCheck (brain-info.ts), whose docblock is the account of
        // every state: what it is given here is this run's own question to the catalog, whether the table stands in
        // public, put after the ledger was read; whether that ledger records 151, or why it was not read; the
        // record's read of the queue; and the by-the-ledger remedy.
        //
        // How it came to ask so. Review pass 3: a table not there while the ledger records 151 read "migration 151
        // not applied", a skip with no remedy. Review pass 4: the table's absence was taken from the record's
        // catalog read, made before the ledger's, so a preflight that overlapped the migrator's commit of 151 failed
        // a brain mid-migration, and a namesake outside public sent a brain with no table of its own to the search
        // path's warning. Review pass 5: a question that failed, and one that found a table the record had not,
        // each fell to "not applied", and three of the arms were held by no row; the arms left this block for the
        // function.
        {
          const stands = await sql.unsafe(`SELECT to_regclass('public.settled_parts') IS NOT NULL AS has_t`)
            .then((r): boolean | { error: string } => (r as { has_t: boolean }[])[0]?.has_t === true, (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
          // The decision's forms (SMD-4446 PR 3b-2): the seven-argument one this server calls, and how many of the
          // name stand in public. A question that fails leaves the row the queue's alone.
          const decision = await sql.unsafe(`
              SELECT to_regprocedure('public.review_settled_part(uuid, text, text, jsonb, boolean, text, timestamptz)') IS NOT NULL AS current,
                     (SELECT count(*)::int FROM pg_proc w JOIN pg_namespace wn ON wn.oid = w.pronamespace WHERE wn.nspname = 'public' AND w.proname = 'review_settled_part') AS forms`)
            .then((r) => (r as { current: boolean; forms: number }[])[0], () => undefined);
          const r = settledPartsCheck({
            stands,
            recorded: ledger.has("151") ? true : ledgerPresent && !ledgerRead ? { unread: whyUnread } : false,
            queue: facts.settledParts, unread: facts.unread.settledParts,
            remedy: ledgerRemedy("151", APPLY_151),
            ...(decision ? { decision: { current: decision.current === true, forms: Number(decision.forms), recorded: ledger.has(PART_DECISIONS_FILE.slice(0, 3)) ? true : ledgerPresent && !ledgerRead ? { unread: whyUnread } : false, remedy: APPLY_PART_DECISIONS } } : {}),
          });
          add("settled parts", r.status, r.detail, r.fix);
        }

        /**
         * An unfinished re-tag pass (SMD-2298 PR 3a). db/retag.ts is the claim
         * table's fourth consumer, under keys with the retag: prefix (one per
         * metadata model and prompt version); its first writing run records
         * its key in ob1_config.retag_key, and rebuild_derived requeues a
         * stale tags row under that key (150). The re-embed and consolidate
         * rows' rule: a pass is unfinished while a row under its key is
         * pending, leased or failed. "Not yet in the pool" is the worker's own
         * backlog, db/pass-keys.mjs's RETAG_BACKLOG_SQL, one definition. A live
         * lease, or a follower's fresh heartbeat for the key (PR 4a-2), is a
         * run in progress — but a live lease beside the key's follower row
         * stale or ended is a follower gone, its leases named for release; the
         * sleep scheduler's run of it (PR 4b-3) is read here since PR 4b-4 — a
         * fresh scheduler row naming the key (retagJob) is the run, its leases
         * and its pool its, and the backlog its next period's — so otherwise
         * pending rows wait for a run: one that stopped, or a text move's
         * rebuild requeued them (150), which nothing here tells apart. An
         * earlier key's pool with no live lease and no follower running it is
         * no worker's and counts as nothing unfinished. With nothing
         * unfinished, a backlog waiting for a run is said beside "none
         * unfinished": the lineage row counts its kinds (review pass 1: an
         * earlier pool hid it for good, and every pending row read as a run
         * that stopped). Since PR 3b the recorded key is the tags' target
         * recipe, and a row under another recipe is behind it: where this
         * server tags captures under another key than the one recorded, a line
         * says what follows (each capture behind it; a plain run here refused,
         * the switch the way forward; or the tree that recorded the key named).
         */
        try {
          const { RETAG_BACKLOG_AS_KEY_SQL, RETAG_BACKLOG_SQL, RETAG_KEY_PREFIX, formatPassCounts, parseRetagKey, passUnfinished, retagKey } = await import("../db/pass-keys.mjs");
          const { METADATA_PROMPT_VERSION } = await import("./metadata.ts");
          const [{ claimsPresent, marksPresent, configPresent }] = await sql`
            SELECT to_regclass('thought_work_claims') IS NOT NULL AS "claimsPresent",
                   EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('derivations') AND attname = 'stale_since' AND NOT attisdropped) AS "marksPresent",
                   to_regclass('ob1_config') IS NOT NULL AS "configPresent"`;
          if (!claimsPresent) {
            add("retag pass", "skip", "not checked — thought_work_claims does not exist (migration 015 not applied)");
          } else if (!marksPresent) {
            add("retag pass", "skip", "not checked — derivations.stale_since does not exist (migration 063 not applied)");
          } else {
            const recorded: string | null = configPresent
              ? ((await sql`SELECT NULLIF(value, '') AS key FROM ob1_config WHERE key = 'retag_key'`) as { key: string | null }[])[0]?.key ?? null
              : null;
            const serverKey = retagKey(metaModel, METADATA_PROMPT_VERSION);
            const rows = (await sql`
              SELECT work_type, status, count(*)::int AS c,
                     count(*) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now()))::int AS live,
                     count(*) FILTER (WHERE status = 'claimed' AND ttl_expires_at < now())::int AS expired,
                     to_char(max(ttl_expires_at) FILTER (WHERE status = 'claimed' AND NOT (ttl_expires_at < now())) AT TIME ZONE 'UTC', 'HH24:MI') AS live_until
              FROM thought_work_claims WHERE work_type LIKE ${RETAG_KEY_PREFIX + "%"} GROUP BY work_type, status`) as
              ({ work_type: string; status: string; c: number } & LeaseRow)[];
            const leases = leasesByKey(rows);
            const byKey = new Map<string, PassCounts>();
            for (const r of rows) {
              const c = byKey.get(r.work_type) ?? { thoughts: 0, succeeded: 0, fellBack: 0, accepted: 0, failed: 0, claimed: 0, pending: 0, unpooled: 0 };
              const n = Number(r.c);
              if (r.status === "succeeded") c.succeeded = n;
              else if (r.status === "failed") c.failed = n;
              else if (r.status === "claimed") c.claimed = n;
              else if (r.status === "pending") c.pending = n;
              byKey.set(r.work_type, c);
            }
            type RetagBacklog = { missing: number; marked: number; stale: number; recipe: number; fallback: number; unpooled: number; due: number };
            // With no key recorded, a run under `key` records it before it pools: its backlog is the one with `key` the
            // target (PR 3b review pass 2: the recorded key's, none, had stood in for it, the run's recipe rows left out).
            const backlogOf = async (key: string) => ((await sql.unsafe(recorded === null ? RETAG_BACKLOG_AS_KEY_SQL : RETAG_BACKLOG_SQL, [key])) as RetagBacklog[])[0];
            // How a run reaches a key from this tree: under the key's own model, which the server's knob may name
            // otherwise. A key at another prompt version is not this tree's to run, its extractor writing its own: an
            // older one is left by --switch-key, a newer one is a newer tree's, which a switch here would take back. A
            // key db/retag.ts never makes (hand-set: --job refuses its shape) no run is under (review pass 1: a plain
            // run, refused, was named for it, and --switch-key for a newer tree's). `reclaims`: whether a pass claims
            // under the key again, so an expired lease's reclaim is true of it — the newer tree's does; no pass takes up
            // an older version's or a hand-set key's (review pass 2). `target`: the key the run it names records, whose
            // backlog the none-unfinished line counts (PR 3b review pass 3).
            const runUnder = (key: string): { prefix: string } | { words: string; reclaims: boolean; target: string } => {
              const parsed = parseRetagKey(key);
              if (parsed === null) {
                return { reclaims: false, target: serverKey, words: `${key} is not a key db/retag.ts makes (retag:<model>@p<version>), so no run is under it: cd db && bun retag.ts --url $DATABASE_URL --switch-key records ${serverKey}, and the backlog is re-tagged under it.` };
              }
              if (parsed.promptVersion > METADATA_PROMPT_VERSION) {
                return { reclaims: true, target: key, words: `${key} was recorded by a tree whose tag prompt is version ${parsed.promptVersion}, newer than this tree's ${METADATA_PROMPT_VERSION}: run db/retag.ts from that tree. A --switch-key here would re-tag the backlog back at version ${METADATA_PROMPT_VERSION}.` };
              }
              if (parsed.promptVersion < METADATA_PROMPT_VERSION) {
                return { reclaims: false, target: serverKey, words: `This tree's tag prompt is version ${METADATA_PROMPT_VERSION}, so a run here re-tags under ${serverKey}, which needs --switch-key: it records the new key, and the backlog is re-tagged under it.` };
              }
              return { prefix: parsed.model !== metaModel ? `OB1_METADATA_MODEL=${shellWord(parsed.model)} ` : "" };
            };
            let unfinished = 0;
            // The key a follower runs here (the workers row's K, review pass 5), and a re-tag follower's row that is no
            // longer stamping, under any key: where one is, the workers row says how the follower starts again, and a
            // one-shot run named here as well would be a second worker.
            const followerKey = recorded ?? serverKey;
            const followerGone = (facts.workers?.heartbeats ?? []).some((h) => h.worker === "retag" && !freshBeat(h));
            // The sleep scheduler, fresh, running `key` (SMD-2298 PR 4b-4): its row names the key it runs (retagJob, PR
            // 4b-2), so no configuration is read to guess it, as the consolidate row must. Its followers stamp through its
            // row, so a pool it works is its, with no remedy that starts a worker beside it.
            const sleepRow = sleepBeatOf(facts.workers?.heartbeats ?? []);
            const schedulerOn = (key: string): WorkerHeartbeat | undefined =>
              sleepRow !== undefined && freshBeat(sleepRow) && sleepRow.retagJob === key ? sleepRow : undefined;
            // Whether the scheduler takes re-tag (sleepTakesRetag), and the key it runs: a fresh row's own, a stopped one's
            // start under this configuration's.
            const schedTakes = sleepTakesRetag(sleepRow);
            const schedFresh = sleepRow !== undefined && freshBeat(sleepRow);
            const schedKey = !schedTakes ? undefined : schedFresh ? sleepRow!.retagJob : serverKey;
            // Held (key) by the record, as the scheduler reads it at its next poll, not by its row's last word: a hold the
            // row carries past a --switch-key the sleep row reads lifted, and a stopped row's start holds whatever its last
            // word was (review pass 2, walkthrough: the row's word, read here, said held beside the sleep row's lift).
            const schedHeld = schedTakes && recorded !== null && recorded !== schedKey;
            const schedHeldWords = `ob1_config.retag_key records ${recorded}, not ${schedKey}, the key the scheduler runs${schedFresh ? "" : " once started again"}`;
            // A key a follower can run: its model name one a row carries, which retag.ts --follow refuses otherwise — a
            // one-shot run is not refused (review pass 2: the rows sent the operator to each other under an unfit name).
            const follows = (k: string): boolean => {
              const pk = parseRetagKey(k);
              return pk !== null && retagKeyUnfit(pk.model, pk.promptVersion) === null;
            };
            for (const [key, c] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
              if (!passUnfinished(c)) continue;
              c.unpooled = Number((await backlogOf(key)).unpooled);
              // The universe: what the key pooled, and the backlog not pooled under it (a re-tag is no corpus-wide pass).
              c.thoughts = c.succeeded + c.failed + c.claimed + c.pending + c.unpooled;
              const counts = formatPassCounts(c).replace(/ thoughts — /, " thoughts pooled or behind their tags — ");
              const l = leases.get(key) ?? NO_LEASES;
              // A follower of this key (SMD-2298 PR 4a-2), as the consolidate row reads one (SMD-2423, SMD-2261 item 7):
              // running while it holds a live lease or its fresh heartbeat has not ended — between its polls it holds
              // none. One killed outright leaves its claims' leases live while its row goes stale: the row is the
              // fresher word, so the follower reads gone, not running.
              const beat = facts.workers?.heartbeats.find((h) => h.worker === "retag" && h.job === key);
              const follower = beat && freshBeat(beat) ? beat : undefined;
              const sleeping = schedulerOn(key);
              // Live leases beside a stale hand follower's row are the scheduler's while it works this key, not a follower
              // gone (PR 4b-3 review pass 1's carried note: the row offered the release of the scheduler's own leases).
              if (beat && !follower && l.live > 0 && !sleeping?.running) {
                unfinished++;
                const how = runUnder(key);
                // Under another key than K no start here runs this pool again (review pass 5): its leases lapse, or are
                // returned; under K, the follower's start reclaims them.
                add("retag pass", "warn",
                    `${key}: ${counts} — its follower is not running (the workers row says so), and ${l.live} claim(s) it held keep live leases until ${l.liveUntil ?? "they lapse"} UTC`,
                    // Beside a scheduler that takes re-tag the follower is retired, as the workers row says, not started
                    // (review pass 2, walkthrough: the first pass mended this in the no-lease branch alone). No row of a
                    // follower under a model name no row carries is read, so this branch never meets one.
                    key === followerKey && schedTakes
                      ? `The sleep scheduler takes re-tag here${schedFresh ? "" : " once it is started again"} and will not run beside a re-tag follower: retire the follower's row as the workers row says, rather than start it. The leases lapse on their own, or the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now${key === schedKey ? `; the scheduler then re-tags the pool${schedHeld ? ", once its key hold is settled (the sleep row)" : ""}` : ""}.`
                    // Under a key no follower of this tree runs (another prompt version, hand-set), the workers row points
                    // here: the leases' release and the run that key takes (review pass 3: the rows pointed at each other).
                    : key === followerKey && "words" in how
                      ? `No follower here runs ${key}: the leases lapse on their own, or the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now. ${how.words}`
                    : key === followerKey
                      ? `Start it again as the workers row says: it reclaims them once their leases lapse; the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now.`
                      : `${key} is an earlier key than ${followerKey}, which no start here runs again: the leases lapse on their own, or the release_stale_leases tool (work_type ${key}, include_live with the worker_id worker_status names) returns them now.`);
                continue;
              }
              // A follower still running an earlier key than K — started before a --switch-key elsewhere: it reads the
              // recorded key only at its start, so it goes on tagging what stands behind K (review pass 5).
              if (follower && key !== followerKey) {
                unfinished++;
                add("retag pass", "warn",
                    `${key}: ${counts} — a follower still runs ${key} (stamped ${ago(follower.ageS)} ago), not ${followerKey}, the key a follower here runs: what it tags stands behind ${followerKey}`,
                    `Stop it (its log names it); the workers row then says how the follower under ${followerKey} starts.`);
                continue;
              }
              if (l.live > 0 || follower) {
                unfinished++;
                const followerWords = follower
                  ? `a follower is running this key (stamped ${ago(follower.ageS)} ago${follower.running && follower.waitingMidPass?.length ? ", waiting for the provider mid-pass" : ""}): ${c.pending} pending${follower.running ? "" : " between its polls"}${l.expired ? `, ${l.expired} left by a worker that died, which its next poll reclaims` : ""}`
                  : "";
                const r = runningRow(key, c, `${key}: ${counts} — ${l.live > 0 ? runningWords(l, c) : followerWords}`);
                add("retag pass", r.status, r.detail, r.fix);
                continue;
              }
              // No live lease, no follower: the scheduler works the key it runs between its periods (PR 4b-4), as the
              // consolidate row reads it — its pool its, with no "finish it" beside it, and a dead worker's expired leases
              // its to reclaim when it next works the key.
              if (sleeping) {
                const beside = [...followersBeside(facts.workers?.heartbeats ?? [], sleeping), ...handFollowersOf(facts.workers?.heartbeats ?? [], "retag")];
                const died = l.expired ? `; ${l.expired} left by a worker that died, which the scheduler reclaims when it next works this key${besideWords(beside)}` : "";
                const diedFix = l.expired ? fixOf(besideFix(beside), reclaim(key)) : "";
                const words = `${key}: ${counts} — the sleep scheduler runs this key (stamped ${ago(sleeping.ageS)} ago; ${passWords(sleeping, "retag", "idle, no period running")})`;
                unfinished++;
                if (schedHeld) {
                  add("retag pass", "warn", `${words}${died}`, fixOf(`The scheduler holds re-tag (key): ${schedHeldWords}, and it re-tags nothing until that is settled — the sleep row says the ways out.`, diedFix));
                } else if (sleeping.outcome === "failed") {
                  const failedRows = c.failed ? ` The retry_failed tool (work_type ${key}) puts its ${c.failed} failed row(s) back to pending once their cause is fixed.` : "";
                  add("retag pass", "warn", `${words}, and its last pass failed${died}`,
                      fixOf(sleeping.running && sleeping.waitingMidPass?.includes("retag")
                        ? `The provider stopped answering mid-pass — check it, and the model provider rows here (--deep probes chat); the scheduler's pass goes on by itself once it answers, with no second worker.${failedRows}`
                        : `The scheduler's log and the sleep row say why — re-tag set down for a period, a pass refused at its start, or the provider kept failing — with no second worker.${failedRows}`, diedFix));
                } else {
                  const r = runningRow(key, c, words, died);
                  if (l.expired) add("retag pass", "warn", r.detail, fixOf(r.fix ?? "", diedFix));
                  else add("retag pass", r.status, r.detail, r.fix);
                }
                continue;
              }
              // A key other than the recorded one: a pool a --switch-key left (PR 2's record names it). db/retag.ts runs
              // the recorded key, refusing any other without --switch-key, and rebuild_derived feeds it: nothing finishes
              // this one, so it is said, with no remedy that would switch back.
              if (recorded !== null && key !== recorded) {
                add("retag pass", "ok", `${key}: ${counts} — an earlier key's pool, which no worker runs any more: db/retag.ts and rebuild_derived re-tag under ${recorded} (ob1_config.retag_key), nothing here to finish or retry`);
                continue;
              }
              unfinished++;
              const how = runUnder(key);
              // The flag in a sentence of its own, so the command pastes as it is (review pass 1).
              const failedNote = c.failed ? ` Once their cause is fixed, --retry-failed returns the ${c.failed} failed row(s) to the pool first.` : "";
              // A follower of this key that stopped or went stale: the workers row names its restart, which finishes the
              // pass — a one-shot run here as well would be a second worker (the consolidate row's rule).
              // Beside a scheduler that takes re-tag (stopped, or held on another key) a hand follower is no restart — the
              // workers row retires it (review pass 1: this said start it, the workers row retire it): a stopped scheduler
              // re-tags its own key's pool once started, and any other key's pool a one-shot run finishes, no follower.
              // Beside a scheduler held on the record, its ways out, the sleep row's — not a switch under the shell's model
              // (review pass 2, walkthrough: two commands for one switch).
              const finish = schedHeld ? `The sleep scheduler holds re-tag (key): ${schedHeldWords} — the sleep row says the ways out.${failedNote}`
                : "words" in how ? how.words
                : schedTakes && !schedFresh && key === schedKey ? `The sleep scheduler re-tags it once it is started again (the sleep row)${beat || followerGone ? "; a hand follower's row beside it is retired, as the workers row says" : ""}.${failedNote}`
                : (beat || followerGone) && !schedTakes && follows(key) ? `Its follower is not running: start it again as the workers row says; it finishes the pass.${failedNote}`
                : `Finish it: cd db && ${how.prefix}bun retag.ts --url $DATABASE_URL; ${how.prefix}bun retag.ts --url $DATABASE_URL --status shows where it stands.${failedNote}`;
              const waiting = c.pending > 0
                ? `${c.pending} pending row(s) wait for a run under this key: one that stopped, or a text move's rebuild requeued them`
                : `a run under this key left ${c.failed} failed row(s)`;
              const reclaims = l.expired > 0 && ("prefix" in how || how.reclaims);
              add("retag pass", "warn", `${key}: ${counts} — ${l.expired > 0 ? diedWords(l) : waiting}`, fixOf(reclaims ? reclaim(key) : "", finish));
            }
            if (unfinished === 0) {
              // With none recorded, a scheduler that takes re-tag records its own key (schedKey: a running one's retagJob, a
              // stopped one's start under this configuration) at its first period, the count's target then (review pass 3:
              // counted under the api's, it was not what the scheduler re-tags).
              const key = recorded ?? schedKey ?? serverKey;
              const how = runUnder(key);
              // An older prompt version's key or a hand-set one: the count is this server's key's, which a follower of
              // `key` pools none of — its switch, or a held scheduler's ways out (review pass 3: review pass 1 put the
              // follower ahead of the switch too).
              const switchFirst = "words" in how && how.target !== key;
              // The count is the run's the remedy names: a switch's records this server's key, so its backlog is the one
              // with that key the target (PR 3b review pass 3: the recorded key's stood beside a switch).
              const b = switchFirst
                ? ((await sql.unsafe(RETAG_BACKLOG_AS_KEY_SQL, [how.target])) as RetagBacklog[])[0]
                : await backlogOf(key);
              const behind = Number(b.missing) + Number(b.marked) + Number(b.stale) + Number(b.recipe) + Number(b.fallback);
              // With no key recorded the count is a first run's, this server's key the target (backlogOf), and the rows
              // behind it by their recipe alone are named (PR 3b review passes 1 and 2).
              const words = `none unfinished; ${behind} thought(s) behind their tags wait for a run${recorded === null ? ` (none has run here: ob1_config.retag_key is unset${Number(b.recipe) > 0 ? `; a first run records ${key}, ${b.recipe} of them behind it by their tags' recipe alone` : ""})` : ""}`;
              // A follower of the key takes the backlog at its next poll; one stopped, at its restart — not a one-shot run
              // beside it, a second worker (review pass 1: the line named the run whatever the follower did).
              const beat = facts.workers?.heartbeats.find((h) => h.worker === "retag" && h.job === key);
              // The scheduler that takes re-tag re-tags the backlog (PR 4b-4): a running one on this key — its claims each
              // poll, the rest at a rescan of its pools or a period other work begins — held, once its key is settled; a
              // stopped one, once started again.
              const sched = schedTakes ? sleepRow : undefined;
              // Held, by the record (review pass 2): said whatever key the count is under. Not held, the record is its key,
              // or none is — its first period records its own, which the api's may not be (review pass 2, walkthrough: a
              // hand run was named, which records the api's key and holds the scheduler).
              const schedWords = sched === undefined ? null
                : schedHeld ? `the sleep scheduler holds re-tag (key)${schedFresh ? "" : " once it is started again"} until its key is settled (the sleep row says how), then re-tags them`
                : !schedFresh ? "the sleep scheduler re-tags them once it is started again (the sleep row)"
                : `the sleep scheduler re-tags them (stamped ${ago(sched.ageS)} ago): in a period other work begins, or after its next rescan of its pools${recorded === null ? `, its first recording ${schedKey}${schedKey !== serverKey ? ` — not ${serverKey}, this server's: recreate api and the coordinator together (up -d api coordinator), or the captures stand behind it` : ""}` : ""}`;
              if (behind === 0) add("retag pass", "ok", "none unfinished");
              // A follower running the key is the fresher word, beside a stopped scheduler too (review pass 1).
              else if (beat && freshBeat(beat) && !switchFirst) add("retag pass", "ok", `${words} — the follower running this key (stamped ${ago(beat.ageS)} ago) pools them at its next poll`);
              else if (schedWords !== null) add("retag pass", "ok", `${words} — ${schedWords}`);
              else if ("words" in how) add("retag pass", "ok", `${words} — ${how.words}`);
              // Not beside a scheduler that takes re-tag, which refuses beside a follower: the workers row retires it.
              else if ((beat || followerGone) && sched === undefined && follows(key)) add("retag pass", "ok", `${words} — its follower is not running: start it again as the workers row says, and it re-tags them`);
              else add("retag pass", "ok", `${words} — cd db && ${how.prefix}bun retag.ts --url $DATABASE_URL re-tags them`);
            }
            // The server's captures against the target (PR 3b): a capture's tags carry this server's key, and a row under
            // another recipe than the recorded key's is behind it. Another model at this tree's version may be meant (a
            // fast model at capture, a stronger one re-tagging), so it is said, ok; another version or a hand-set key is
            // not this tree's to keep up — a plain run here is refused, or this tree is the older one.
            if (recorded !== null && recorded !== serverKey) {
              const rec = parseRetagKey(recorded);
              const lead = `ob1_config.retag_key is ${recorded}, and this server tags captures under ${serverKey}`;
              if (rec && rec.promptVersion === METADATA_PROMPT_VERSION) {
                add("retag pass", "ok", `${lead}: each capture's tags stand behind the recorded key until db/retag.ts re-tags them with ${rec.model}, one model call each`);
              } else if (rec && rec.promptVersion > METADATA_PROMPT_VERSION) {
                add("retag pass", "warn", `${lead}: the recorded key's tag prompt is version ${rec.promptVersion}, newer than this tree's ${METADATA_PROMPT_VERSION}, so this server's captures stand behind it`,
                    `Run this server from the tree that recorded ${recorded}; db/retag.ts from there re-tags what this one captured.`);
              } else {
                add("retag pass", "warn", `${lead}: ${rec ? `this tree's tag prompt is version ${METADATA_PROMPT_VERSION}, newer than the recorded key's ${rec.promptVersion}` : `${recorded} is not a key db/retag.ts makes`}, so a plain run here is refused, and each capture's tags stand behind the recorded key`,
                    schedHeld ? `The sleep scheduler holds re-tag (key) while ${recorded} is recorded: the sleep row says the ways out.`
                      : `Make ${serverKey} the target: cd db && bun retag.ts --url $DATABASE_URL --switch-key records it, and re-tags the corpus under it (a --dry-run first says how many).`);
              }
            }
          }
        } catch (e) {
          add("retag pass", "warn", `could not verify: ${(e as Error).message}`,
              "The check reads thought_work_claims, derivations and ob1_config.retag_key.");
        }

        // The priority review's findings (SMD-3671 PR 2, migration 142): what
        // sleep's scan proposed and no operator has decided, from the record's
        // own read (brain-info.ts), so this row and brain_info say one thing. A
        // queue, not a fault: it never warns for pending findings, only when the
        // table could not be read. The priority row says what the role's grants
        // on it fail.
        {
          const r = priorityFindingsRow(facts.priorityFindings, facts.unread.priorityFindings);
          add("priority findings", r.status, r.detail, r.fix);
        }

        // The work threads (SMD-3306 PR 7a-2c): whether each thread's edges (120)
        // are the ones its thoughts want, from the record's own read (brain-info.ts
        // threadCensus), so this row and brain_info say one thing. Bounded and
        // exact: the first keys in key order, a key the bound cuts left out; the
        // row says when it stopped there. An unlinked key warns — a thread the
        // upgrade has not linked, or a gap a delete left — and never fails: every
        // read works without its edges, the thread's own reading the subjects. It
        // names no key: db/threads.ts --status does.
        {
          const r = threadsRow(facts.threads, facts.unread.threads);
          add("threads", r.status, r.detail, r.fix);
        }

        // The ledger's highest migration against the tree this server was built
        // from (server-portable/version.ts, SMD-2041) — the judgement brain_info
        // makes. Behind is a brain this server's tools expect more of; ahead, a
        // brain a newer tree migrated. Both warn: each still serves.
        const tree = pad3(LATEST_MIGRATION);
        const hi = facts.highestMigration;
        const status = ledgerStatus(hi, LATEST_MIGRATION); // brain_info's rule, one definition
        // Whether the brain's schema is there: public.thoughts (migration 001's
        // table), by pg_class so a role's search_path does not hide it — the
        // predicate the schema row's off-path probe uses. With one and a ledger
        // that records nothing, or none, it was applied without the migrator,
        // which no longer adopts a schema by recording the ledger unrun
        // (SMD-3325): --reapply brings it under the ledger, every file
        // idempotent, in one transaction after its checks that the shell agrees
        // with the brain; a plain run there is refused (SMD-3425). An empty ledger beside it is a dry run's, or a by-hand
        // CREATE's, and says no more (review pass 3). Without, nothing has been
        // migrated, as the schema row above says too (SMD-2237).
        const schemaThere = async () =>
          ((await sql.unsafe(`SELECT ${PUBLIC_THOUGHTS_EXISTS} AS present`)) as { present: boolean }[])[0].present;
        const reapplyOver = `Re-apply the migrations over it with the migrator — ${REAPPLY_COMMAND} — with the server and every worker stopped: with nothing recorded it runs every file again over what is there, each idempotent, in one transaction after checking this shell agrees with the brain, and records each.` +
          (pluginNames(env.OB1_PLUGINS).length > 0 && pluginProblem(env.OB1_PLUGINS) === null ? " --reapply leaves the plugins' migrations (OB1_PLUGINS) to a plain run after it." : "");
        if (!ledgerPresent) {
          if (await schemaThere())
            add("migration ledger", "warn", "no schema_migrations table, but the schema is there — applied without the migrator, which no longer adopts one by recording it unrun (SMD-3325)", reapplyOver);
          else
            add("migration ledger", "warn", "no schema_migrations table and no schema — nothing has been migrated here",
                "Apply the migrations: cd db && bun migrate.ts --url $DATABASE_URL");
        }
        else if (!ledgerRead) {
          // A present ledger with no names always has its reason recorded:
          // every path in readDatabaseFacts that leaves them null writes it.
          const u = ledgerUnread!;
          if (u.reason === "refused")
            add("migration ledger", "ok", `schema_migrations present, not readable by this role (${u.message}) — this server's tree ends at ${tree}`);
          else if (u.reason === "invisible")
            add("migration ledger", "warn", `${u.message} — the ledger cannot be judged against this server's tree (${tree})`,
                u.message.includes("reaches")
                  ? "Put the ledger's schema ahead of the other schema_migrations on the server role's search_path (ALTER ROLE … SET search_path)."
                  : "Put the ledger's schema on the server role's search_path (ALTER ROLE … SET search_path), or GRANT USAGE on it.");
          else
            add("migration ledger", "warn", `could not verify: schema_migrations could not be read (${u.message}) — this server's tree ends at ${tree}`,
                "A migration or a long transaction may hold the ledger; run preflight again once it has finished.");
        }
        else if (hi === null) {
          if (await schemaThere())
            add("migration ledger", "warn", `schema_migrations present, recording none, but the schema is there — applied without the migrator — this server's tree ends at ${tree}`, reapplyOver);
          else add("migration ledger", "ok", `schema_migrations present, recording none — this server's tree ends at ${tree}`);
        }
        else if (status === "behind")
          add("migration ledger", "warn", `the ledger reaches ${pad3(hi)} but this server's tree ends at ${tree} — the brain is behind the server it serves, and a tool that needs a later migration fails`,
              "Apply the pending migrations: cd db && bun migrate.ts --url $DATABASE_URL (--dry-run lists them).");
        else if (status === "ahead")
          add("migration ledger", "warn", `the ledger reaches ${pad3(hi)}, past this server's tree (${tree}) — a newer tree migrated this brain`,
              "Deploy the server built from the tree that migrated it, or confirm this older one is intended.");
        else add("migration ledger", "ok", `schema_migrations present, highest ${pad3(hi)} — this server's tree ends there too`);

        // An enabled plugin's tables (SMD-2310): its role, its schema, the
        // login role its SQL runs on and that login's right to SET ROLE to it
        // (SMD-2756), and each of its migration files recorded in
        // plugin_migrations at the file's sha; and the shared login, while it
        // holds a plugin's role. Failed, not warned:
        // the server would list operations that fail at their first call.
        // Silent with no plugin enabled, or one with no migrations; an
        // unknown name is the plugins row's.
        if (pluginNames(env.OB1_PLUGINS).length > 0 && pluginProblem(env.OB1_PLUGINS) === null) {
          try {
            const problems = await pluginTableProblems(sql, pluginNames(env.OB1_PLUGINS), conn, env.OB1_PLUGIN_DB_PASSWORD);
            if (problems.length)
              add("plugin tables", "fail", problems.join("; "),
                  "Apply them: the compose migrator reads OB1_PLUGINS and OB1_PLUGIN_DB_PASSWORD from deploy/.env (docker compose run --rm migrate); by hand, cd db && OB1_PLUGINS=<the same names> OB1_PLUGIN_DB_PASSWORD=<the same secret> bun migrate.ts --url $DATABASE_URL (--dry-run lists them).");
            else add("plugin tables", "ok", `${pluginNames(env.OB1_PLUGINS).join(", ")} — each plugin's role, schema and migrations in place`);
          } catch (e) {
            add("plugin tables", "warn", `could not verify: ${(e as Error).message}`, "The check reads pg_roles, pg_namespace and plugin_migrations.");
          }
        }

        // The version the brain was migrated under (044, SMD-1804): schema_version
        // in ob1_config, reported beside the highest migration the ledger records.
        // The server carries its own BRAIN_VERSION (db/version.mjs). A mismatch is a
        // named warning, never a refusal — a brain and a server at different
        // releases still serve; the operator decides whether that is intended.
        try {
          // Dynamic import, as the config.mjs value reads above are: a static
          // value import of a .mjs trips noImplicitAny (TS7016) under this tsconfig.
          const { BRAIN_VERSION, semverCompare, readReleases, highestReleasedMigration } = await import("../db/version.mjs");
          const highestApplied = facts.highestMigration;
          const highest = highestApplied === null ? "unknown" : pad3(highestApplied);
          // ob1_config's schema_version, from `facts` (SMD-2041); a read it
          // could not make is this row's to report, as the read here once raised.
          if ("ob1_config" in facts.unread) throw new Error(facts.unread.ob1_config.message);
          const brain = facts.schemaVersion;
          if (!brain) {
            add("schema version", "warn",
              `ob1_config records no schema_version — this brain predates migration 044 (highest migration ${highest}); the server runs ${BRAIN_VERSION}`,
              "Apply the migrations: cd db && bun migrate.ts --url $DATABASE_URL — a plain run applies 044, or --reapply if the ledger already records it.");
          } else {
            const releasedHi = highestReleasedMigration(readReleases());
            // semverCompare ignores build metadata, so 0.0.0+upstream.<a> and
            // 0.0.0+upstream.<b> compare equal — a fresh brain at the baseline is ok.
            const cmp = semverCompare(BRAIN_VERSION, brain);
            if (cmp < 0) {
              add("schema version", "warn",
                `the brain is at ${brain} but this server is ${BRAIN_VERSION} — a server older than the brain it serves`,
                "Deploy the server for the brain's release (its tag names the server commit), or roll the brain back to a server that matches.");
            } else if (highestApplied !== null && releasedHi > 0 && highestApplied > releasedHi) {
              add("schema version", "warn",
                `the brain reports ${brain} but its ledger reaches migration ${highest}, past that release's range (…${pad3(releasedHi)}) — migrations applied beyond the version it names`,
                "Cut a release that closes the new range, or roll the extra migrations back; releases.json maps versions to ranges.");
            } else if (highestApplied === null && ledgerUnread && ledgerUnread.reason !== "refused") {
              // The range check needs the ledger's highest; a ledger held by a
              // migration, or off this role's path, is not "unknown and fine"
              // (review pass 3: a locked ledger turned this row's warning into ✓).
              // The remedy is the ledger row's, by why it is unread: a lock
              // passes, a ledger off the role's path does not (review pass 4:
              // "run it again" was given for both).
              add("schema version", "warn",
                `could not verify against the ledger: ${brain}, but ${whyUnread} — the release-range check needs its highest migration`,
                ledgerUnread.reason === "invisible"
                  ? "Fix the ledger's visibility as the migration ledger row says (the role's search_path, or USAGE on the ledger's schema), then run preflight again."
                  : ledgerUnread.reason === "timeout"
                    ? "A migration or a long transaction holds the ledger; run preflight again once it has finished."
                    : "See the migration ledger row for why the ledger could not be read.");
            } else {
              add("schema version", "ok", `${brain} · highest migration ${highest}${cmp > 0 ? ` (server ${BRAIN_VERSION} is newer)` : ""}`);
            }
          }
        } catch (e) {
          add("schema version", "warn", `could not verify: ${(e as Error).message}`,
              "The check reads ob1_config.schema_version and db/version.mjs.");
        }

        // The opt-in query log (034, SMD-1295). Never fatal: it is off by default
        // and its write is best-effort, so this reports its presence and setting
        // rather than refuses. A self-hosted role also needs query_log INSERT to
        // record it — documented, not enforced (db/README.md grants).
        try {
          const [{ present }] = await sql`SELECT to_regclass('public.query_log') IS NOT NULL AS present`;
          if (!present) {
            add("query log", "skip", "not present — the opt-in query log (migration 034) is not applied");
          } else {
            const { queryLogEnabled, queryLogRetentionDays } = await import("../db/config.mjs");
            const on = queryLogEnabled(env as unknown as Record<string, string | undefined>);
            const days = queryLogRetentionDays(env as unknown as Record<string, string | undefined>);
            // Cite rows (SMD-1719) are logged only when 035's upsert_thought
            // answers `existed` — the store's affirmative "fresh row". On a
            // brain at 034 without 035 the log records opens and never a cite,
            // and a utilization report would read that as callers never citing.
            // Whether the body is 035's is the atomic-capture check's verdict,
            // read from the sentinel that body declares (threeArgIs035 above).
            const cites = threeArgIs035;
            add("query log", cites ? "ok" : "warn",
              `present; ${on ? "ON (OB1_QUERY_LOG=on) here" : "off by default — set OB1_QUERY_LOG=on to record"}. ` +
              (cites ? "" : "Cite rows (a write naming a returned id as its source, SMD-1719) need migration 035's upsert_thought and will NOT be logged on this brain — utilization would read as callers never citing (the `atomic capture` check above names the remedy). ") +
              `Logs each search and the fetch/edit/delete of a returned id, and a write that cites one (SMD-1719) (query text, arguments, returned ids — personal data at rest), read offline by evals/export-queries.ts and evals/eval-utilization.ts (which also joins the returned ids to thoughts content for a token estimate). ` +
              `Retention: prune_query_log(${days}); a self-hosted role needs query_log INSERT (db/README.md).`);
          }
        } catch (e) {
          add("query log", "warn", `could not verify: ${(e as Error).message}`, "The check reads to_regclass('public.query_log').");
        }

        // Which pipeline tier this brain is (SMD-1806): stable | canary | working.
        // The records ingester (db/ingest-records.ts) stamps ob1_config.tier and
        // .last_ingest on every rebuild; this reports them beside the schema
        // version. Never fatal — a plain brain has no tier — but it warns when the
        // running server's OB1_TIER disagrees with the stamped tier (a working
        // server pointed at the stable database), the failure the one-writer rule
        // exists to prevent.
        try {
          const rows = await sql`SELECT key, value FROM ob1_config WHERE key IN ('tier', 'last_ingest')`;
          const cfg = Object.fromEntries((rows as { key: string; value: string }[]).map((r) => [r.key, r.value]));
          const stamped = cfg.tier;
          const wantTier = (env as unknown as Record<string, string | undefined>).OB1_TIER?.trim() || undefined;
          const tierIssue = tierProblem(wantTier);
          if (tierIssue) {
            // A wrong OB1_TIER silently drops every query_log row (it fails 045's
            // CHECK and the best-effort write swallows it) — fatal, so the
            // container entrypoint (bun preflight.ts && …) refuses to serve
            // (SMD-1953). The server itself also refuses it in initEnv.
            add("tier", "fail", tierIssue, "Set OB1_TIER to stable, canary or working, or leave it unset (a plain brain).");
          } else if (!stamped) {
            add("tier", "skip", `no tier recorded — db/ingest-records.ts has not run against this brain${wantTier ? ` (server OB1_TIER=${wantTier})` : ""}. A plain brain, not a pipeline tier.`);
          } else {
            const ingest = cfg.last_ingest ? `, last ingest ${cfg.last_ingest}` : ", never ingested";
            if (wantTier && wantTier !== stamped) {
              add("tier", "warn", `the database is tier '${stamped}'${ingest}, but this server runs OB1_TIER=${wantTier} — a server pointed at another tier's database.`,
                "Point the server at its own tier's database, or set OB1_TIER to match. The tiers are one corpus read through three schemas with one writer (SMD-1806).");
            } else {
              add("tier", "ok", `${stamped}${ingest}`);
            }
          }
        } catch (e) {
          add("tier", "warn", `could not verify: ${(e as Error).message}`, "The check reads ob1_config.tier / last_ingest.");
        }

        // The long-running workers' heartbeats (SMD-2261, db/pass-stamp.ts):
        // board-sync's trigger passes (SMD-3476) and the extraction and
        // consolidation followers stamp one after every pass. The sleep
        // scheduler's, at least every minute, its followers through it
        // (SMD-1794), is its own row below (SMD-2678). One older than three
        // of its own intervals is a stopped worker — board-sync was down four
        // days (2026-09-27 to 10-01) while the tier row above passed. A fresh
        // one whose last pass
        // failed, or whose last block of answers passed SMD-2266's malformed
        // alarm, warns too: a follower says the alarm only on stderr. A worker
        // that never ran on this brain has no row and nothing is said.
        {
          const w = facts.workers;
          if (w === null) {
            if ("workers" in facts.unread) add("workers", "warn", `could not verify: ${facts.unread.workers.message}`, "The check reads ob1_config's heartbeat: rows.");
            else add("workers", "skip", "no ob1_config — migration 006 is not applied.");
          } else if (w.heartbeats.every((h) => h.worker === "sleep")) {
            add("workers", "skip", `no long-running worker has stamped a heartbeat on this brain${w.heartbeats.length ? " but the sleep scheduler (its own row, below)" : ""}${w.ignored ? ` (${w.ignored} heartbeat row(s) not of the shape, ignored)` : ""}.`);
          } else {
            const beats = w.heartbeats.filter((h) => h.worker !== "sleep");
            const wrong = beats.filter((h) => h.stale || h.ended || h.outcome === "failed" || h.malformed?.alarm);
            const detail = beats.map((h) => `${h.job ?? h.worker} ${heartbeatState(h)}`).join("; ") + (w.ignored ? `; ${w.ignored} heartbeat row(s) not of the shape, ignored` : "");
            if (wrong.length === 0) {
              add("workers", "ok", detail);
            } else {
              // The sleep scheduler running here refuses beside a claim follower:
              // one stopped for it is retired, not started again (review pass 3).
              const sleepBeat = sleepBeatOf(w.heartbeats);
              const sleepRuns = sleepBeat !== undefined && freshBeat(sleepBeat);
              // sleepTakes: a scheduler that takes re-embed — its row carries a key, and it runs, or started
              // again takes one under a name that fits (review passes 3 and 7; SMD-3486). sleepHere: one that
              // refuses beside a hand follower — that, or this version under a model name no row carries,
              // which takes none (SMD-3486 review passes 1 and 2).
              const unfitHere = embUnfit === "model";
              const sleepTakes = sleepBeat !== undefined && sleepBeat.reembedJob !== undefined && (sleepRuns || !unfitHere);
              const sleepHere = sleepBeat !== undefined && (sleepBeat.reembedJob !== undefined || unfitHere);
              const { METADATA_PROMPT_VERSION: retagPromptVersion } = await import("./metadata.ts");
              const fixes = wrong.map((h) => {
                const name = h.job ?? h.worker;
                const key = h.key;
                const checkModel = h.malformed?.alarm ? ", once OB1_METADATA_MODEL, the endpoint and the prompt are checked (its last block passed the malformed alarm)" : "";
                // A re-embed follower is a hand run — no compose service runs one — so its fix is the row alone (review pass 3).
                // Under another key than the model's own — a backfill — the scheduler takes none of its work (SMD-2679 PR 4b).
                if ((h.stale || h.ended) && unfitHere && !sleepTakes && h.worker === "reembed") {
                  // Under a model name no row carries, a follower started again under this configuration is refused, and a
                  // scheduler here refuses beside one and runs no re-embed: the row retired, a one-shot run for the backlog —
                  // under the follower's own key where it is a backfill this configuration may run, else the re-embed pass
                  // row's to end (SMD-3486 review passes 2 and 3: "start it again" was refused).
                  const why = sleepHere
                    ? "the sleep scheduler here will not run beside a re-embed follower, nor runs re-embed under this stack's model name (the sleep row)"
                    : "under this stack's model name a re-embed follower is refused, its heartbeat row being one no reader takes";
                  const ownPass = h.job !== undefined && h.job !== reembedKey(embModel, embDim) ? h.job : null;
                  const target = ownPass === null ? null : parseReembedKey(ownPass);
                  const elsewhere = target !== null && !(target.model === embModel && target.dim === embDim);
                  const oneShot = ownPass !== null && !elsewhere
                    ? `, its own pass finished under its key — cd db && bun reembed.ts --url $DATABASE_URL --job ${shellWord(ownPass)}`
                    : `, cd db && bun reembed.ts --url $DATABASE_URL (the vector models row says when)${elsewhere ? `; its pass under ${ownPass}, to another model or width, is the re-embed pass row's to end, if it has not` : ""}`;
                  return `${name} ${h.ended ? (h.outcome === "failed" ? "ended on a failure" : "stopped") : "stale"}, and ${why}: it was a reembed.ts --follow run by hand — retire the row — DELETE FROM ob1_config WHERE key = '${key}' — and re-embed with a one-shot run when there is work${oneShot}.`;
                }
                if ((h.stale || h.ended) && sleepHere && h.worker === "reembed") {
                  const own = (sleepRuns && sleepBeat?.reembedJob) || reembedKey(embModel, embDim);
                  // A backfill under this model and width: a one-shot run finishes it. Under another model or width,
                  // reembed.ts refuses that --job, and the re-embed pass row says what does (review pass 1).
                  const named = h.job && h.job !== own ? parseReembedKey(h.job) : null;
                  const backfill = named === null ? "" : named.model === embModel && named.dim === embDim
                    ? ` The scheduler runs ${own} alone, not ${h.job}: whatever that pass left, a one-shot run finishes — cd db && bun reembed.ts --url $DATABASE_URL --job ${h.job}.`
                    : ` The scheduler runs ${own} alone, not ${h.job}, a pass to another model or width: the re-embed pass row says how it ends, if it has not.`;
                  // When the scheduler takes re-embed, by the shared answer (review pass 5: "runs it here" while a switch kept it out).
                  const ownRunner = reembedRunner(w.heartbeats, own, own, recorded.embedding_model, embModel);
                  const when = ownRunner.by === "aside" && ownRunner.beat.aside?.reembed.kind === "model-switch" ? " once its model switch is settled (the sleep row)" : sleepRuns ? "" : " once it is started again (the sleep row)";
                  return `${name} ${h.ended ? (h.outcome === "failed" ? "ended on a failure" : "stopped") : "stale"}, and the sleep scheduler runs re-embed here instead${when}, which will not run beside a re-embed follower: it was a reembed.ts --follow run by hand — retire the row — DELETE FROM ob1_config WHERE key = '${key}' — rather than start it again.${backfill}`;
                }
                // A scheduler that runs re-tag — its row carries its key — will not run beside a re-tag follower (SMD-2298 PR
                // 4b-3): one stopped is a retag.ts --follow run by hand, retired, as a re-embed follower is, not started again.
                // Whether it takes re-tag: a running row's retagJob, a stopped one's start under this configuration — not
                // under --retag off or an unfit model name, where the follower is re-tag's runner (PR 4b-4).
                if ((h.stale || h.ended) && h.worker === "retag" && sleepBeat !== undefined && sleepTakesRetag(sleepBeat)) {
                  const own = (sleepRuns && sleepBeat.retagJob) || retagKey(metaModel, retagVersion);
                  const other = h.job !== undefined && h.job !== own ? ` The scheduler runs ${own} alone, not ${h.job}: the retag pass row says how ${h.job}'s pass goes on, if it has not ended.` : "";
                  // Held (key), it refuses beside a follower all the same, but re-tags nothing until its key is settled (review
                  // pass 5) — by the record, which a stopped one's start reads too (review pass 2 of PR 4b-4, walkthrough).
                  const keyHeld = Boolean(recorded.retag_key) && recorded.retag_key !== own;
                  return `${name} ${h.ended ? (h.outcome === "failed" ? "ended on a failure" : "stopped") : "stale"}, and the sleep scheduler runs re-tag here instead${sleepRuns ? "" : " once it is started again"}${keyHeld ? `${sleepRuns ? "" : ","} once its key hold is settled` : ""}${keyHeld || !sleepRuns ? " (the sleep row)" : ""}, which will not run beside a re-tag follower: it was a retag.ts --follow run by hand — retire the row — DELETE FROM ob1_config WHERE key = '${key}' — rather than start it again.${other}`;
                }
                if ((h.stale || h.ended) && sleepRuns && (h.worker === "extract" || h.worker === "consolidate")) return `${name} ${h.ended ? (h.outcome === "failed" ? "ended on a failure" : "stopped") : "stale"}, and the sleep scheduler runs here instead, which will not run beside a follower: the coordinator runs no follower beside it, so retire the row — DELETE FROM ob1_config WHERE key = '${key}' — rather than start it again.`;
                // A re-tag follower's row, by one rule (SMD-2298 PR 4a-2 review pass 5, a definitions pass over 97 cells, after
                // three passes patched the exceptions of the last). K is the key a follower runs here: ob1_config.retag_key,
                // else the one this configuration makes (S), which a first run records. A row under K is the one a start here
                // rewrites: its refusal's remedy — a refusal on the key under K itself stands no more, the key being K's — then
                // the start, under K's model where this configuration names another. A row under any other key no start here
                // rewrites, however it ended: retired, and the follower under K named, running or its start; where this
                // configuration makes the row's own key, --switch-key beside it. A row a supervisor holds keeps its
                // supervisor's words (none runs a re-tag follower: the sleep scheduler runs re-tag in its own process).
                if ((h.stale || h.ended) && h.worker === "retag" && !h.restart && h.job !== undefined) {
                  const S = retagKey(metaModel, retagPromptVersion);
                  const K = recorded.retag_key || S;
                  const kParsed = parseRetagKey(K);
                  const start = `cd db && ${kParsed !== null && kParsed.model !== metaModel ? `OB1_METADATA_MODEL=${shellWord(kParsed.model)} ` : ""}bun retag.ts --url $DATABASE_URL --follow`;
                  // K a key this tree's follower cannot run (another prompt version, hand-set): the retag pass row's words.
                  // Nor one whose model name no row carries, which a follower is refused under (PR 4b-2; review pass 1 of PR 4b-4).
                  const kRuns = kParsed !== null && kParsed.promptVersion === retagPromptVersion && retagKeyUnfit(kParsed.model, kParsed.promptVersion) === null;
                  const state = h.ended ? `${h.outcome === "failed" ? "ended on a failure" : "stopped"} ${ago(h.ageS)} ago` : `has not stamped for ${ago(h.ageS)}`;
                  // A running scheduler that took no re-tag at its start, which this configuration's recreate takes: then it
                  // refuses beside a follower (review pass 2, walkthrough: a start was named, said nowhere to stop).
                  const later = kRuns && sleepRuns && sleepBeat!.retagJob === undefined && retagOnHere
                    ? " Once the coordinator is recreated under this configuration, the sleep scheduler takes re-tag and will not run beside a re-tag follower: stop it then (the sleep row)." : "";
                  if (h.job === K) {
                    const kind = h.refused === "key" ? undefined : h.refused;
                    const startIt = kRuns ? `start it again — ${start}` : `the retag pass row says how ${K}'s pass goes on`;
                    if (h.ended && h.outcome === "failed" && kind) return `${name} ended ${ago(h.ageS)} ago on its start's refusal (${kind}): ${startRefusalRemedy(kind, "retag")} — its log says more. Then ${startIt}${kind === "lookup" ? "" : "; started before that, it refuses again"}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${key}'.${later}`;
                    return `${name} ${state}${h.ended && h.outcome === "failed" ? " — its log says why" : ""}: ${startIt}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${key}'.${later}`;
                  }
                  const keyRuns = w.heartbeats.some((x) => x.worker === "retag" && x.job === K && freshBeat(x));
                  const which = recorded.retag_key ? `ob1_config.retag_key, ${K}` : `${K}, the key this configuration makes and a first run records`;
                  const next = keyRuns ? `the follower under ${K} runs the pass` : kRuns ? `start the follower under ${K} — ${start}` : `the retag pass row says how ${K}'s pass goes on`;
                  const meant = recorded.retag_key && h.job === S ? ` Or, if ${h.job} is meant, cd db && bun retag.ts --url $DATABASE_URL --switch-key records it and re-tags the corpus under it (a --dry-run first says how many), then start it again.` : "";
                  return `${name} ${state}, under another key than the one a follower here runs (${which}): no start here rewrites its row, so retire it — DELETE FROM ob1_config WHERE key = '${key}' — and ${next}.${meant}${keyRuns ? "" : later}`;
                }
                // Held by its supervisor, which runs it again on its own (SMD-3214).
                const held = heldFix(h, name);
                if (held !== null) return held;
                // Ended on its start's refusal, by its own word (SMD-3214): the
                // cause first, as the sleep row's is — started as it was, it
                // refuses again.
                if (h.ended && h.outcome === "failed" && h.refused) return `${name} ended ${ago(h.ageS)} ago on its start's refusal (${h.refused}): ${startRefusalRemedy(h.refused, h.worker)} — its log says more. Then start it again — ${restartCommand(h.worker, h.job)}${h.refused === "lookup" ? "" : "; started before that, it refuses again"}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${key}'.`;
                if (h.stale || h.ended) return `${name} ${h.ended ? `${h.outcome === "failed" ? "ended on a failure" : "stopped"} ${ago(h.ageS)} ago${h.outcome === "failed" ? " — its log says why" : ""}` : `has not stamped for ${ago(h.ageS)}`}: start it again${checkModel} — ${restartCommand(h.worker, h.job)}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${key}'.`;
                if (h.malformed?.alarm) return `${name}'s model answered ${h.malformed.bad} of ${h.malformed.answers} malformed: check OB1_METADATA_MODEL, the endpoint and the prompt (extract-entities.ts's alarm, SMD-2266). The row carries the block until the follower judges its next block (48 answers or more). A restart clears it, so fix the model first: restarted on a broken model, the alarm comes back only after 48 new answers.`;
                // Waiting mid-pass, by its own word: the provider stopped answering (SMD-2905).
                if (h.running && h.waitingMidPass?.length) return `${name} waits for the provider mid-pass — it stopped answering: check it, and the ${h.worker === "reembed" ? "embedding provider row here (--deep calls it)" : "model provider rows here (--deep probes chat)"}; the pass resumes on its own once it answers.`;
                // Held by Linear's rate limit, by its own word (SMD-4133): it waits on its own; the fix is the hour's sum.
                // A hold already past is said as past, as brain_info's words say it (review pass 1).
                if (h.limited) return `${name}'s last pass was rate-limited by Linear: ${secondsSince(h, h.limited.until) < 0 ? `it sends no request until ${h.limited.until} (${limitByWords(h.limited)}), then passes again on its own` : `its hold ended at ${h.limited.until} (${limitByWords(h.limited)}), and its next trigger passes`}. Linear allows one user 2,500 requests an hour, shared by every brain and tool under that user: if this recurs, raise OB1_BOARD_SYNC_INTERVAL here or on the others, or give each brain a Linear user of its own (deploy/README.md, "What a pass costs", has the sum).`;
                // A re-tag follower marks a pass failed for a worker stopped on the provider, or for its shape check's note
                // gone unanswered, the thoughts behind it recorded failed (SMD-2298 PR 4a-2 review pass 5: said as a worker
                // stopped, which none had); it carries on either way.
                if (h.worker === "retag") return `${name}'s last pass met the provider failing — a worker stopped on it after its pauses, or the shape check's note after three refused thoughts went unanswered, those thoughts recorded failed (the retag pass row says how they go back): check the provider; its log says which.`;
                return h.worker === "board-sync"
                  ? `${name}'s last pass failed — errors in its report, or Linear or the database out of reach: its log says why.`
                  : `${name}'s last pass stopped a worker on the provider still failing after its pauses: check the provider; its log says why.`;
              });
              add("workers", "warn", detail, fixes.join(" "));
            }
          }
        }

        // The sleep scheduler (SMD-1794; a coordinator's pass, SMD-2678, SMD-3476):
        // its heartbeat, its current or last period (the row's `slept`), and
        // what pauses it — a live write; a search does not (SMD-3315). A
        // scheduler that never ran says so and passes.
        {
          const w = facts.workers;
          const h = w?.heartbeats.find((b) => b.worker === "sleep");
          if (w === null) {
            if ("workers" in facts.unread) add("sleep", "warn", `could not verify: ${facts.unread.workers.message}`, "The check reads ob1_config's heartbeat:sleep row.");
            else add("sleep", "skip", "no ob1_config — migration 006 is not applied.");
          } else if (h === undefined) {
            add("sleep", "skip", "the sleep scheduler has not run on this brain — the coordinator runs it when deploy/.env's OB1_PASSES names sleep, as an alternative to workers (deploy/README.md, SMD-2678, SMD-3476).");
          } else {
            // Since 1c-3b a live write pauses the passes, and since 1c-4b ends no period (SMD-3379).
            const wakes = h.paused && !(h.stale || h.ended) ? "a live write pauses it; a search does not" : "a live write pauses its passes; a search does not";
            const s = h.slept;
            const span = (from: string, to: string) => ago(Math.max(0, (Date.parse(to) - Date.parse(from)) / 1000));
            const since = (t: string) => ago(Math.max(0, secondsSince(h, t)));
            // Its passes waiting at their start for a provider that does not
            // answer, by its own word (SMD-2752), or mid-pass for one that
            // stopped answering (SMD-2905): working, but nothing runs.
            const waitingFor = !(h.stale || h.ended) && h.running && h.waiting?.length ? h.waiting : null;
            const waitingMid = !(h.stale || h.ended) && h.running && h.waitingMidPass?.length ? h.waitingMidPass : null;
            const waitWords = allWaitWords(waitingFor, waitingMid);
            // A last sleep that stopped on its budget, by its own word (SMD-2679):
            // its clock spent, or a pass's statement past statement_timeout.
            // The bound is the mark's own, the one it stopped at: a restarted
            // scheduler's may differ (review pass 1).
            const b = h.budget;
            // A statement stop's bound, and whether the setting now passes it
            // — raised past a bound in seconds, or set at all past the role's
            // or the database's own (0): then the next sleep tells. One rule
            // for the awake fix and the stopped one (review pass 2).
            const stmt = s?.to && s.budget === "statement" ? s : null;
            const stmtFixed = !!(stmt && b && stmt.limit !== undefined && (stmt.limit > 0 ? b.statementTimeoutS > stmt.limit : b.statementTimeoutS > 0));
            const stmtWhat = stmt?.limit ? `its statement_timeout (${stmt.limit} s)` : stmt?.limit === 0 ? "the role's or the database's own statement_timeout" : "its statement_timeout";
            // A scheduler from 2.0.0 holds a claim pass a statement passed its timeout until a restart, on its `holds`
            // (N9, SMD-3379 PR 1c-4b; re-embed's is its set-down, below): the setting to raise, then the restart.
            const stmtHeld = (h.holds ?? []).filter((x) => x.why === "statement" && x.pass !== "reembed").map((x) => x.pass);
            const heldTimeout = b ? (b.statementTimeoutS ? `${b.statementTimeoutS} s` : "the role's or the database's own") : null;
            const heldHow = b?.statementTimeoutS === 0 ? "set OB1_SLEEP_STATEMENT_TIMEOUT above theirs (a startup setting beats it), or raise theirs" : "raise OB1_SLEEP_STATEMENT_TIMEOUT";
            const stmtHow = stmt?.limit === 0 ? "set OB1_SLEEP_STATEMENT_TIMEOUT above theirs (a startup setting beats it), or raise theirs" : "raise OB1_SLEEP_STATEMENT_TIMEOUT";
            const onBudget = s?.to && s.budget
              ? `, stopped on its budget — ${s.budget === "clock" ? `its clock spent${s.limit ? ` (${s.limit} min)` : ""}` : `a pass's statement past statement_timeout${s.limit ? ` (${s.limit} s)` : s.limit === 0 ? " (the role's or the database's own)" : ""}`}`
              : "";
            // Working, paused or idle (SMD-3379 PR 1c-4b, draft 5's §4): a work
            // period in hand, one paused or waiting out the capture, or no
            // work. An older scheduler's row — resting after its clock — is
            // read in its own words (a rollback).
            const sleepWords = h.stale || h.ended
              ? s ? (s.to ? `its last period ended ${since(s.to)} ago, after ${span(s.from, s.to)}${onBudget}` : `its last period began ${since(s.from)} ago`) : "no period recorded"
              // Paused: heartbeatState says by what and for how long (SMD-3379 PR 1c).
              // Between periods, its work waits for the next (review pass 2: an ended period read as current).
              : h.paused
                ? s && !s.to
                  ? `its passes waiting between thoughts, going on once the brain is quiet${waitingFor || waitingMid ? `, ${waitWords}` : ""} — the period began ${since(s.from)} ago`
                  : `its work waiting, the next period beginning once the brain is quiet — ${s?.to ? `the last period ended ${since(s.to)} ago` : "no period yet"}`
              : h.running
                ? waitingFor || waitingMid
                  ? `working, ${waitWords}${s ? ` — the period began ${since(s.from)} ago` : ""}`
                  : `working, its passes running${s ? ` — for ${since(s.from)}` : ""}`
                : s && s.to
                  ? h.resting
                    ? `awake — the last sleep ended ${since(s.to)} ago, after ${span(s.from, s.to)}${onBudget || ", at its clock with nothing left to do"}; the next begins after a live call and the quiet`
                    : `idle, no period running — the last ended ${since(s.to)} ago, after ${span(s.from, s.to)}${onBudget}`
                  : "idle, no period running — none yet";
            const down = h.stale || h.ended;
            // Ended by a pass's start refusal, by its own word (SMD-2752): the kind is the cause.
            // A held row's own words say it, the supervisor's (SMD-3214).
            const refusedBy = h.ended && h.outcome === "failed" && h.refused && !h.restart ? h.refused : null;
            // A scheduler not running pauses for nothing: what would pause it is said as such.
            // The thoughts its stops hold back, by its own word (SMD-2694): one
            // gaining windows across them is on its way; one stalled gains
            // nothing at its stops, which consolidation joins past once
            // extraction holds nothing else. A scheduler not running says
            // only what it held at its last word, and warns of none: a hand
            // run may have finished them since (review pass 1).
            const held = h.held;
            const stuck = down ? [] : held?.thoughts.filter((t) => t.stalled >= SLEEP_STALLED_JOIN) ?? [];
            const heldDetail = held ? `; ${down ? "at its last word, " : ""}${held.total} thought(s) held back across its stops — ${held.thoughts.map(heldWords).join("; ")}${held.total > held.thoughts.length ? `; and ${held.total - held.thoughts.length} more` : ""}` : "";
            // With no clock, `stops` counts the passes a statement past its timeout holds (N9, PR 1c-4b); an older row's, its sleeps stopped on its budget.
            const budgetDetail = b ? `; budget: ${budgetWords(b)} — ${b.minutes ? `${b.stops} sleep(s) stopped on it` : `${b.stops} pass(es) held by a statement past its timeout`} since ${down ? "it last started" : "it started"}` : "";
            // Re-embed set aside or down by the scheduler, by its own word
            // (SMD-2679 PR 4b): the other passes run on. A set-down
            // speaks of one period, so an ended row's is its last word, its cause
            // to mend before the restart; a model switch stays until the record
            // matches. Its failed outcome may be another pass's too, which the
            // fix leaves to the log (review pass 2).
            const set = h.aside?.reembed;
            // The record put right since the row's word is read at the
            // scheduler's next poll in a period, its next period idle, or its
            // next period once started again (review pass 1: both ways out
            // were offered for a switch made);
            // the record as the brain holds it now, where it moved on again
            // (review pass 2), or removed (review pass 5), by the shared reader.
            // The model the switch is judged against: a running scheduler's
            // own; a stopped one's, this configuration's, which its restart
            // reads (review pass 7: the dead process's offered back).
            const cfgModel = set?.kind !== "model-switch" || down ? embModel
              : set.unprintable ? reembedKeyModel(h.reembedJob) ?? embModel
              : set.configured;
            // An unprintable switch's recorded is empty: its `holds` is never read.
            const sw = set?.kind === "model-switch" ? switchNow({ recorded: set.recorded, configured: cfgModel }, recorded.embedding_model) : null;
            const holds = sw?.holds ?? "";
            const madeWords = set?.kind === "model-switch" ? (!recorded.embedding_model ? "the record removed since" : `the switch to ${set.unprintable ? "this stack's model" : cfgModel} made since`) : "";
            const setDetail = !set ? ""
              : `; ${down ? "at its last word, " : ""}re-embed ${set.kind === "model-switch" && sw?.made ? `set aside${down ? "" : " at its word"}, ${madeWords}` : set.kind === "model-switch" && set.unprintable ? "set aside for a model switch — its model names hold characters preflight does not print; its log names them" : set.kind === "model-switch" ? `set aside — the brain records ${holds}, this stack is configured for ${cfgModel}` : set.kind === "statement" ? `held until a restart (statement)` : `set down for ${h.running && !down ? "this" : "its last"} period (${set.kind})`}`;
            const otherPass = h.outcome === "failed" ? " Another pass's failure, if any, its log says." : "";
            const setFix = !set ? null
              : set.kind === "model-switch" && set.unprintable && !sw?.made
                ? `Re-embed is set aside for a model switch: the scheduler's log names both models and the two ways out — --switch-model, or the recorded model back in deploy/.env with api and sleep recreated.${down ? "" : " The other passes run on meanwhile."}${otherPass}`
              : set.kind === "model-switch" && sw?.made
                ? `The brain records ${!recorded.embedding_model ? "no embedding model now, which is no switch" : `${set.unprintable ? "this stack's model" : cfgModel} now, as this stack is configured`}: the set-aside clears at the scheduler's ${down ? "next sleep once it is started again" : h.running ? "next poll" : "next sleep"}.`
              : set.kind === "model-switch"
                ? `Re-embed is set aside while the brain records ${holds} and this stack is configured for ${cfgModel}: to keep ${cfgModel}, cd db && OB1_EMBEDDING_MODEL=${shellWord(cfgModel)} bun reembed.ts --url $DATABASE_URL --switch-model (a sleep reads the record again each poll); to keep ${holds}, set OB1_EMBEDDING_MODEL=${shellWord(holds)} (and OB1_EMBEDDING_DIM to its width) in deploy/.env and recreate api and sleep, which read it once.${down ? "" : " The other passes run on meanwhile."}${otherPass}`
                : down ? (set.kind === "outage" ? null : `Its last period ${set.kind === "statement" ? "held re-embed" : "set re-embed down"} (${set.kind}) — ${reembedDownRemedy(set.kind, true, b?.statementTimeoutS === 0)}; mend that before it starts again, or its first period ${set.kind === "statement" ? "holds it again" : "sets re-embed down again"}.`)
                : set.kind === "statement"
                  ? `Re-embed is held until a restart — ${reembedDownRemedy(set.kind, false, b?.statementTimeoutS === 0)}; the other passes run on meanwhile.${otherPass}`
                  // Its back-off from waiting out an outage that made a thought a suspect, while it has one (SMD-4254 review pass 2).
                  : `Re-embed was set down for ${h.running ? "this" : "its last"} period — ${reembedDownRemedy(set.kind)}; the other passes run on, and ${set.kind === "outage" && h.reembedBackoff ? `the next period with work runs it again — ${reembedBackoffWords(h, h.reembedBackoff)}` : "the next period with work tries it again"}.${set.kind === "outage" ? "" : otherPass}`;
            // Under a model name that forms no key its row carries, the
            // scheduler keeps re-embed out, as its start said, and the row
            // says so: a row with no key, or a stopped one, whose restart takes
            // this configuration (SMD-3486, review pass 2). Not a warning:
            // nothing waits on it until a backlog does, which the vector models
            // and re-embed pass rows warn of. A width that forms none fails
            // the embedding config row, which skips this one (review pass 1).
            const unfitName = (h.reembedJob === undefined || down) && embUnfit === "model";
            const unfitDetail = unfitName ? `; ${h.reembedJob !== undefined ? "started again, " : ""}re-embed does not run in sleep — this stack's OB1_EMBEDDING_MODEL is no model name its row can carry (ASCII letters, digits and . _ : @ / + -, the name and its width at most 120 characters as <name>@<width>); any backlog is re-embedded by hand, as the vector models and re-embed pass rows say` : "";
            // Re-tag kept out of it, by this configuration (SMD-2298 PR 4b-4): OB1_SLEEP_RETAG=off, the opt-out, or a metadata
            // model's name no row carries — said, its row's own word where it runs on as it started.
            // A word neither on nor off is no opt-out: sleep.ts refuses it (2) and runs no pass at all (review pass 2,
            // walkthrough: it read as re-tag kept out, the sleep row ok).
            const retagBadWord = retagOffHere && retagWord !== "off" ? JSON.stringify(retagWord) : null;
            const retagOutWhy = retagOffHere ? "OB1_SLEEP_RETAG=off here, the opt-out" : retagUnfitHere !== null ? "this stack's OB1_METADATA_MODEL is no model name its row can carry (ASCII letters, digits and . _ : @ / + -, the name and the prompt version at most 120 characters as <name>@p<version>)" : null;
            // And a running scheduler that took no re-tag at its start, which this configuration takes once recreated: a
            // hand follower it would refuse beside is named below (review pass 2, walkthrough: said nowhere) — not in the
            // detail, which every row without the key would carry.
            const retagLaterTaken = !down && h.retagJob === undefined && retagOnHere;
            const retagDetail = retagBadWord !== null ? `; OB1_SLEEP_RETAG is ${retagBadWord} here, neither on nor off, which sleep.ts refuses (2) at its start, running no pass`
              : retagOutWhy === null ? ""
              : sleepTakesRetag(h) ? `; re-tag runs as it started, until the coordinator is recreated — ${retagOutWhy}, which keeps re-tag out of it then`
              : `; re-tag does not run in sleep — ${retagOutWhy}: a re-tag run by hand is its runner, as the retag pass row says`;
            // Re-embed's hold is said with its remedy below, where it is set aside or down (review pass 1).
            const detail = `${heartbeatState(h, set ? { leave: ["reembed"] } : {})}${refusedBy ? `, refused at a pass's start (${refusedBy})` : ""}; ${sleepWords}; ${down ? `when it runs, ${wakes}` : wakes}${budgetDetail}${heldDetail}${setDetail}${unfitDetail}${retagDetail}`;
            const fixes: string[] = [];
            // An ended row's set-down is mended first: the restart below starts it (review pass 2: the order read restart, then mend).
            // Not under a model name that keeps re-embed out once started again: nothing would set it down (review pass 3).
            if (down && set && set.kind !== "model-switch" && setFix !== null && !unfitName) fixes.push(setFix);
            // Followers running here keep a scheduler down: it refuses beside
            // them, so "start it again" alone would only refuse again (review pass 3).
            const followers = w.heartbeats.filter((b) => (b.worker === "extract" || b.worker === "consolidate") && !b.stale && !b.ended);
            // A re-embed follower run by hand keeps it down too: its fix is to stop that run (review pass 3).
            // Only beside a scheduler that runs re-embed — its row carries the key: v1.9.0's
            // does not refuse beside one, which may be the only worker (review pass 7) —
            // or one kept out of it by its model name, which still refuses beside one (SMD-3486 review pass 1).
            // And a re-tag follower run by hand, beside a scheduler that takes re-tag — a running row's key, a stopped one's
            // start under this configuration (sleepTakesRetag; SMD-2298 PR 4b-3, review pass 3: one refused it, and this read
            // "ended on a failure: start it again", which refuses again).
            const handFollowers = [
              ...(h.reembedJob !== undefined || unfitName ? handFollowersOf(w.heartbeats, "reembed") : []),
              ...(sleepTakesRetag(h) ? handFollowersOf(w.heartbeats, "retag") : []),
            ];
            const retagHands = handFollowers.filter((b) => b.worker === "retag").length;
            const retagHandsNow = retagLaterTaken ? handFollowersOf(w.heartbeats, "retag") : [];
            // One in the singular, as before; more in the plural (review pass 5).
            const handMany = handFollowers.length > 1;
            const handKind = retagHands === 0 ? "re-embed" : retagHands === handFollowers.length ? "re-tag" : "re-embed and re-tag";
            const handScript = retagHands === 0 ? "reembed.ts" : retagHands === handFollowers.length ? "retag.ts" : "reembed.ts and retag.ts";
            const handFix = handMany
              ? `${handKind.charAt(0).toUpperCase()}${handKind.slice(1)} followers run by hand run here (${handFollowers.map((b) => b.job ?? b.key).join(", ")}), and the scheduler will not run beside them: stop those ${handScript} --follow runs (Ctrl-C, or their containers) — each row ends as its run stops`
              : `A ${handKind} follower run by hand runs here (${handFollowers.map((b) => b.job ?? b.key).join(", ")}), and the scheduler will not run beside it: stop that ${handScript} --follow (Ctrl-C, or its container) — its row ends as it stops`;
            // The subject sweep's hold but a statement's, which stmtHeld says: the alarm's trip (judge), another pool
            // named (key), or set down for a period by its kind (SMD-3306 PR 6b-2) — each with a fix of its own below,
            // which says why it failed a period.
            const subjectsHold = h.holds?.find((x) => x.pass === "subjects" && x.why !== "statement");
            const subjectsJudgeHeld = subjectsHold?.why === "judge";
            const subjectsDown = subjectsHold !== undefined && subjectsHold.why !== "judge" && subjectsHold.why !== "key" ? subjectsHold.why : null;
            // Re-tag's hold, by the sweep's rule (SMD-2298 PR 4b-4): held for another key recorded, or set down for a period.
            const retagHold = h.holds?.find((x) => x.pass === "retag" && x.why !== "statement");
            const retagDown = retagHold !== undefined && retagHold.why !== "key" ? retagHold.why : null;
            // Whether re-tag is the scheduler's: a running row's own word, a stopped one's start. Its key: a running
            // scheduler's own, its row's word; a stopped one's start under this configuration (review pass 1: the api's
            // key, which a recreate of api alone moves).
            const retagLater = sleepTakesRetag(h);
            const oursKey = (!down && h.retagJob) || retagKey(metaModel, retagVersion);
            const named = recorded.retag_key || null;
            // Re-tag's hold by the record, as its fix below reads it (review pass 3: the sweep's tail read the row's holds
            // alone, and said the other passes run on beside "the scheduler holds re-tag").
            const retagHeldByRecord = retagLater && named !== null && named !== oursKey;
            // Another pass held beside the sweep, a start refusal the scheduler retries among them: not running on
            // meanwhile. Beside re-tag likewise — the sweep's tail counting re-tag's holds and re-tag's the sweep's (review
            // pass 1: excluded from both, the sweep's fix said the other passes ran on while re-tag was held) — and beside
            // both, the generic failure line's.
            const othersHeld = (h.holds?.some((x) => x.pass !== "subjects") ?? false) || retagHeldByRecord;
            const othersHeldRetag = h.holds?.some((x) => x.pass !== "retag") ?? false;
            const othersHeldLater = h.holds?.some((x) => x.pass !== "subjects" && x.pass !== "retag") ?? false;
            // Whether a line here said a failed pass's cause, so the judge hold's fix names another pass's failure
            // where none did (SMD-3306 PR 6b-1's review pass 6, cold read: a pass waiting on its provider took the
            // line, and the failure went unsaid): the generic cause's line or a statement hold's; nor where a line
            // ends in that sentence already, re-embed's (review pass 7, cold read: said twice).
            let causeSaid = false;
            // Not before a refusal of its own: the follower came after, and the cause is still to mend (review pass 4
            // of PR 4b-1).
            if (down && handFollowers.length && !followers.length && !refusedBy) {
              fixes.push(`${handFix} — then start the scheduler again — ${restartCommand("sleep", null)}.`);
            } else if (down && followers.length) {
              // Beside the workers' followers, named too: their fix alone would leave the scheduler refusing (review pass 4).
              if (handFollowers.length) fixes.push(`${handFix}.`);
              fixes.push(`Followers run here outside the scheduler (${followers.map((b) => b.job ?? b.worker).join(", ")}), and it will not run beside them — the coordinator never runs both, so they are a stack's from before SMD-3476 (podman compose -f deploy/compose.yaml up -d --remove-orphans, with the -f files and -p the stack was started with, removes its extract and consolidate) or run by hand (Ctrl-C). For sleep, stop them, delete their rows (DELETE FROM ob1_config WHERE key IN (${followers.map((b) => `'${b.key}'`).join(", ")})), then start it — ${restartCommand("sleep", null)}. For workers, name workers and not sleep in deploy/.env's OB1_PASSES, recreate the coordinator (up -d coordinator) and retire this row: DELETE FROM ob1_config WHERE key = '${h.key}'.`);
            } else if (h.restart) {
              fixes.push(heldFix(h, "sleep") as string);
            } else if (refusedBy) {
              // "Start it again" would only refuse again: the cause comes first (SMD-2752).
              // A hand follower stopped first, before the refusal's "then start it" (review pass 4: the order read start, then stop).
              if (handFollowers.length) fixes.push(`${handFix}, before the scheduler starts.`);
              fixes.push(`sleep ended ${ago(h.ageS)} ago on a pass's start refusal (${refusedBy}): ${startRefusalRemedy(refusedBy)} — its log names the pass and the cause. Then start it — ${restartCommand("sleep", null)}${refusedBy === "lookup" ? "" : "; started before that, it refuses again"}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${h.key}'.`);
            } else if (down) {
              // Its last sleep stopped on a statement past its timeout: started as it was, it stops there again (review pass 1).
              const again = stmt && !stmtFixed ? ` Its last sleep stopped when a pass's statement passed ${stmtWhat}: ${stmtHow} first, or it stops there again.`
                : stmtHeld.length ? ` It held ${stmtHeld.join(" and ")} when a statement passed its statement_timeout${heldTimeout ? ` (${heldTimeout})` : ""}: ${heldHow} first, or the same statement holds ${stmtHeld.length > 1 ? "them" : "it"} again.` : "";
              fixes.push(`sleep ${h.ended ? `${h.outcome === "failed" ? "ended on a failure" : "stopped"} ${ago(h.ageS)} ago${h.outcome === "failed" ? " — its log says why" : ""}` : `has not stamped for ${ago(h.ageS)}`}: start it again — ${restartCommand("sleep", null)}. Retired on purpose: DELETE FROM ob1_config WHERE key = '${h.key}'.${again}`);
            } else if (waitingFor || waitingMid) {
              const cap = (t: string) => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
              // Re-embed's provider is the embedding endpoint (SMD-2679 PR 4b).
              // Re-embed's wait ends at the scheduler's next poll, set down for the period (review pass 1) — but one
              // mid-pass on an outage that made a thought a suspect is left running, within a bound a wait and a cap a
              // period, which the row carries (`reembedWait`, SMD-4254).
              // In seconds and the time left, not ago()'s minutes, which read 210 s as "4 min" (review pass 2); the
              // cap counts the period's isolation, the retries between the waits included, `earlierS` its part before
              // this wait; and once the period has isolated before, the log line that names a crashing thought.
              const leftWords = (w: ReembedThoughtWait) => {
                const waited = Math.max(0, Math.round(secondsSince(h, w.since)));
                const remains = Math.max(0, Math.min(w.boundS - waited, w.periodS - w.earlierS - waited));
                // The back-off its limit begins, which the row carries (review pass 3): none once a suspect of this
                // isolation was recorded failed alone; a try after an earlier back-off said so. The log hint only
                // while no suspect is failed: once one is, the crashing thought is found (review pass 4).
                return `re-embed is left waiting: an outage made the thought in hand a suspect — a thought's embedding may have crashed the provider — so the scheduler waits it out and, once it answers, retries the suspects one at a time; it sets re-embed down for the period, extraction going on, in ${remains} s and a poll at most — ${w.boundS} s from this wait's start (${waited} s ago), or ${w.periodS} s of isolation this period, its waits and the retries between them (${w.earlierS} s before this wait) — `
                  + (w.backoffS > 0 ? `and then backs off ${w.backoffS} s, a period that meets such an outage meanwhile setting it down at once, its suspects moved behind the pool${h.reembedBackoff ? " (a try: an earlier back-off has run out)" : ""}` : "and does not back off: a suspect was recorded failed alone in this isolation")
                  + (w.earlierS > 0 && w.backoffS > 0 ? `; a thought that crashes the provider at each retry is named in the scheduler's log: the same thought id "goes back to the pool unrecorded" at each outage` : "");
              };
              const reembedWords = (mid: boolean) => mid && h.reembedWait
                ? leftWords(h.reembedWait)
                : "re-embed is set down for the period at the scheduler's next poll, extraction going on, and the next period with work tries it again";
              const waitTail = (passes: readonly string[], one: string, many: string, after: string, mid = false) => {
                const others = passes.filter((p) => p !== "reembed").length;
                return [others ? (others > 1 ? many : one) : null,
                  passes.includes("reembed") ? reembedWords(mid) : null]
                  .filter((t) => t !== null).join("; ") + after;
              };
              if (waitingFor) fixes.push(`${cap(providerWaitWords(waitingFor))}: the provider does not answer ${waitingFor.every((p) => p === "reembed") ? "an embedding call" : "a one-token call"} — check it, and ${providerRows(waitingFor)}; ${waitTail(waitingFor, "the pass begins on its own once it answers", "the passes begin on their own once it answers", ".")}`);
              // Mid-pass, the cause is known where "its log says which" was all it had (SMD-2905).
              if (waitingMid) fixes.push(`${cap(providerWaitWords(waitingMid, true))}: the provider stopped answering — check it, and ${providerRows(waitingMid)}; ${waitTail(waitingMid, "the pass goes on by itself once it answers", "the passes go on by themselves once it answers", waitingMid.some((p) => p !== "reembed") ? ", the thoughts in hand back in the pool meanwhile." : ".", true)}`);
            } else if (stmt && !stmtFixed) {
              // Its cause is known where "its log says which" was all it had
              // (SMD-2679); and once the setting passes the bound it stopped
              // at, the next sleep tells (review passes 1 and 2).
              fixes.push(`Its last sleep stopped when a pass's statement passed ${stmtWhat}: its log names the pass and Postgres's words. A scan the brain has outgrown needs longer — ${stmtHow} in deploy/.env (--statement-timeout from a checkout), then ${restartCommand("sleep", null)}; until then each sleep tries again and stops there.`);
            } else if (h.outcome === "failed" && !stmtHeld.length && (setFix === null || set?.kind === "outage") && ((subjectsHold === undefined && retagHold === undefined) || othersHeldLater)) {
              // Not where the subject sweep's judge hold says why: its alarm ends its run failed, and neither cause
              // here is its (SMD-3306 PR 6b-1's review pass 4, the consumer's prototype: the hold's fix came after
              // them); but beside another pass's hold, a start refusal this line names, and the hold's fix names
              // another pass's failure else (review pass 5, cold read and the consumer's prototype: the hold outlasts
              // its sleep, so a later sleep's failure was another pass's, left unsaid, and beside extraction held the
              // hold's fix said the other passes ran on). Its key hold and its set-down alike (PR 6b-2).
              fixes.push("Its last pass failed — a pass refused at its start, which it retries on its own, or the provider kept failing after a worker's pauses: its log says which (SMD-1794).");
              causeSaid = true;
            }
            // A held claim pass's fix stands beside any other: a provider wait's said above does not mend it (review pass 2 of PR 1c-4b).
            // It says the failed pass's cause, and beside the subject sweep's judge hold not that the other passes
            // run on, the hold's fix saying the sweep is held (SMD-3306 PR 6b-1's review pass 7, cold read and claims
            // audit).
            if (!down && stmtHeld.length) {
              fixes.push(`${stmtHeld.join(" and ")} held until a restart: a statement passed its statement_timeout${heldTimeout ? ` (${heldTimeout})` : ""}, which its log names — a scan the brain has outgrown, most likely. ${heldHow} in deploy/.env (--statement-timeout from a checkout), then recreate the coordinator — ${restartCommand("sleep", null)}${subjectsHold ? "." : "; the other passes run on meanwhile."}`);
              causeSaid = true;
            }
            if (setFix !== null && !(down && set && set.kind !== "model-switch")) fixes.push(setFix);
            // Running, it refuses beside a hand re-embed follower at its next
            // poll and ends, every pass with it (review pass 1: all three rows
            // passed until then; pass 2: a poll, awake or asleep, not a sleep).
            if (!down && handFollowers.length) fixes.push(`${handFix}: at its next poll, idle or working, the scheduler refuses beside ${handMany ? "them" : "it"} and ends, every pass with it.`);
            // The subject sweep held by the garbage-judge alarm, by the scheduler's word (SMD-3306 PR 6b-1): a trip
            // holds its runs of the judge model the trip named until a hand run checks it (db/subject-sweep.ts's
            // judgeHeld). The hold is the window's, not the process's: an ended row's last word stands for it until
            // that run, which runs in the stack, the coordinator's one-off, with the stack's settings, network and
            // version (review pass 2, walkthrough: from a checkout it met the egress gate's default deny before it
            // lifted anything, its chat endpoint not the stack's, its pool key the checkout's version's), once the
            // coordinator is recreated after a change to deploy/.env, which `compose run` reads afresh where the
            // running coordinator keeps what it was made with (review pass 3, walkthrough: run before the recreate, the
            // lift took another model, or another pool, or the scheduler went on calling the endpoint that tripped it).
            // A sweep hold's fix ends so: the other passes running on, where they do, and another pass's failure named
            // where no line said a failed pass's cause (SMD-3306 PR 6b-1's review passes 5 to 7).
            const subjectsTail = (held = othersHeld): string => `${down || held || waitingFor || waitingMid ? "" : " The other passes run on meanwhile."}${causeSaid || (otherPass !== "" && fixes.some((x) => x.endsWith(otherPass))) ? "" : otherPass}`;
            if (subjectsJudgeHeld) {
              fixes.push(`The subject sweep is held: the garbage-judge alarm tripped on the judge model's answers, and holds the scheduler's runs of that model until it is checked. Check OB1_JUDGE_MODEL, the chat endpoint and OB1_SUBJECT_REASONING; a change to them in deploy/.env reaches the scheduler once the coordinator is recreated (up -d coordinator), so recreate it first — a new OB1_JUDGE_MODEL needs no lift, a trip holding the models it named alone, and a new OB1_SUBJECT_REASONING names another pool, whose switch is the key's. Once the model is right, a hand run lifts the hold, run in the stack as the recreated coordinator runs, its settings, network and version — podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --subjects --judge-checked --limit 1, with the -f files and -p the stack was started with (docker compose alike) — or with the larger --limit the sweep's held line offers when answers naming nothing tripped it alone.${subjectsTail()}`);
            }
            // The subject sweep held for another pool named, by the scheduler's word (SMD-3306 PR 6b-2, the
            // maintainer's choice): it names a pool when none is and never switches one, which is a hand run's, in the
            // stack as the judge hold's lift is. The pools are its log's: the row carries neither.
            if (subjectsHold?.why === "key") {
              fixes.push(`The subject sweep is held: ob1_config names a subject pool that is neither of the scheduler's — the judge model's or the rules' — after a rule's, the question's or OB1_SUBJECT_REASONING's change since it was named, and the scheduler names a pool only when none is, never switching one; its log names the pools. Switch it by hand in the stack as the coordinator runs, recreated first after a change to deploy/.env (up -d coordinator) — podman compose -f deploy/compose.yaml run --rm --no-deps coordinator db/coordinator.ts run extract --subjects --switch-key --limit 1, with the -f files and -p the stack was started with (docker compose alike) — to the judge model's pool, the scheduler's runs taking the rest: it pools again every thought whose subject is not current under it, those keyed by no rule among them, and, with the reasoning on, those found with it off, which the same command with --dry-run in place of --limit 1 counts first; or to the rules' pool (--subjects rules --switch-key --limit 1), which the scheduler follows asking no model, for a judge model not yet measured on the question; or, where OB1_SUBJECT_REASONING alone tells them apart, set it back in deploy/.env and recreate the coordinator.${subjectsTail()}`);
            }
            // Set down for a period, by its word (SMD-3306 PR 6b-2): re-armed at each, as re-embed's set-down is; a
            // setting mended in deploy/.env reaches it once the coordinator is recreated (review pass 1, walkthrough).
            if (subjectsDown !== null) {
              fixes.push(`The subject sweep was set down for ${h.running && !down ? "this" : "its last"} period (${subjectsDown}) — ${subjectsDownRemedy(subjectsDown)}; ${down ? "mend that before the scheduler starts again, a setting in deploy/.env reaching it once the coordinator is recreated (up -d coordinator), or its next period sets the sweep down again" : "a setting mended in deploy/.env reaches the scheduler once the coordinator is recreated (up -d coordinator), and the next period with work tries the sweep again"}.${subjectsTail()}`);
            }
            // Re-tag held for another key recorded (SMD-2298 PR 4b-4): the scheduler records the key when none is and never
            // switches one; the ways out are its log's, defined once (db/pass-keys.mjs's retagHoldWays). Not on a stopped row
            // whose start runs no re-tag — OB1_SLEEP_RETAG=off, an unfit model name — which the detail says, as re-embed's
            // set-down is left out under such a name (review pass 1: a whole-corpus switch was offered for a scheduler that
            // would run none). Held by the record, as the scheduler reads it — a stopped row's start whatever its last word,
            // a running one's next read — and a hold its row still carries past a record put right, lifted (review pass 2,
            // walkthrough: a start after a hand --switch-key elsewhere held, said nowhere).
            const oursModel = parseRetagKey(oursKey)?.model ?? metaModel;
            if (retagHeldByRecord) {
              const lead = retagHold?.why === "key" ? "Re-tag is held" : down ? "Once started, the scheduler holds re-tag (key)" : "The scheduler holds re-tag (key) at its next read of the key — its next idle poll, or at once where re-tag runs";
              fixes.push(`${lead}: ob1_config.retag_key records ${named}, and ${down ? "this configuration" : "the scheduler"} tags under ${oursKey} — the scheduler records the key when none is, and never switches one. ${retagHoldWays(named, oursModel, retagVersion, shellWord)}${subjectsTail(othersHeldRetag)}`);
            } else if (retagLater && retagHold?.why === "key") {
              // In a period re-tag is held, the key is read again at the next idle poll (review pass 2: "its next poll").
              fixes.push(`Re-tag is held (key) by the row's last word, but ob1_config.retag_key ${named === null ? "records no key now" : `records ${oursKey}, ${down ? "this configuration's" : "the scheduler's"}`}: the scheduler lifts the hold ${down ? "at its next poll once it is started again" : h.running ? "at its next idle poll, once this period ends" : "at its next poll"}, and re-tags in the next period with work.${subjectsTail(othersHeldRetag)}`);
            }
            // Set down for a period, by its word (PR 4b-4), as the sweep's is: re-armed at each.
            if (retagDown !== null && retagLater) {
              fixes.push(`Re-tag was set down for ${h.running && !down ? "this" : "its last"} period (${retagDown}) — ${retagDownRemedy(retagDown)}; ${down ? "mend that before the scheduler starts again, a setting in deploy/.env reaching it once the coordinator is recreated (up -d coordinator), or its next period sets re-tag down again" : "a setting mended in deploy/.env reaches the scheduler once the coordinator is recreated (up -d coordinator), and the next period with work tries re-tag again"}.${subjectsTail(othersHeldRetag)}`);
            }
            if (stuck.length) {
              const one = stuck.length === 1;
              // Every window kept, the stops land past the last: the decider's call or the write (review pass 1).
              // Each its own reason: every window kept puts the stops past the last (review pass 2).
              const why = (t: (typeof stuck)[number]) => (t.windows !== null && t.kept === t.windows ? "its windows all kept, the stops landing past the last — in the decider's call or the write" : "a window of it outlasting the runs between pauses, or the minute a paused period gives a call in hand");
              // The remedy as an operator runs it (review pass 4): stopped in
              // a period, the scheduler finishes the window in hand first, up
              // to its 120 s grace, and may leave the lease; and a checkout
              // reaches the stack's Postgres only through host-ports.
              const it = one ? "it" : "them";
              fixes.push(`${one ? `${stuck[0].id}: ${SLEEP_STALLED_JOIN} or more long hard stops in a row have taken it` : `${stuck.length} thoughts: ${SLEEP_STALLED_JOIN} or more long hard stops in a row have taken each`} with no window gained — ${one ? why(stuck[0]) : stuck.map((t) => `${t.id}, ${why(t)}`).join("; ")}. Consolidation joins past ${it} once extraction holds nothing else, a newer thought judged meanwhile missing its pair with ${one ? "it" : "one"}, and the first run between pauses long enough finishes ${it}${b && b.minutes ? ` — a sleep stops at its clock (${b.minutes} min), so raise OB1_SLEEP_BUDGET, or 0 for none, for a window longer than that` : ""}. Sooner, finish ${it} by hand: stop the scheduler, which returns its passes' leases (podman compose -f deploy/compose.yaml stop coordinator, with the -f files and -p the stack was started with, which stops its other passes too — stopped in a period, paused or not, it finishes the window in hand first, up to its 120 s grace); run extraction from a checkout that reaches the database — deploy/compose.host-ports.yaml publishes it — as (cd db && bun extract-entities.ts --url <the database's URL>), which no live call pauses and whose --status lists ${it} (db/README.md, "Long thoughts resume"), a lease still held returning within its --ttl or at once with SELECT release_claims_for_worker(job, worker_id); then start it again: ${restartCommand("sleep", null)}.`);
            }
            if (retagLaterTaken && retagHandsNow.length) {
              fixes.push(`A re-tag follower run by hand runs here (${retagHandsNow.map((b) => b.job ?? b.key).join(", ")}): once the coordinator is recreated under this configuration, the scheduler takes re-tag and will not run beside ${retagHandsNow.length > 1 ? "them" : "it"} — stop that retag.ts --follow (Ctrl-C, or its container) before the recreate, and the scheduler re-tags from then.`);
            }
            if (retagBadWord !== null) {
              fixes.unshift(`OB1_SLEEP_RETAG is ${retagBadWord} in this configuration, neither on nor off: the coordinator hands it to sleep.ts as --retag, which refuses it (2) at its start and runs no pass at all — set it to on or off in deploy/.env, or remove it, ${down ? "before the scheduler starts again" : "before the coordinator is next recreated"}.`);
            }
            add("sleep", fixes.length ? "warn" : "ok", detail, fixes.length ? fixes.join(" ") : undefined);
          }
        }

        // The status surface (SMD-3476 PR 3, docs/brain-coordinator.md row 13):
        // each task in one word, by brain-info.ts's taskStates — what
        // task_status answers and brain_info carries, so the three agree. The
        // workers and sleep rows above say what to do for a pass; this row
        // adds the coordinator's own word — a pass it started that has
        // written no heartbeat (missing), a coordinator gone quiet.
        {
          const w = facts.workers;
          if (w === null) {
            add("tasks", "skip", "the heartbeat rows were not read — the workers row says why.");
          } else {
            const { tasks, ignored } = taskStates(w);
            const tail = ignored ? `; ${ignored} heartbeat row(s) not of the shape, ignored` : "";
            if (tasks.length === 0) {
              add("tasks", "skip", `no task has stamped a heartbeat on this brain${tail}.`);
            } else {
              const detail = tasks.map((t) => `${t.job ?? t.task} ${t.state}`).join(", ") + tail;
              // The import runner stopped is its profile's stop, an operator's (compose stop, or an up without
              // --profile orchestration): said, not warned on. One that died, or lost the database, goes stale (review pass 1).
              const wrong = tasks.filter((t) => !(TASK_OK as readonly string[]).includes(t.state) && !(t.task === "orchestration-runner" && t.state === "stopped"));
              const fixes = wrong.map((t) => {
                const name = t.job ?? t.task;
                // As the workers row's: a coordinator or runner taken away on purpose leaves a row only its retirement clears (review pass 1).
                const retire = `Retired on purpose: DELETE FROM ob1_config WHERE key = '${t.key}'.`;
                if (t.task === "coordinator") {
                  return t.state === "stale"
                    ? `The coordinator has not stamped for ${ago(t.ageS ?? 0)}: it stopped, or cannot reach the database — start it again: ${COORDINATOR_UP}. ${retire}`
                    : `The coordinator stopped: start it again — ${COORDINATOR_UP}. ${retire}`;
                }
                // The import runner is the orchestration profile's own service, which no coordinator runs (SMD-3476 PR 3b).
                if (t.task === "orchestration-runner") {
                  return `The import runner has not stamped for ${ago(t.ageS ?? 0)}: it stopped without ending its row, or cannot reach the database — start it again: ${RUNNER_UP}. ${retire}`;
                }
                if (t.state === "missing") return `${name}: ${t.words} — the coordinator's log says why (compose logs coordinator).`;
                return `${name}: ${t.words} — the ${t.task === "sleep" ? "sleep" : "workers"} row says what to do.`;
              });
              add("tasks", wrong.length ? "warn" : "ok", detail, wrong.length ? fixes.join(" ") : undefined);
            }
          }
        }

        // The api's way to the host's slot broker (SMD-3379 PR 3b-2): with OB1_SLOT_RELAY_KEY, its model calls ask the
        // broker through the coordinator, whose row says whether it listens for them and whether the broker answers.
        // Read at the api's start, when its own socket is not yet open: the row's count of api sockets is not judged.
        {
          const key = env.OB1_SLOT_RELAY_KEY?.trim();
          const keyProblem = key ? relayKeyProblem(key) : null;
          const w = facts.workers;
          const c = w?.coordinator;
          const r = c?.relay;
          const guide = `deploy/README.md, "The slot broker for the brains on one host"`;
          if (!key) {
            add("slot relay", "skip", r
              ? `off for the api: OB1_SLOT_RELAY_KEY is unset, so its model calls keep its own shares (OB1_BACKGROUND_SLOTS), while the coordinator asks the host's broker for its passes' — set the key in deploy/.env and recreate the api and the coordinator for the api's to join (${guide})`
              : "off: OB1_SLOT_RELAY_KEY is unset, so the api's model calls keep its own shares (OB1_BACKGROUND_SLOTS)");
          } else if (keyProblem !== null) {
            add("slot relay", "warn", `${keyProblem}, so the coordinator does not listen for the api, whose calls keep its own shares`, `Mint a key (openssl rand -hex 32), set it as OB1_SLOT_RELAY_KEY in deploy/.env, and recreate the api and the coordinator (up -d api coordinator).`);
          } else if (w === null) {
            add("slot relay", "skip", "the heartbeat rows were not read — the workers row says why; the coordinator's row says whether it listens for the api.");
          } else if (c === undefined || c.stale || c.ended) {
            add("slot relay", "warn", `OB1_SLOT_RELAY_KEY is set, and ${c === undefined ? "no coordinator has stamped a row on this brain" : c.ended ? "the coordinator stopped" : `the coordinator has not stamped for ${ago(c.ageS)}`} — the api's model calls take its own shares until one listens`, `Start it: ${COORDINATOR_UP}. It listens for the api once OB1_SLOT_BROKER_URL and OB1_SLOT_BROKER_KEY name the host's broker beside the key.`);
          } else if (r === undefined || r.sockets === undefined) {
            add("slot relay", "warn", `OB1_SLOT_RELAY_KEY is set, but the coordinator does not listen for the api — ${r === undefined ? "it names no broker (OB1_SLOT_BROKER_URL and OB1_SLOT_BROKER_KEY), or" : "it relays its passes' calls alone:"} it was made before the key was set, or its port was taken — so the api's model calls keep its own shares`, `Set OB1_SLOT_BROKER_URL and OB1_SLOT_BROKER_KEY beside OB1_SLOT_RELAY_KEY in deploy/.env (${guide}), then recreate the coordinator: ${COORDINATOR_UP}. Its log says why it does not listen (compose logs coordinator, the lines beginning "coordinator:").`);
          } else if (r.broker === "down") {
            add("slot relay", "warn", `the coordinator listens for the api, but the host's broker has not answered it for ${ago(r.for_s + c.ageS)} by its last stamp — the api's and the passes' model calls take their own shares meanwhile, each counted at the broker once it is back`, `The coordinator's "slot relay:" lines say why (compose logs coordinator): a refused key (OB1_SLOT_BROKER_KEY against the registry's hash), or the broker down (bun --no-env-file deploy/federated/federated.ts check, then up).`);
          } else {
            // The coordinator's row alone: a key the coordinator holds otherwise (one of the two recreated) is the api's log's to say (review pass 1).
            add("slot relay", "ok", `the coordinator listens for the api, and its broker has answered for ${ago(r.for_s + c.ageS)} by its last stamp — the api's log says once it is through ("background slots: this process asks the host's slot broker") or refused (401, the two keys differing: recreate both)`);
          }
        }

        await sql.close();
      } catch (e) {
        // The connection, or a read between two checks, failed: the first
        // check that has not reported carries the error as a warning, and
        // every later one says it was not reached — never a second row for a
        // check that already reported, never silence for one that did not.
        const missing = DIRECT_CHECKS.filter((name) => !results.some((r) => r.name === name) && !(name === "review list" && reviewListQuiet) && !(name === "claim place" && claimPlaceQuiet));
        if (missing.length) add(missing[0], "warn", `could not verify: ${(e as Error).message}`);
        else add("direct connection", "warn", `every check reported, then the connection failed to close: ${(e as Error).message}`);
        for (const name of missing.slice(1)) add(name, "skip", `not checked — the direct connection failed before it: ${(e as Error).message}`);
      }
    }

    await built.close();
  }
}

// ── Optional: the model provider ─────────────────────────────────────────────

// Two probes, one per endpoint, each in its own try: a chat base that is down
// fails the metadata row by its own name and leaves the embeddings row to say
// what it found, where one try around both reported every chat failure as the
// embedding provider's (SMD-1902). Each sends exactly what the server sends —
// the endpoint's own headers, and for embeddings the `dimensions` parameter
// when the server would — so a pass here is a pass for the first capture.

/**
 * What a 401 to a --deep probe asks the operator to check: the credential that
 * was sent, by the knob that holds it — the key, the base's user and password
 * (SMD-2885), or nothing at all (fourth review pass).
 */
function rejectedRemedy(at: ProviderEndpoint, keyKnob: string, baseKnob: string): string {
  if (at.key) return `The key is rejected. Check ${keyKnob}.`;
  if (at.userinfo) return `The user and password in ${baseKnob} are rejected. Check them.`;
  return `It wants a credential and none was sent: set ${keyKnob}, or a user and password in ${baseKnob}.`;
}

// --deep's probes as the server's calls are measured (SMD-1849 PR 2d): each a
// span and a point on gen_ai.client.operation.duration, sent where a collector
// is named, so a stack no one has used yet already has a first point. Loaded
// under --deep alone: a plain preflight, the one every container start runs,
// starts no SDK. What the start says, and how the send went, is the telemetry
// row's.
const telemetry = deep ? await import("./telemetry.ts") : undefined;
const telemetrySaid: import("./telemetry.ts").Said[] = [];
/** The provider probes made, for the telemetry row: a flush that found nothing left is no proof none ran (the span batch may have sent them). */
let probes = 0;
// One export and exit: no uptime gauge, which the observability profile's silent-server rule would read as a server gone (SMD-3050).
const telemetryStarted = telemetry ? await telemetry.startTelemetry(PREFLIGHT_SERVICE, (line, kind) => telemetrySaid.push({ line, kind }), undefined, { oneShot: true }) : false;

/**
 * A --deep probe's redirect (SMD-2908), or null: the row's words and its fix. The probes follow none, as the
 * server's calls follow none — following one would dial, under a row naming the base, wherever it points.
 */
function redirectRow(r: Response, at: ProviderEndpoint, knob: string): { detail: string; fix: string } | null {
  if (!isRedirect(r.status)) return null;
  const to = r.headers.get("location");
  void r.body?.cancel().catch(() => {});
  return {
    detail: `${shownBase(at)} answered ${r.status}${to ? `, redirecting to ${shownLocation(to, r.url || at.base)}` : ""} — the brain's calls follow no redirect, which would carry the text past the egress gate (SMD-2908)`,
    fix: `Set ${knob} to where it points; the egress gate then judges that base.`,
  };
}

/**
 * A probe as a provider call's span and point, marked `ob1.probe` so a backend
 * tells it from the server's calls when both carry one service's name: its
 * time to the answer's headers, its error the status a provider refused with
 * (statusType's, as providerCall's) or the runtime's code where no answer came (providerCall's also reads the
 * body, and names a timeout and a body that is no JSON), and no token counts.
 */
async function probed(operation: "embeddings" | "chat", model: string, base: string, call: () => Promise<Response>): Promise<Response> {
  probes += 1;
  // Through the model-call seam (SMD-3379 PR 2a), to the answer's headers: the caller reads its small body at once.
  return modelCall({ type: operation === "embeddings" ? "embed" : "chat", model, base, purpose: "probe" }, () => withProviderSpan(operation, model, base, async (span) => {
    const r = await call();
    if (!r.ok) span.end("error", statusType(r.status));
    return r;
  }, undefined, { "ob1.probe": "preflight", "ob1.call.class": "background" }));
}

if (!deep) {
  add("embedding provider", "skip", "not checked — pass --deep to call the provider");
} else if (!embEndpoint.key && !embEndpoint.userinfo && !localEmbeddings) {
  add("embedding provider", "skip", "no credential to test with");
} else {
  try {
    const { resolveEmbeddingDimensions: resolveDims } = await import("../db/config.mjs");
    const wantsTruncation = resolveDims(env.OB1_EMBEDDING_DIMENSIONS, embDim, embModel);
    const r = await probed("embeddings", embModel, embEndpoint.base, () => fetch(`${embEndpoint.base}/embeddings`, {
      method: "POST",
      headers: embEndpoint.headers,
      // Send exactly what the server will send. Omitting `dimensions` here would
      // let preflight pass against a provider that ignores or rejects it, and the
      // failure would surface on the first real capture instead.
      body: JSON.stringify({
        model: embModel,
        input: "preflight",
        ...(wantsTruncation ? { dimensions: embDim } : {}),
      }),
      redirect: "manual",
    }));
    const redirected = redirectRow(r, embEndpoint, "OB1_LLM_BASE_URL");
    if (redirected) {
      add("embedding provider", "fail", redirected.detail, redirected.fix);
    } else if (!r.ok) {
      add("embedding provider", "fail", `${shownBase(embEndpoint)} returned ${r.status}`,
          r.status === 401 ? rejectedRemedy(embEndpoint, "OB1_LLM_API_KEY (or OPENROUTER_API_KEY)", "OB1_LLM_BASE_URL") : "Check the provider's status and credit balance.");
    } else {
      const d = (await r.json()) as { data?: [{ embedding?: number[] }] };
      const dim = d.data?.[0]?.embedding?.length;
      if (dim === embDim) add("embedding provider", "ok", `${embModel} returns ${dim} dimensions, matching the schema`);
      else if (wantsTruncation)
        add("embedding provider", "fail",
            `${embModel} returned ${dim} dimensions despite being asked for ${embDim}`,
            "The provider ignored the `dimensions` parameter. Unset OB1_EMBEDDING_DIMENSIONS and " +
            `set OB1_EMBEDDING_DIM=${dim}, or choose a provider that honours it.`);
      else add("embedding provider", "fail", `${embModel} returned ${dim} dimensions, but the schema is vector(${embDim})`,
               `Set OB1_EMBEDDING_DIM=${dim} before any data exists, choose a model that returns ${embDim}, ` +
               (dim && dim > embDim ? "or set OB1_EMBEDDING_DIMENSIONS=on if the model supports truncation." : "."));
    }
  } catch (e) {
    add("embedding provider", "fail", (e as Error).message, `Network reachability to ${hostOf(embEndpoint.base)}.`);
  }
}

if (deep) {
  // Both chat models need JSON mode — extraction and the judge each parse the
  // reply as an object — so each is probed under its own row when they differ,
  // and a judge model the endpoint does not serve fails the `judge model` row
  // rather than the first pass of db/consolidate.ts (SMD-1901). One model,
  // one probe: the two rows would otherwise report one call twice.
  // The escalation target the worker would ACTUALLY dial (SMD-2000): windowingFor
  // applies the rule — active only with reasoning off (a runaway exists only
  // under a budget) and when it is not the metadata model — so the probe never
  // fires for a model the worker would never reach.
  const { windowingFor } = await import("./entities.ts");
  const escalateModel = windowingFor(resolvedEmbed).escalateModel ?? "";
  const probes: [row: string, model: string, consequence: string][] = [
    ["metadata model", metaModel, "Capture would still succeed, but every thought would be tagged uncategorized."],
    ...(judgeModel !== metaModel
      ? [["judge model", judgeModel, "Capture is unaffected; db/consolidate.ts would fail every pair it judges."] as [string, string, string]]
      : []),
    // The escalation target (SMD-2000), when it is a third distinct model: a
    // runaway is remade on it, so it must honour JSON mode too, or the answer
    // it was meant to rescue is malformed and the thought fails.
    ...(escalateModel && escalateModel !== judgeModel
      ? [["extraction escalation model", escalateModel, "Capture and the judge are unaffected; a runaway extraction escalated to it would fail rather than be rescued."] as [string, string, string]]
      : []),
  ];
  for (const [row, model, consequence] of probes) {
    if (!chatEndpoint.key && !chatEndpoint.userinfo && !localChat) {
      add(row, "skip", `no credential to test ${shownBase(chatEndpoint)} with`);
      continue;
    }
    try {
      // Both callers parse the reply as JSON. Providers differ here — Ollama's
      // OpenAI layer has been inconsistent about response_format — and one that
      // ignores it degrades every capture to "uncategorized", or fails every
      // pair the judge is shown, without ever failing a request.
      const m = await probed("chat", model, chatEndpoint.base, () => fetch(`${chatEndpoint.base}/chat/completions`, {
        method: "POST",
        headers: chatEndpoint.headers,
        body: JSON.stringify({
          model,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: 'Reply with only this JSON: {"ok":true}' }],
        }),
        redirect: "manual",
      }));
      const redirected = redirectRow(m, chatEndpoint, chatEndpoint === embEndpoint ? "OB1_LLM_BASE_URL" : "OB1_CHAT_BASE_URL");
      if (redirected) {
        add(row, "fail", `${model}: ${redirected.detail}`, `${redirected.fix} ${consequence}`);
      } else if (!m.ok) {
        add(row, "fail", `${model} returned ${m.status} from ${shownBase(chatEndpoint)}`,
            (m.status === 401
              ? `${chatEndpoint === embEndpoint
                ? rejectedRemedy(chatEndpoint, "OB1_LLM_API_KEY (or OPENROUTER_API_KEY)", "OB1_LLM_BASE_URL")
                : rejectedRemedy(chatEndpoint, "OB1_CHAT_API_KEY", "OB1_CHAT_BASE_URL")} `
              : "") + consequence);
      } else {
        const md = (await m.json()) as { choices?: [{ message?: { content?: string } }] };
        const content = md.choices?.[0]?.message?.content ?? "";
        try {
          const parsed = JSON.parse(content);
          add(row, typeof parsed === "object" && parsed !== null ? "ok" : "warn",
              typeof parsed === "object" && parsed !== null
                ? `${model} honours JSON mode at ${shownBase(chatEndpoint)}`
                : `${model} returned JSON that is not an object`);
        } catch {
          add(row, "warn", `${model} did not return parseable JSON in JSON mode`, consequence);
        }
      }
    } catch (e) {
      add(row, "fail", `${model} at ${shownBase(chatEndpoint)}: ${(e as Error).message}`,
          `Network reachability to ${hostOf(chatEndpoint.base)}. ${consequence}`);
    }
  }
}

// ── Telemetry: --deep's probes sent (SMD-1849 PR 2d) ─────────────────────────

if (telemetry) {
  let sent: Awaited<ReturnType<typeof telemetry.flushTelemetry>>;
  if (telemetryStarted) {
    // The send and the SDK's shutdown under one bound, as a server's stop gives its flush one: a collector that never
    // answers, or one the exporter retries, costs this run 5 s, not the exporter's retries.
    const deadline = Bun.sleep(PREFLIGHT_FLUSH_MS).then(() => "timeout" as const);
    sent = await Promise.race([telemetry.flushTelemetry(), deadline]);
    await Promise.race([telemetry.stopTelemetry(), deadline]);
  }
  // What was said read once the send and the shutdown are done, so the send's own losses are among it (review pass 1).
  const row = telemetry.telemetryRow({ started: telemetryStarted, said: telemetrySaid, urls: telemetry.planTelemetry().urls, probes, sent, boundMs: PREFLIGHT_FLUSH_MS });
  add("telemetry", row.status, row.detail, row.fix);
}

// ── Optional: the typed-decision tier (SMD-2050) ─────────────────────────────

// Off unless OB1_JEV_BASE_URL is set. Set, the tier is dialled on every run,
// not only under --deep: GET /info sends no text and costs no model call, and
// a wrong or unreachable URL then fails here rather than at the first spike's
// first decision. --deep also makes one decision, through the client and its
// egress gate, and checks the answer's shape.
/** One typed-decision tier for tierRows: what to dial, and how its rows name it and its remedies. */
type TierProbe = {
  /** The rows' prefix: `<row> tier`, `<row> egress`, `<row> decision`. */
  row: "jev" | "decide";
  cfg: JevConfig;
  baseKnob: string;
  localKnob: string;
  /** The model it is held to, the knob that holds it, and whether another model fails the row (else it warns). */
  want: string | undefined;
  wantKnob: string;
  wantFails: boolean;
  /**
   * A tier whose name does not resolve, that answers nothing, refuses the request, answers not as the tier or with an
   * untrusted certificate, or fails --deep's decision: "fail" for the shared one, which the server itself asks
   * (capture's genre facet), so preflight fails the start; "warn" for decide mode's own, which only the consolidation
   * pass asks — until it answers that pass decides nothing (jev/h2o/README.md, "When the tier is down", says how a
   * follower and a one-shot run each go on; review passes 2 and 3), and a pass's tier must not stop the server starting.
   */
  down: "fail" | "warn";
  /** The compose service's name, so a host of that name gets the service's remedies, and every other the start one. */
  serviceHost: string;
  /** What the tier is, in a remedy: "the jev service", or "decide mode's adapter". */
  names: string;
  start: string;
  notRunning: string;
  notListening: string;
  /** What a refusing egress gate means for this tier's callers. */
  refusedMeans: string;
};

async function tierRows(t: TierProbe): Promise<void> {
  // SMD-1875's rules for a probed endpoint, followed here (the merge review):
  // the base shown masked, since this row runs on every start; the name
  // resolved before it is dialled; the failure in probeFailure's words.
  const TIER = `${t.row} tier`;
  const base = t.cfg.endpoint.base;
  const at = shownBase(t.cfg.endpoint);
  const masked = (message: string) => message.split(base).join(at);
  const host = hostnameOf(base);
  const unresolved = await resolveFirst(host);
  if (unresolved) {
    add(TIER, t.down, `nothing answers at ${at} — ${unresolved.why} (GET /info, ${LOCAL_PROBE_SECONDS} timeout)`, host === t.serviceHost ? t.notRunning : t.start);
  } else try {
    const info = await jevInfo(t.cfg, { timeoutMs: LOCAL_PROBE_TIMEOUT_MS, probe: "preflight" });
    const pins = `${info.model.name} (${info.model.source}@${info.model.revision.slice(0, 8)}, weights ${info.model.weights_sha256.slice(0, 12)}…)`;
    // The model it is held to, and the knob that holds it (the caller's): a tier held by its own model knob
    // fails on another; one held to decide mode's decider warns, as the decide mode row does: only the pass refuses it.
    const want = t.want;
    const knob = t.wantKnob;
    if (want && info.model.name !== want) {
      add(TIER, t.wantFails ? "fail" : "warn", `${at} serves ${pins}, and ${knob} expects ${want}${t.wantFails ? "" : " — the consolidation pass decides nothing (jev/h2o/README.md, \"When the tier is down\"); capture is unaffected"}`,
          `Point ${t.baseKnob} at the tier serving ${want}, or set ${knob}=${info.model.name}${knob === "OB1_CONSOLIDATE_DECIDER" ? " (a new pass key)" : ""}`
          // The shared tier held to the decider: decide mode can have a tier of its own instead (review pass 2).
          + `${t.baseKnob !== "OB1_CONSOLIDATE_DECIDER_URL" && knob === "OB1_CONSOLIDATE_DECIDER" ? `, or give decide mode a tier of its own at OB1_CONSOLIDATE_DECIDER_URL` : ""}.`);
    } else {
      add(TIER, "ok", `${at} serves ${pins} — ${info.contract}, ${info.kinds.join(" and ")} decisions, up to ${info.max_options} options, ${info.max_tokens} tokens${want ? ` (${knob})` : ""}`);
    }
  } catch (e) {
    // Four answers, worded as the provider rows word them (fifth review pass):
    // something answered but not as the tier (a status, a redirect, a body
    // outside the contract — often a base with Ollama's /v1 on it); it
    // answered with a certificate this runtime does not trust (the tier
    // serves plain http); nothing answered; and in each, a proxy variable
    // that routes the call is named, since podman forwards the host's.
    const err = e as Error & { kind?: string };
    const failure = err.kind ? null : probeFailure(e); // the connection's own failure, when the client did not name one
    // An exempt host is dialled direct: the proxy is then not the route, and
    // not the fix (proxyKnobFor, by Bun's NO_PROXY rule).
    const proxy = proxyKnobFor(base);
    const route = proxy ? `; ${proxy} is set, so this call goes through that proxy unless NO_PROXY names ${host}` : "";
    const viaProxy = proxy ? `Add ${host} to NO_PROXY (and no_proxy) for the server, or unset ${proxy} for it. Otherwise: ` : "";
    if (err.kind === "http" && (err as { status?: number }).status === 401) {
      // A 401 is about the credential, not the path: the base's user and
      // password are the tier's only one (SMD-2885, fourth review pass).
      add(TIER, t.down, `${at} answers, but refuses the request: ${masked(err.message)}${route}`,
          `${viaProxy}${t.cfg.endpoint.userinfo ? `The user and password in ${t.baseKnob} are rejected. Check them.` : `It wants a credential and none was sent: put a user and password in ${t.baseKnob}.`}`);
    } else if (err.kind === "http" || err.kind === "body") {
      add(TIER, t.down, `${at} answers, but not as the tier: ${masked(err.message)}${route}`,
          `${viaProxy}Check ${t.baseKnob} is the tier's base with no path — its routes are /health, /info and /decide (not Ollama's /v1) — and that it names ${t.names}, not another.`);
    } else if (failure?.kind === "tls") {
      add(TIER, t.down, `${at} answers, but ${failure.why}${route}`,
          `${viaProxy}The tier serves plain http: use http:// in ${t.baseKnob}, or trust the issuer of whatever terminates TLS in front of it for the server (NODE_EXTRA_CA_CERTS=<ca.pem>).`);
    } else {
      const why = failure ? failure.why : `no HTTP answer in ${LOCAL_PROBE_SECONDS}`;
      add(TIER, t.down, `nothing answers at ${at} — ${why} (GET /info, ${LOCAL_PROBE_SECONDS} timeout)${route}`, viaProxy + (host === t.serviceHost ? t.notListening : t.start));
    }
  }
  egressRow(`${t.row} egress`, t.cfg.endpoint, t.localKnob, "decision", t.refusedMeans, false);
  if (!deep) {
    add(`${t.row} decision`, "skip", "not checked — pass --deep to make one decision");
  } else if (!results.some((r) => r.name === TIER && r.status === "ok")) {
    // Named as the row ended, not as a down tier would end it: the shared tier's held to the decider warns (review pass 2).
    add(`${t.row} decision`, "skip", `not checked — the ${TIER} row ${results.some((r) => r.name === TIER && r.status === "fail") ? "failed" : "warned"}`);
  } else {
    try {
      const t0 = performance.now();
      const probe = await jevDecide(t.cfg, { proposition: "the note is about a preflight check", context: "preflight: checking that the decision tier answers" }, { kind: "decision", actor: "preflight" }, { probe: "preflight" });
      add(`${t.row} decision`, "ok", `one binary decision in ${(performance.now() - t0).toFixed(0)} ms: p ${probe.p === null ? "null" : probe.p.toFixed(3)}, insufficient ${probe.pInsufficient.toFixed(3)}, temperature ${probe.result.temperature} — the answer is a distribution over the decision's options`);
    } catch (e) {
      const err = e as Error & { kind?: string };
      add(`${t.row} decision`, err.kind === "egress" ? "warn" : t.down, masked(err.message),
          err.kind === "egress" ? `See the ${t.row} egress row.` : "The tier answered /info but not /decide in the contract's shape — check its log.");
    }
  }
}

const jevCfg = resolveJevConfig(env);
// Decide mode's own tier (a tier per caller, SMD-3326): when OB1_CONSOLIDATE_DECIDER_URL names one, the shared tier is
// no longer the decider's, and decide mode's gets rows of its own.
const decideTier = resolvedEmbed.decider ? resolveDecideTier(env) : null;
// Its URL with no decider is read by nothing: say so, rather than run judge mode without a word (review pass 2).
if (!resolvedEmbed.decider && (env.OB1_CONSOLIDATE_DECIDER_URL ?? "").trim()) {
  add("decide tier", "warn", "OB1_CONSOLIDATE_DECIDER_URL is set, but OB1_CONSOLIDATE_DECIDER is not — decide mode is off, so nothing asks that tier and the consolidation pass judges with OB1_JUDGE_MODEL",
      "Set OB1_CONSOLIDATE_DECIDER to the model that tier serves to turn decide mode on, or unset OB1_CONSOLIDATE_DECIDER_URL.");
}
if (!jevCfg) {
  add("jev tier", "skip", "OB1_JEV_BASE_URL is unset — the typed-decision tier is off (capture's genre facet and the spikes ask it; decide mode can have its own at OB1_CONSOLIDATE_DECIDER_URL)");
} else {
  // Held to OB1_JEV_MODEL, else to decide mode's decider while decide mode asks this tier (SMD-3115).
  const heldToDecider = !jevCfg.model && !!resolvedEmbed.decider && decideTier?.own !== true;
  await tierRows({
    row: "jev", cfg: jevCfg, baseKnob: "OB1_JEV_BASE_URL", localKnob: "OB1_JEV_LOCAL",
    want: jevCfg.model ?? (heldToDecider ? resolvedEmbed.decider : undefined),
    wantKnob: jevCfg.model ? "OB1_JEV_MODEL" : "OB1_CONSOLIDATE_DECIDER", wantFails: !!jevCfg.model, down: "fail",
    serviceHost: "jev", names: "the jev service",
    start: "Start it — compose --profile jev, reached as http://jev:8020, or bun jev/serve.ts on the host, reached as http://127.0.0.1:8020 from a checkout and from a container as http://host.containers.internal:8020 under podman machine or http://host.docker.internal:8020 under Docker Desktop (serve.ts binds loopback, which rootless podman and Docker on Linux do not reach: the profile is the route there) — fix OB1_JEV_BASE_URL, or unset it to turn the tier off.",
    // The stack's own service name resolves only while the service runs: the
    // profile is down, or `compose restart api` ran — which does not start
    // what the server depends on (fifth review pass: ~5 restarts a second).
    notRunning: "The jev service is not running: bring the profile up — compose --profile jev up -d (compose restart api does not start it) — or unset OB1_JEV_BASE_URL to turn the tier off.",
    // It resolves and answers nothing: it runs but does not listen yet — it
    // listens only after the fetch and the load, ~20 s on a first start — or is
    // restarting, or the port is not its 8020 (sixth review pass: the
    // not-running remedy was given here too, and dropped "fix the URL").
    notListening: "The jev service is up but not listening: on a first start it fetches the weights (~20 s) before it listens — compose ps shows its health — or it is restarting (compose logs jev), or OB1_JEV_BASE_URL's port is not the service's 8020.",
    refusedMeans: "every decision a caller asks for is refused before it is sent (a ProviderError of kind egress)",
  });
}
if (decideTier?.own) {
  // Always its own rows, even at the shared tier's URL: decide mode holds the tier to the decider and reads its own
  // local declaration (OB1_CONSOLIDATE_DECIDER_LOCAL), neither of which the jev rows check (review pass 1: a same-URL
  // shortcut said ok while the pass would refuse a model other than the decider, or an undeclared endpoint).
  // A host process, not a compose service (decided 2026-10-25): H2O-Lightning-4B runs on PyTorch MPS, which only the
  // host has, so its adapter runs beside the stack, kept running by a LaunchAgent (jev/h2o/README.md).
  const START = "Start it on the host — jev/h2o/serve.py in decider-4b's venv, kept running by its LaunchAgent (jev/h2o/README.md) — reached from a container as http://host.containers.internal:8022 under podman machine or http://host.docker.internal:8022 under Docker Desktop; fix OB1_CONSOLIDATE_DECIDER_URL, or unset it to ask the shared tier at OB1_JEV_BASE_URL. Capture and search are unaffected; the consolidation pass decides nothing until it answers (jev/h2o/README.md, \"When the tier is down\").";
  await tierRows({
    row: "decide", cfg: decideTier.cfg, baseKnob: "OB1_CONSOLIDATE_DECIDER_URL", localKnob: "OB1_CONSOLIDATE_DECIDER_LOCAL",
    want: resolvedEmbed.decider, wantKnob: "OB1_CONSOLIDATE_DECIDER", wantFails: false, down: "warn",
    serviceHost: "", names: "decide mode's adapter", start: START, notRunning: START, notListening: START,
    refusedMeans: "the verdict is never sent (a ProviderError of kind egress), that pair recorded on its claim and the next judged; db/consolidate.ts refuses to start only when the policy refuses every call",
  });
}

// ── Report ───────────────────────────────────────────────────────────────────

const failed = results.filter((r) => r.status === "fail");
const warned = results.filter((r) => r.status === "warn");

if (asJson) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks: results }, null, 2));
} else {
  const glyph: Record<Status, string> = { ok: "✓", fail: "✗", warn: "!", skip: "·" };
  for (const r of results) {
    console.log(`  ${glyph[r.status]}  ${r.name.padEnd(26)} ${r.detail}`);
    if (r.fix && r.status !== "ok") console.log(`     → ${r.fix}`);
  }
  console.log(`\n${"─".repeat(52)}`);
  console.log(
    failed.length === 0
      ? `preflight OK${warned.length ? ` (${warned.length} warning${warned.length > 1 ? "s" : ""})` : ""}\n`
      : `preflight FAILED — ${failed.length} problem${failed.length > 1 ? "s" : ""}\n`
  );
}

process.exit(failed.length === 0 ? 0 : 1);
