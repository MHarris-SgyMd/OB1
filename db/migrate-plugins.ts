/**
 * migrate-plugins.ts — the migrator's plugin phase (SMD-2310, SMD-4747): the
 * enabled plugins' migration files read, whether a run would log in as a
 * plugin's login role, each plugin's files applied on its own login into
 * plugin_migrations, and the retirement of the shared login that a brain
 * migrated before SMD-2756 still holds.
 *
 * Plugins are a contract of their own, curated apart from the core's
 * migrations, so their phase is a module of its own beside db/migrate.ts,
 * which imports it. Two of its functions run before the core's files are
 * applied and before the run takes its lock: loadPluginMigrations, once the
 * core's files are read, reads the plugins (given the run's options, the
 * substitution values and the writer's err), and pluginsNeedLogin, after the
 * core's refusals, asks over the run's connection whether a run would log
 * in. The other two, migratePlugins and retireSharedLogin, run after the
 * core's files, over the run's context (RunContext), which migrateWith builds
 * once its lock and transactions are defined. Each takes what it reads of the
 * run as arguments; none holds state of its own between calls.
 *
 * The migrate image (db/Dockerfile) copies it beside migrate.ts, and
 * plugin-logins.mjs for it alone (SMD-4745): every other module it imports,
 * migrate.ts imports too.
 */

import type { SQL } from "bun";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCK_TIMEOUT_S,
  migrationNameProblem,
  substituteMigration,
} from "./config.mjs";
import {
  PLUGIN_NAME_RE,
  SHARED_PLUGIN_LOGIN,
  pluginForeignOwned,
  pluginIdents,
  pluginLoginPassword,
  pluginLoginUrl,
} from "./plugin-logins.mjs";
import { quoteIdent } from "./plan-config.mjs";
import { migrationSha } from "./version.mjs";
import type { Writer } from "./cli.ts";
import { openSql } from "./connect.ts";

/** The plugins (SMD-2310): beside db/ in a checkout, and beside the migrator's /app in its image. */
const PLUGINS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "plugins");

/**
 * What migrateWith shares with a step of its run (SMD-4747): its connection,
 * its writer, --dry-run, its lock and the two closures over them. `takeLock`
 * takes the run's advisory lock before a write ("took" just now, "had"
 * already, false refused and said), and `begin` opens a READ COMMITTED
 * transaction with the run's lock_timeout; both stay migrateWith's, which
 * builds this once they are defined.
 */
export interface RunContext {
  sql: SQL;
  out: Writer["out"];
  err: Writer["err"];
  dryRun: boolean;
  lock: { held: boolean };
  takeLock: () => Promise<"took" | "had" | false>;
  begin: <T>(fn: (tx: SQL) => Promise<T>) => Promise<T>;
}

/** An enabled plugin's migrations (SMD-2310): its schema, its role and its login role (db/plugin-logins.mjs's pluginIdents), and its files in order. */
export type PluginMigrations = { name: string; schema: string; role: string; login: string; files: { name: string; sql: string; sha: string }[] };

/**
 * The enabled plugins' migrations (SMD-2310): OB1_PLUGINS's names, each a
 * plugin's directory (its manifest there), its files NNN_name.sql in
 * plugins/<name>/migrations/ under the core's naming rule, read and hashed
 * as the core's are. Null, the problem printed, on a name that is no
 * plugin, a name given twice, or a listing whose names collide — refused
 * before anything runs.
 */
