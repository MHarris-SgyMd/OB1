/**
 * migrate-grant.ts — --grant's helpers (SMD-2289, SMD-4747): --exact's revokes,
 * which make a grant all a role holds in this database, the check of what they
 * leave, the refusal of a role they cannot reach, and the error a refusal
 * throws inside the grant's transaction; and the hint --grant prints where
 * this connection's role may not grant an object.
 *
 * db/migrate.ts's --grant runs them in its own transaction, under GRANT_LOCK;
 * they read and write through the transaction they are given and hold
 * nothing. The migrate image (db/Dockerfile) copies this file beside
 * migrate.ts. It imports nothing.
 */

/** A refusal inside --grant's transaction: exit 2, nothing committed. */
export class GrantRefusal extends Error {}

/** A 42501 from a GRANT is the grantor's: it holds nothing on the object, so it cannot grant it. */
export const grantorHint = "This connection's role may not grant that object: connect as its owner (the role that ran the migrations or applied the community schema) or a superuser.";

/**
 * --exact's revokes, one per object whose ACL names the role (review pass 4:
 * a blanket REVOKE over every schema rewrote every ACL in the brain, took
 * schema USAGE that --grant never gives back, and fails outright for a
 * grantor that is not a superuser): a table, view or foreign table with a
 * grant to it (a column's included), a sequence, a routine (procedures and
 * aggregates with the functions), CREATE on a schema, CREATE on this database.
 * Schema USAGE and CONNECT and TEMP on the database stay: an operator may have
 * granted USAGE on pgvector's own schema, or CONNECT to a hardened brain.
 */
async function exactRevokes(sql: any, role: string): Promise<string[]> {
  const rows = (await sql`
    WITH me AS (SELECT oid FROM pg_roles WHERE rolname = ${role})
    SELECT stmt FROM (
      SELECT 1 AS ord, format('REVOKE ALL ON TABLE %s FROM %I;', c.oid::regclass, ${role}::text) AS stmt
        FROM pg_class c, me
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND (EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = me.oid)
           OR EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) a WHERE t.attrelid = c.oid AND a.grantee = me.oid))
      UNION ALL
      SELECT 1, format('REVOKE ALL ON SEQUENCE %s FROM %I;', c.oid::regclass, ${role}::text)
        FROM pg_class c, me
       WHERE c.relkind = 'S' AND EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = me.oid)
      UNION ALL
      SELECT 1, format('REVOKE ALL ON ROUTINE %s FROM %I;', p.oid::regprocedure, ${role}::text)
        FROM pg_proc p, me
       WHERE EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = me.oid)
      UNION ALL
      SELECT 2, format('REVOKE CREATE ON SCHEMA %I FROM %I;', n.nspname, ${role}::text)
        FROM pg_namespace n, me
       WHERE EXISTS (SELECT 1 FROM aclexplode(n.nspacl) a WHERE a.grantee = me.oid AND a.privilege_type = 'CREATE')
      UNION ALL
      SELECT 2, format('REVOKE CREATE ON DATABASE %I FROM %I;', d.datname, ${role}::text)
        FROM pg_database d, me
       WHERE d.datname = current_database() AND EXISTS (SELECT 1 FROM aclexplode(d.datacl) a WHERE a.grantee = me.oid AND a.privilege_type = 'CREATE')
    ) s ORDER BY ord, stmt`) as { stmt: string }[];
  return rows.map((r) => r.stmt);
}

/**
 * What the role holds that --exact's revokes did not reach, named: a
 * privilege row pg_shdepend keeps for it anywhere (a default privilege naming
 * it, another database's objects, a type, a parameter, a large object, one
 * made by a grantor other than the object's owner) but its USAGE on this
 * database's schemas and CONNECT or TEMP on this database; CREATE on any
 * schema; and any other privilege on this database, whoever granted it
 * (review pass 4: a non-owner's CREATE on the database survived, and the run
 * said "nothing else").
 */
