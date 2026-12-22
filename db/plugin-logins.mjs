/**
 * plugin-logins.mjs — the rule for a plugin's name, its schema, role and login
 * role, the login's password and connection string, and what in its schema its
 * role does not own (SMD-2310, SMD-2756).
 *
 * The migrator makes a plugin's schema, role and login role, and runs its
 * migrations on the login. The server's handle (store-sql.ts's pluginTx)
 * connects the same way. Preflight checks both: what the migrator made, and
 * that the server's connection logs in. Moved out of config.mjs (SMD-4745),
 * which imports none of it back. plugin-logins.mjs imports node:crypto alone.
 * deploy/canary.sh and brain-checks.yml import it by its path, to derive a
 * login's password. Three images copy it, each for code that imports it. The
 * server's (server-portable/Dockerfile) copies it for preflight, the plugin
 * store and the manifest check (core/plugins.ts). The migrator's
 * (db/Dockerfile) copies it for migrate-plugins.ts. The orchestration
 * runner's (deploy/orchestration/runner.Dockerfile) copies it for store.ts
 * and store-sql.ts.
 */
import { createHmac } from "node:crypto";

/**
 * A plugin's name (SMD-2310): lower-case words joined by single hyphens, at
 * most 32 characters — server-portable/core/plugins.ts holds a manifest to it,
 * and the migrator holds OB1_PLUGINS to it before a name reaches an identifier.
 */
export const PLUGIN_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * A plugin's own Postgres schema, the role that owns it, and the login role
 * its SQL runs on (SMD-2310, SMD-2756): its name, hyphens read as
 * underscores. The migrator makes all three and runs the plugin's migrations
 * on the login, as the role, in the schema; the server's handle
 * (store-sql.ts's pluginTx) does the same, so the plugin's tables are the
 * role's and the core's are not.
 *
 * The login (`ob1_plugins_<name>`: LOGIN, NOINHERIT, no superuser) holds SET
 * on its own plugin's role and nothing else, so SQL that undoes the role
 * lands where Postgres refuses it the core's tables and every other plugin's
 * (SMD-2756). Its password is pluginLoginPassword's.
 * @param {string} name
 * @returns {{ schema: string, role: string, login: string }}
 */
export function pluginIdents(name) {
  const snake = name.replace(/-/g, "_");
  return { schema: `plugin_${snake}`, role: `ob1_plugin_${snake}`, login: `ob1_plugins_${snake}` };
}

/**
 * The one login role every plugin's SQL ran on before SMD-2756, holding SET
 * on every plugin's role: from it, SQL that undid one plugin's role could SET
 * ROLE to another's. A plain migrator run retires it (its plugin roles
 * revoked, then dropped), and preflight fails a brain where it still holds
 * one.
 */
export const SHARED_PLUGIN_LOGIN = "ob1_plugins";

/**
 * A plugin's login password (SMD-2756): the HMAC-SHA256 of its login role's
 * name under the operator's one secret, OB1_PLUGIN_DB_PASSWORD, in hex. One
 * secret in deploy/.env gives every plugin a password of its own, and none of
 * them gives another, or the secret. The secret is trimmed here, as the
 * server trims every value it reads (config.mjs's trimmedEnv, SMD-1843): the
 * migrator, deploy/canary.sh and CI read it untrimmed, and a quoted
 * `"…secret "` would otherwise make every login under a password the servers
 * never derive.
 * @param {string} secret
 * @param {string} name
 * @returns {string}
 */
export function pluginLoginPassword(secret, name) {
  return createHmac("sha256", secret.trim()).update(pluginIdents(name).login).digest("hex");
}

/**
 * The connection string for a plugin's login role: `url` with its user and
 * password replaced, every other part kept. Throws on a URL that names no
 * host — a socket URL (`postgres:///db?host=/run/postgresql`) — where the URL
 * parser ignores a user set on it, and the connection would fall back to the
 * server's own role (PR 3 review pass 2): plugin SQL never runs as that.
 * @param {string} url
 * @param {string} name the plugin's
 * @param {string} secret OB1_PLUGIN_DB_PASSWORD, its password derived from it
 * @returns {string}
 */
export function pluginLoginUrl(url, name, secret) {
  const { login } = pluginIdents(name);
  const u = new URL(url);
  u.username = login;
  u.password = pluginLoginPassword(secret, name);
  if (u.username !== login) throw new Error(`the database URL names no host, so a plugin's connection cannot log in as ${login}: give DATABASE_URL a host (a socket directory as ?host= keeps a host in the URL's own part)`);
  return u.toString();
}

/**
 * What in a plugin's schema its role does not own (SMD-2310), each with the
 * ALTER … OWNER TO keyword that hands it back and its owner: a relation, a
 * routine or a type a brain restored without the role left the restoring
 * role's — a dump's ALTER … OWNER fails where the role is missing, and
 * `--no-owner` skips it. An index follows its table, and a sequence a column
 * owns (serial, identity) its table, so neither is listed. One query for the
 * migrator, which hands each back, and preflight, which names them. None for a
 * role that does not exist.
 * @param {(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>} sql
 * @param {string} schema
 * @param {string} role
 * @returns {Promise<{ kind: string, ident: string, owner: string }[]>}
 */
export async function pluginForeignOwned(sql, schema, role) {
  return /** @type {{ kind: string, ident: string, owner: string }[]} */ (await sql`
    SELECT kind, ident, pg_get_userbyid(owner) AS owner FROM (
      SELECT CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE'
                            WHEN 'f' THEN 'FOREIGN TABLE' WHEN 'c' THEN 'TYPE' ELSE 'TABLE' END AS kind,
             format('%I.%I', n.nspname, c.relname) AS ident, c.relowner AS owner, 0 AS ord
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f', 'c')
         AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i')))
      UNION ALL
      SELECT CASE p.prokind WHEN 'a' THEN 'AGGREGATE' ELSE 'ROUTINE' END, p.oid::regprocedure::text, p.proowner, 1
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = ${schema}
      UNION ALL
      SELECT 'TYPE', format('%I.%I', n.nspname, t.typname), t.typowner, 2
        FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = ${schema} AND t.typtype IN ('e', 'd', 'r')
    ) o
    WHERE o.owner <> (SELECT oid FROM pg_roles WHERE rolname = ${role})
    ORDER BY ord, ident`);
}
