/**
 * preflight/data-layer.ts — the data layer and the schema row (SMD-4720): whether the store builds, and whether
 * its cheapest read reaches the thoughts table. A count that fails is explained by its SQLSTATE, and on 42P01 or
 * 42501 by a probe of the catalog on a second connection. When this returns the store, preflight.ts runs the
 * direct-connection block (preflight/schema/) on a connection of its own beside it, then closes the store.
 */

import { createStore, type StoreEnv } from "../store.ts";
import { pathFix, quoteIdent, searchPathSchemas } from "../search-path.ts";
import { sqlState } from "../sqlstate.ts";
import type { Context } from "./context.ts";

/** The store, built: preflight.ts runs the direct-connection block beside it and closes it. */
export type Built = Awaited<ReturnType<typeof createStore>>;

/**
 * The `data layer` and `schema` rows, skipped when a configuration row failed; the store when it was built, else
 * null. `conn` is the connection string database-url.ts read, which the schema row's probe dials.
 */
export async function check(ctx: Context, conn: string | null, configFailed: boolean): Promise<Built | null> {
  const { add, env } = ctx;
  // Only worth attempting once the configuration itself is coherent.
  if (configFailed) {
    add("data layer", "skip", "skipped — fix the configuration above first");
    add("schema", "skip", "skipped — fix the configuration above first");
    return null;
  }
  let built: Built | null = null;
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
  }
  return built;
}