async function heldBeyond(sql: any, role: string): Promise<string[]> {
  const rows = (await sql`
    WITH me AS (SELECT oid FROM pg_roles WHERE rolname = ${role}),
         here AS (SELECT oid FROM pg_database WHERE datname = current_database())
    SELECT what, n FROM (
      SELECT format('%s in %s (%s)', count(*), d.classid::regclass,
                    CASE WHEN d.dbid = 0 THEN 'the cluster' ELSE coalesce(db.datname, d.dbid::text) END) AS what, count(*) AS n
        FROM pg_shdepend d LEFT JOIN pg_database db ON db.oid = d.dbid, me, here
       WHERE d.refclassid = 'pg_authid'::regclass AND d.deptype = 'a' AND d.refobjid = me.oid
         AND NOT (d.classid = 'pg_database'::regclass AND d.objid = here.oid)
         AND NOT (d.classid = 'pg_namespace'::regclass AND d.dbid = here.oid)
       GROUP BY d.classid, d.dbid, db.datname
      UNION ALL
      SELECT format('CREATE on schema %I', n.nspname), 1
        FROM pg_namespace n, me WHERE EXISTS (SELECT 1 FROM aclexplode(n.nspacl) a WHERE a.grantee = me.oid AND a.privilege_type = 'CREATE')
      UNION ALL
      SELECT format('%s on this database', a.privilege_type), 1
        FROM pg_database d, aclexplode(d.datacl) a, me
       WHERE d.datname = current_database() AND a.grantee = me.oid AND a.privilege_type NOT IN ('CONNECT', 'TEMPORARY')
    ) s ORDER BY 1`) as { what: string }[];
  return rows.map((r) => r.what);
}

/**
 * A role --exact cannot make hold only the groups': a member of another role
 * holds that role's privileges, which no revoke here reaches, and an owner's
 * rights are its ownership, not an ACL entry, so a revoke would strip the
 * owner's own privileges on its tables and leave it able to grant them back
 * (review pass 5: both ran and said "nothing else"). The same two refusals as
 * db/login-role.ts, here so --exact alone keeps its word.
 */
async function exactRoleRefusal(tx: any, role: string): Promise<string | null> {
  const memberOf = ((await tx`SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = ${role} ORDER BY 1`) as { rolname: string }[]).map((r) => r.rolname);
  if (memberOf.length) return `--exact: ${role} is a member of ${memberOf.join(", ")}, whose privileges it holds and no revoke here reaches. Revoke the membership, or name another role. Nothing changed.`;
  const [{ owned }] = (await tx`SELECT count(*)::int AS owned FROM pg_shdepend d JOIN pg_roles r ON r.oid = d.refobjid WHERE d.refclassid = 'pg_authid'::regclass AND d.deptype = 'o' AND r.rolname = ${role}`) as { owned: number }[];
  if (owned > 0) return `--exact: ${role} owns ${owned} object(s) (a relation, schema, function, type, large object, user mapping or database), here or in another database; an owner's rights are not a grant to revoke. Name a role that owns nothing. Nothing changed.`;
  return null;
}

/** --exact's work inside a transaction: the role checked, the revokes, then what is left refused. Returns the revokes it ran. */
export async function exactTransaction(tx: any, role: string): Promise<string[]> {
  const refusal = await exactRoleRefusal(tx, role);
  if (refusal) throw new GrantRefusal(refusal);
  const revokes = await exactRevokes(tx, role);
  try {
    for (const s of revokes) await tx.unsafe(s);
  } catch (e) {
    // The role handed on a privilege it held WITH GRANT OPTION: revoking it needs the grants made from it gone first (review pass 4: exit 1, unnamed).
    if (/dependent privileges exist/.test((e as Error).message)) throw new GrantRefusal(`--exact: ${role} has granted to others a privilege it held WITH GRANT OPTION, so it cannot be revoked here without theirs. Revoke those grants first, or name another role. Nothing changed.`);
    // A grantor holding nothing at all on the object is refused the revoke outright, where one holding something gets a warning and heldBeyond names the leftover (review pass 5: exit 1, as if the grant had failed).
    if ((e as { errno?: string }).errno === "42501") throw new GrantRefusal(`--exact: ${role} holds a privilege this connection's role may not revoke (${(e as Error).message}). Revoke it as its grantor or a superuser, or name another role. Nothing changed.`);
    throw e;
  }
  const left = await heldBeyond(tx, role);
  if (left.length) throw new GrantRefusal(`--exact: ${role} still holds what a revoke here does not reach — ${left.join("; ")}. Revoke it as its grantor, or name another role. Nothing changed.`);
  return revokes;
}