export function loadPluginMigrations(opts: { plugins?: string | null; pluginsDir?: string }, values: Record<string, string>, err: Writer["err"]): PluginMigrations[] | null {
  const dir = opts.pluginsDir ?? PLUGINS_DIR;
  const names = (opts.plugins ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  const found: PluginMigrations[] = [];
  for (const name of names) {
    if (!PLUGIN_NAME_RE.test(name) || name.length > 32 || !existsSync(join(dir, name, "index.ts"))) {
      err(`OB1_PLUGINS names ${JSON.stringify(name)}, which is no plugin in ${dir}`);
      return null;
    }
    if (found.some((p) => p.name === name)) {
      err(`OB1_PLUGINS names ${JSON.stringify(name)} twice`);
      return null;
    }
    const migrationsDir = join(dir, name, "migrations");
    const files = existsSync(migrationsDir) ? readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort() : [];
    const problem = migrationNameProblem(files);
    if (problem) {
      err(`plugin ${name}: ${problem}`);
      return null;
    }
    found.push({
      name,
      ...pluginIdents(name),
      files: files.map((file) => {
        const template = readFileSync(join(migrationsDir, file), "utf8");
        return { name: file, sql: substituteMigration(template, values, file), sha: migrationSha(template) };
      }),
    });
  }
  return found;
}

/** Whether a plugin phase would log in: a file the plugin ledger lacks, or a plugin with files and no login role of its own yet. Read-only. */
export async function pluginsNeedLogin(sql: SQL, found: PluginMigrations[]): Promise<boolean> {
  for (const p of found.filter((f) => f.files.length > 0)) {
    if (!((await sql`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${p.login}) AS present`) as { present: boolean }[])[0].present) return true;
  }
  const [{ ledger }] = (await sql`SELECT to_regclass('public.plugin_migrations') IS NOT NULL AS ledger`) as { ledger: boolean }[];
  const recorded = new Set<string>(ledger ? ((await sql`SELECT plugin, name FROM public.plugin_migrations`) as { plugin: string; name: string }[]).map((r) => `${r.plugin}/${r.name}`) : []);
  return found.some((p) => p.files.some((m) => !recorded.has(`${p.name}/${m.name}`)));
}

/**
 * The enabled plugins' migrations (SMD-2310), after the core's: each plugin
 * in a schema of its own (plugin_<name>) owned by a role of its own
 * (ob1_plugin_<name>, NOLOGIN), and recorded in plugin_migrations, a ledger
 * of its own beside schema_migrations, which nothing that reads the core's
 * ledger sees. Every file runs on a connection logged in as the plugin's
 * own login role (ob1_plugins_<name>: NOINHERIT, no superuser, SET on its
 * plugin's role and nothing else, SMD-2756), then as the plugin's role
 * with its schema first on the path: a plugin's SQL names its tables bare,
 * and Postgres refuses it the core's and every other plugin's — even SQL
 * that undoes the role, which lands on the login role, not the migrator
 * (PR 3 review pass 1: a file that said END; ran its rest as the
 * migrator). A plugin not enabled is not read: its schema, tables and rows
 * stay as they are. 0, or 1 on a failure (the line names it; files before
 * it stay applied and recorded, as the core's do) or a drift, or 2 refused
 * for the lock.
 */
export async function migratePlugins(ctx: RunContext, plugins: PluginMigrations[], opts: { url?: string; pluginPassword?: string | null }): Promise<number> {
  const { sql, out, err, dryRun, lock, takeLock, begin } = ctx;
  const named = plugins.map((p) => p.name).join(", ");
  out(`\nplugins: ${named} — ledger plugin_migrations, each run on a login role of its own`);
  // Each repair below is a write on a run whose core may have had nothing to
  // apply, so each takes the run's lock before it (SMD-3379); the ledger is
  // made only where it is missing, so a run with it in place takes none.
  if (!dryRun && ((await sql`SELECT to_regclass('public.plugin_migrations') IS NULL AS absent`) as { absent: boolean }[])[0].absent) {
    if (!(await takeLock())) return 2;
    await sql`
      CREATE TABLE IF NOT EXISTS public.plugin_migrations (
        plugin      text NOT NULL,
        name        text NOT NULL,
        sha256      text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (plugin, name)
      )
    `;
  }
  const [{ ledger }] = (await sql`SELECT to_regclass('public.plugin_migrations') IS NOT NULL AS ledger`) as { ledger: boolean }[];
  /** Whether the ledger below was read under the run's lock: a file decided from a read without it is read again once the lock is taken (review pass 2). */
  const recordedLocked = lock.held;
  const recorded = new Map<string, string>(
    ledger ? ((await sql`SELECT plugin, name, sha256 FROM public.plugin_migrations`) as { plugin: string; name: string; sha256: string }[]).map((r) => [`${r.plugin}/${r.name}`, r.sha256]) : []
  );
  const [me] = (await sql`SELECT current_user AS who, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser, current_setting('server_version_num')::int AS version`) as { who: string; superuser: boolean; version: number }[];
  /** SET ROLE's own privilege: the SET option from PG 16, membership before. */
  const setPrivilege = me.version >= 160000 ? "SET" : "MEMBER";
  /** The grant that gives SET and nothing else: on PG 16 the options say so; before, the member's NOINHERIT does. */
  const setGrant = (role: string, to: string) => `GRANT ${quoteIdent(role)} TO ${to}${me.version >= 160000 ? " WITH SET TRUE, INHERIT FALSE" : ""}`;
  const can = async (q: SQL, who: string, role: string): Promise<boolean> =>
    // A CASE, not AND: Postgres may evaluate either side of AND first, and pg_has_role on a missing role errors.
    ((await q.unsafe(`SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $2) THEN pg_has_role($1, $2, '${setPrivilege}') ELSE false END AS can`, [who, role])) as { can: boolean }[])[0].can;

  // Each plugin's login connection, opened at its first file that runs,
  // its login checked: plugin SQL never runs as the migrator (PR 3 review
  // pass 2), nor on another plugin's login (SMD-2756).
  const pluginSqls = new Map<string, SQL>();
  const loginSql = async (p: PluginMigrations): Promise<SQL> => {
    const had = pluginSqls.get(p.name);
    if (had) return had;
    const opened = openSql(pluginLoginUrl(opts.url as string, p.name, opts.pluginPassword as string));
    pluginSqls.set(p.name, opened);
    const [{ who }] = (await opened`SELECT session_user AS who`) as { who: string }[];
    if (who !== p.login) throw new Error(`plugin ${p.name}'s connection logged in as ${who}, not ${p.login}`);
    return opened;
  };
  try {
    let pluginRan = 0;
    let pluginSkipped = 0;
    let pluginDrifted = 0;
    for (const p of plugins as PluginMigrations[]) {
      out(`  plugin ${p.name}  (schema ${p.schema}, role ${p.role}, login ${p.login})`);
      if (p.files.length === 0) {
        out("  ·  no migrations");
        continue;
      }
      // The role, its schema, its login role and the login's SET on the
      // role, made by any run that names the plugin and finds one missing —
      // not only before a pending file: a brain restored into a new cluster
      // (roles are not in a dump) records every file and has no role
      // (review pass 1), and a brain migrated under the one shared login
      // has no login of the plugin's own (SMD-2756). Read first, so a run
      // with all in place and nothing pending asks no privilege of the
      // migrator (review pass 2: CREATE SCHEMA IF NOT EXISTS checks the
      // database's CREATE before it looks). The role owns what the plugin
      // makes, the schema holds it; neither is ever dropped. A migrator that
      // is no superuser takes SET on the role to hand it a new schema
      // (CREATE SCHEMA … AUTHORIZATION needs it): on PG 16 a CREATEROLE
      // role's own grant on a role it makes has ADMIN alone
      // (createrole_self_grant unset). The files themselves run on the
      // login role, so the migrator needs no SET to run them. The login is
      // made once, its password derived from the operator's secret, and
      // never altered after: another password would lock out the servers
      // still holding the first. Preflight logs in as it, so a password
      // that does not match is said there.
      const readState = async () => {
        const [s] = (await sql`
          SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${p.role}) AS role,
                 EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${p.schema}) AS schema,
                 EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${p.login}) AS login`) as { role: boolean; schema: boolean; login: boolean }[];
        return { ...s, loginCan: s.role && s.login && (await can(sql, p.login, p.role)) };
      };
      let state = await readState();
      const missing = () => !state.role || !state.schema || !state.login || !state.loginCan;
      if (dryRun && !state.login) out(`  →  role ${p.login}  would be made (LOGIN, NOINHERIT; SET on ${p.role} alone)`);
      if (!dryRun && missing()) {
        const taken = await takeLock();
        if (!taken) return 2;
        if (taken === "took") state = await readState();
      }
      if (!dryRun && missing()) {
        try {
          await begin(async (tx: SQL) => {
            if (!state.role) await tx.unsafe(`CREATE ROLE ${quoteIdent(p.role)} NOLOGIN`);
            if (!state.schema) {
              if (!me.superuser && !(await can(tx, me.who, p.role))) await tx.unsafe(setGrant(p.role, "CURRENT_USER"));
              await tx.unsafe(`CREATE SCHEMA ${quoteIdent(p.schema)} AUTHORIZATION ${quoteIdent(p.role)}`);
            }
            if (!state.login) {
              const [{ statement }] = (await tx`SELECT format('CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', ${p.login}::text, ${pluginLoginPassword(opts.pluginPassword as string, p.name)}::text) AS statement`) as { statement: string }[];
              await tx.unsafe(statement);
            }
            if (!(await can(tx, p.login, p.role))) await tx.unsafe(setGrant(p.role, quoteIdent(p.login)));
          });
        } catch (caught) {
          err(`  ✗  plugin ${p.name}: its role, schema and login role could not be made: ${(caught as Error).message}`);
          err(`  The migrating role must be able to CREATE ROLE and CREATE SCHEMA, to SET ROLE to what it creates, and to grant it to ${p.login}; the compose stack's postgres can.`);
          return 1;
        }
        if (!state.login) out(`  ✓  role ${p.login}  made (LOGIN, NOINHERIT; SET on ${p.role} alone)`);
      }
      // A schema that was here, and what is in it, handed back to the role
      // where another owns it: a brain restored without its owners
      // (--no-owner, as a tier's refresh restores, or into a cluster
      // without the role, where the dump's ALTER … OWNER fails) comes back
      // the restoring role's, and the plugin's role reaches none of it
      // (final review). Read first, as above; an ALTER … OWNER needs the
      // migrator to own the object, or be a superuser, and to SET ROLE to
      // the role.
      if (!dryRun && state.schema) {
        const readOwners = async () => ({
          owner: ((await sql`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = ${p.schema}`) as { owner: string }[])[0].owner,
          foreign: await pluginForeignOwned(sql, p.schema, p.role),
        });
        let { owner, foreign } = await readOwners();
        if (owner !== p.role || foreign.length > 0) {
          const taken = await takeLock();
          if (!taken) return 2;
          if (taken === "took") ({ owner, foreign } = await readOwners());
        }
        if (owner !== p.role || foreign.length > 0) {
          try {
            await begin(async (tx: SQL) => {
              if (!me.superuser && !(await can(tx, me.who, p.role))) await tx.unsafe(setGrant(p.role, "CURRENT_USER"));
              if (owner !== p.role) await tx.unsafe(`ALTER SCHEMA ${quoteIdent(p.schema)} OWNER TO ${quoteIdent(p.role)}`);
              for (const f of foreign) await tx.unsafe(`ALTER ${f.kind} ${f.ident} OWNER TO ${quoteIdent(p.role)}`);
            });
            out(`  ✓  ${owner !== p.role ? `schema ${p.schema} and ` : ""}${foreign.length} object(s) in it handed back to ${p.role}`);
          } catch (caught) {
            err(`  ✗  plugin ${p.name}: what another role owns in ${p.schema} could not be handed back to ${p.role}: ${(caught as Error).message}`);
            err("  The migrating role must own them, or be a superuser, and be able to SET ROLE to the plugin's role.");
            return 1;
          }
        }
      }
      for (const m of p.files) {
        const prior = recorded.get(`${p.name}/${m.name}`);
        if (prior && prior !== m.sha) {
          err(`  ⚠  ${p.name}/${m.name}  ALREADY APPLIED BUT FILE CHANGED (was ${prior}, now ${m.sha})`);
          pluginDrifted++;
          continue;
        }
        if (prior) {
          out(`  ·  ${m.name}  already applied`);
          pluginSkipped++;
          continue;
        }
        if (dryRun) {
          out(`  →  ${m.name}  would apply (${m.sha}) as ${p.role} in ${p.schema}`);
          pluginRan++;
          continue;
        }
        if (!(await takeLock())) return 2;
        // The ledger was read before the lock: another run may have applied
        // this file and let the lock go since (review pass 2).
        if (!recordedLocked) {
          const [now] = (await sql`SELECT sha256 FROM public.plugin_migrations WHERE plugin = ${p.name} AND name = ${m.name}`) as { sha256: string }[];
          if (now && now.sha256 !== m.sha) {
            err(`  ⚠  ${p.name}/${m.name}  ALREADY APPLIED BUT FILE CHANGED (was ${now.sha256}, now ${m.sha})`);
            pluginDrifted++;
            continue;
          }
          if (now) {
            out(`  ·  ${m.name}  already applied`);
            pluginSkipped++;
            continue;
          }
        }
        try {
          await (await loginSql(p)).begin(async (tx: SQL) => {
            await tx.unsafe(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`);
            await tx.unsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_S}s'`);
            await tx.unsafe(`SET LOCAL ROLE ${quoteIdent(p.role)}`);
            await tx.unsafe(`SET LOCAL search_path TO ${quoteIdent(p.schema)}, public`);
            await tx.unsafe(m.sql);
          });
          // The ledger is the core's, written by the migrator's own
          // connection once the file has committed: the login role holds
          // nothing on it. A ledger write that fails after the file
          // committed leaves the file to run again — which is why a
          // plugin's migration says IF NOT EXISTS, as the core's do.
          await sql`INSERT INTO public.plugin_migrations (plugin, name, sha256) VALUES (${p.name}, ${m.name}, ${m.sha})`;
        } catch (caught) {
          const message = (caught as Error).message;
          err(`  ✗  ${p.name}/${m.name}  FAILED: ${message}`);
          if (/permission denied/.test(message)) err(`  A plugin's migration runs as ${p.role} on ${p.login}, which hold its own schema alone: a core table, another plugin's, or a schema not its own, is refused.`);
          if (/password authentication failed/.test(message)) err(`  ${p.login} keeps the password it was made with, derived from the OB1_PLUGIN_DB_PASSWORD of that run: set the variable back to it, or change the role's password and the variable together.`);
          return 1;
        } finally {
          // A temp table the file left past its transaction goes: Postgres
          // searches temp before any schema, so it would stand in for the
          // plugin's next file's table of that name (review pass 1).
          const opened = pluginSqls.get(p.name);
          if (opened) await opened.unsafe("DISCARD TEMP").catch(() => {});
        }
        out(`  ✓  ${m.name}  applied`);
        pluginRan++;
      }
    }
    out(`\nplugins: ${dryRun ? "would apply" : "applied"} ${pluginRan}, skipped ${pluginSkipped}${pluginDrifted ? `, DRIFTED ${pluginDrifted}` : ""}`);
    if (pluginDrifted > 0) err("\nA plugin's migration file changed after it was applied: add a new file rather than editing an old one, as with the core's.");
    return pluginDrifted > 0 ? 1 : 0;
  } finally {
    await Promise.all([...pluginSqls.values()].map((opened) => opened.close().catch(() => {})));
  }
}

/**
 * The one plugin login a brain migrated before SMD-2756 holds
 * (SHARED_PLUGIN_LOGIN, ob1_plugins): SET on every plugin's role, so SQL
 * that undid one plugin's role could SET ROLE to another's. Retired by a
 * plain run once the core is clean and each named plugin is on a login of
 * its own, whether or not a plugin is named: it is dropped, which takes
 * every membership with it whoever granted it, and needs CREATEROLE and
 * ADMIN on it alone (review pass 2: a REVOKE … GRANTED BY needs the
 * grantor's privileges, which a migrator that is no superuser may lack).
 * Its plugins' schemas and rows are not touched; a plugin not named gets
 * its own login when a run names it. Read first, so a brain without it
 * takes no lock. A role something else still depends on (2BP01) cannot be
 * dropped: its plugin roles are revoked from it and it can no longer log
 * in, in one transaction, and it is kept and said; a later run finds it so
 * and says so in a line, taking no lock and writing nothing (review pass
 * 1). Any other refusal of the drop (a lock held on the role, a privilege
 * the migrator lacks) fails the run, so a later run tries the drop again
 * (review pass 3). Postgres's DETAIL is said with its message: it names
 * what depends, or the grant that is missing. 0, 1 where it could not be
 * dropped and not be kept, or 2 refused for the lock.
 */
export async function retireSharedLogin(ctx: RunContext): Promise<number> {
  const { sql, out, err, dryRun, takeLock, begin } = ctx;
  /** Whether it is there, and whether it still needs retiring: it can log in, or holds a plugin's role. */
  const readShared = async () =>
    ((await sql`
      SELECT r.oid IS NOT NULL AS present,
             coalesce(r.rolcanlogin, false) OR EXISTS (
               SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                WHERE m.member = r.oid AND starts_with(g.rolname, 'ob1_plugin_')) AS live
        FROM (SELECT 1) one LEFT JOIN pg_roles r ON r.rolname = ${SHARED_PLUGIN_LOGIN}`) as { present: boolean; live: boolean }[])[0];
  let shared = await readShared();
  if (!shared.present) return 0;
  if (!shared.live) {
    out(`\nplugins: the shared login role ${SHARED_PLUGIN_LOGIN} is kept from an earlier run, NOLOGIN and holding no plugin role, so no one logs in as it (SMD-2756); drop it by hand once nothing depends on it (DROP ROLE ${SHARED_PLUGIN_LOGIN} names what does)`);
    return 0;
  }
  if (dryRun) {
    out(`\nplugins: the shared login role ${SHARED_PLUGIN_LOGIN} would be retired (SMD-2756): each plugin logs in as its own`);
    return 0;
  }
  const taken = await takeLock();
  if (!taken) return 2;
  if (taken === "took") {
    shared = await readShared();
    if (!shared.present || !shared.live) return 0;
  }
  out(`\nplugins: retiring the shared login role ${SHARED_PLUGIN_LOGIN} (SMD-2756): each plugin logs in as its own`);
  const before = ((await sql`
    SELECT string_agg(DISTINCT r.rolname, ', ' ORDER BY r.rolname) AS held FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
     WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = ${SHARED_PLUGIN_LOGIN}) AND starts_with(r.rolname, 'ob1_plugin_')`) as { held: string | null }[])[0].held;
  /** Postgres's message with its DETAIL, which Bun's message leaves out. */
  const why = (e: unknown) => {
    const { message, detail } = e as Error & { detail?: string };
    return detail ? `${message} (${detail})` : message;
  };
  let dropWhy: string;
  try {
    await sql.unsafe(`DROP ROLE ${quoteIdent(SHARED_PLUGIN_LOGIN)}`);
    out(`  ✓  ${SHARED_PLUGIN_LOGIN} dropped${before ? `, and with it its membership in ${before}` : ""}`);
    return 0;
  } catch (caught) {
    dropWhy = why(caught);
    if ((caught as { errno?: string }).errno !== "2BP01") {
      err(`  ✗  ${SHARED_PLUGIN_LOGIN} could not be dropped: ${dropWhy}`);
      err(`  Nothing changed; a later run tries again. The migrating role must be a superuser, or have CREATEROLE and hold ADMIN on ${SHARED_PLUGIN_LOGIN}; the compose stack's postgres is a superuser.`);
      return 1;
    }
  }
  let revoked: string[] = [];
  let grantors: string[] = [];
  try {
    await begin(async (tx: SQL) => {
      /** The plugin roles it holds, one row a grant: on PG 16 a role may hold one from each grantor. */
      const holds = async () =>
        (await tx`
          SELECT r.rolname, pg_get_userbyid(m.grantor) AS grantor FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
           WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = ${SHARED_PLUGIN_LOGIN}) AND starts_with(r.rolname, 'ob1_plugin_')
           ORDER BY r.rolname`) as { rolname: string; grantor: string }[];
      const held = await holds();
      grantors = [...new Set(held.map((h) => h.grantor))];
      // GRANTED BY each grant's own grantor: on PG 16 a REVOKE without it
      // removes only the grants its own role made, warns of the rest and
      // revokes nothing — a grant a non-superuser migrator made stayed
      // (review pass 1). Read again after, so one left fails the run.
      const [{ version }] = (await tx`SELECT current_setting('server_version_num')::int AS version`) as { version: number }[];
      for (const { rolname, grantor } of held)
        await tx.unsafe(`REVOKE ${quoteIdent(rolname)} FROM ${quoteIdent(SHARED_PLUGIN_LOGIN)}${version >= 160000 ? ` GRANTED BY ${quoteIdent(grantor)}` : ""}`);
      const left = await holds();
      if (left.length > 0) throw new Error(`it still holds ${[...new Set(left.map((l) => l.rolname))].join(", ")} after the revoke`);
      await tx.unsafe(`ALTER ROLE ${quoteIdent(SHARED_PLUGIN_LOGIN)} NOLOGIN`);
      revoked = [...new Set(held.map((h) => h.rolname))];
    });
  } catch (caught) {
    err(`  ✗  ${SHARED_PLUGIN_LOGIN} could not be retired: it could not be dropped (${dropWhy}), and its plugin roles could not be revoked: ${why(caught)}`);
    err(`  Nothing changed. The migrating role must be a superuser, or hold ADMIN on ${SHARED_PLUGIN_LOGIN} and on each plugin role it holds, and the privileges of each grant's grantor${grantors.length ? ` (${grantors.join(", ")})` : ""}; the compose stack's postgres is a superuser.`);
    return 1;
  }
  out(`  ·  ${SHARED_PLUGIN_LOGIN} kept, NOLOGIN and holding no plugin role${revoked.length ? ` (${revoked.join(", ")} revoked from it)` : ""}: it could not be dropped: ${dropWhy}`);
  return 0;
}
