/**
 * preflight/schema/ledger.ts — the migration ledger, plugin tables, the schema version, the query log and the tier
 * (SMD-4720): rows of preflight's direct-connection block, moved from preflight.ts. index.ts's run() calls the areas
 * in order over one connection inside preflight.ts's try, so a throw here lands in its catch: the first of
 * DIRECT_CHECKS not yet reported warns with the error, and each later one is skipped as not reached.
 */

import { LATEST_MIGRATION } from "../../version.ts";
import { PUBLIC_THOUGHTS_EXISTS, tierProblem } from "../../../db/config.mjs";
import { SHARED_PLUGIN_LOGIN, pluginForeignOwned, pluginIdents, pluginLoginUrl } from "../../../db/plugin-logins.mjs";
import { REAPPLY_COMMAND } from "../../../db/plan-config.mjs";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ledgerStatus, pad3 } from "../../brain-info.ts";
import { BRAIN_VERSION, highestReleasedMigration, migrationSha, readReleases, semverCompare } from "../../../db/version.mjs";
import { pluginNames, pluginProblem } from "../../core/plugins.ts";
import type { Context } from "../context.ts";
import type { Base } from "./state.ts";
import type { Out as CaptureOut } from "./capture.ts";

/** The rows this area adds, in the order it first adds each: its part of DIRECT_CHECKS (index.ts). */
export const CHECKS = ["migration ledger", "plugin tables", "schema version", "query log", "tier"];

/**
 * The schema version row for a brain whose schema_version was read (SMD-1804),
 * judged against this server's version, the highest migration releases.json
 * records (0 with none) and the tree this server was built from. A stamp newer
 * than the server warns. A ledger past the release range is two cases
 * (SMD-2070): within this server's tree it is the tree's unreleased tail,
 * named and ok, as on every brain between cuts; past the tree it is a brain a
 * newer tree migrated, which the migration ledger row calls ahead, and warns.
 * Neither remedy rolls migrations back. `highest` null is a ledger recording
 * none, or one not read: ok here, and check() puts the unread row over it.
 */
export function schemaVersionRow(brain: string, server: string, highest: number | null, releasedHi: number, tree: number): { status: "ok" | "warn"; detail: string; fix?: string } {
  // semverCompare ignores build metadata, so 0.0.0+upstream.<a> and
  // 0.0.0+upstream.<b> compare equal — a fresh brain at the baseline is ok.
  const cmp = semverCompare(server, brain);
  if (cmp < 0)
    return { status: "warn", detail: `the brain is at ${brain} but this server is ${server} — a server older than the brain it serves`,
             fix: "Deploy the server for the brain's release (its tag names the server commit), or roll the brain back to a server that matches." };
  const newer = cmp > 0 ? ` (server ${server} is newer)` : "";
  if (highest === null || releasedHi <= 0 || highest <= releasedHi)
    return { status: "ok", detail: `${brain} · highest migration ${highest === null ? "unknown" : pad3(highest)}${newer}` };
  if (highest > tree)
    return { status: "warn",
             detail: `the brain reports ${brain} but its ledger reaches migration ${pad3(highest)}, past this server's tree (${pad3(tree)}) and that release's range (…${pad3(releasedHi)}) — migrations applied beyond the version it names`,
             fix: "Deploy the server built from the tree that migrated it, as the migration ledger row says, or a release that closes the new range once one is cut; releases.json maps versions to ranges." };
  const tail = highest === releasedHi + 1 ? pad3(highest) : `${pad3(releasedHi + 1)}–${pad3(highest)}`;
  return { status: "ok", detail: `${brain} + ${tail} unreleased · highest migration ${pad3(highest)} — this server's tree carries ${highest === releasedHi + 1 ? "it" : "them"}${newer}` };
}

/** A plugin's migrations directory, in the image's plugins/ as in a checkout (SMD-2310). */
const pluginMigrationsDir = (name: string) => join(import.meta.dir, "..", "..", "..", "plugins", name, "migrations");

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
    // (db/plugin-logins.mjs's pluginForeignOwned).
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

export async function check(ctx: Context, s: Base & Pick<CaptureOut, "facts" | "ledgerPresent" | "ledgerRead" | "ledgerUnread" | "threeArgIs035" | "whyUnread">): Promise<void> {
  const { add, env } = ctx;
  const { conn, sql, facts, ledgerPresent, ledgerRead, ledgerUnread, threeArgIs035, whyUnread } = s;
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
  // with the brain; a plain run there is refused (SMD-3425). An empty
  // ledger beside it is a by-hand CREATE's, or a first run's that failed at
  // 001 (a dry run left one too, until SMD-2291), and says no more (review
  // pass 3). Without, nothing has been migrated, as
  // data-layer.ts's schema row says too (SMD-2237).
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
    // The flag in a sentence of its own: in parentheses after the command, bash refused it pasted with it (SMD-4584).
    add("migration ledger", "warn", `the ledger reaches ${pad3(hi)} but this server's tree ends at ${tree} — the brain is behind the server it serves, and a tool that needs a later migration fails`,
        "Apply the pending migrations: cd db && bun migrate.ts --url $DATABASE_URL. Its --dry-run lists them.");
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
  // Between cuts a brain this server's tree migrated is past the release
  // range, and that is ok, its unreleased tail named (SMD-2070):
  // schemaVersionRow above.
  try {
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
      const judged = schemaVersionRow(brain, BRAIN_VERSION, highestApplied, highestReleasedMigration(readReleases()), LATEST_MIGRATION);
      if (judged.status === "ok" && highestApplied === null && ledgerUnread && ledgerUnread.reason !== "refused") {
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
      } else add("schema version", judged.status, judged.detail, judged.fix);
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
      const { queryLogEnabled, queryLogRetentionDays } = await import("../../../db/config.mjs");
      const on = queryLogEnabled(env as unknown as Record<string, string | undefined>);
      const days = queryLogRetentionDays(env as unknown as Record<string, string | undefined>);
      // Cite rows (SMD-1719) are logged only when 035's upsert_thought
      // answers `existed` — the store's affirmative "fresh row". On a
      // brain at 034 without 035 the log records opens and never a cite,
      // and a utilization report would read that as callers never citing.
      // Whether the body is 035's is the atomic-capture check's verdict,
      // read from the sentinel that body declares (threeArgIs035, the
      // capture area's).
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
}
