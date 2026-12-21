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

import { createStore, type StoreEnv } from "./store.ts";
import { isRedirect, shownBase, shownLocation, type ProviderEndpoint } from "./embed.ts";
import { hostOf } from "./egress.ts";
import { statusType, withProviderSpan } from "./spans.ts";
import { modelCall } from "./model-call.ts";
import { jevDecide, jevInfo, resolveDecideTier, resolveJevConfig, type JevConfig } from "./jev.ts";
import { freshBeat, reembedKeyUnfit, retagKeyUnfit, type WorkerHeartbeat } from "./brain-info.ts";
import { pathFix, quoteIdent, searchPathSchemas } from "./search-path.ts";
import { trimmedEnv } from "../db/config.mjs"; // static: `env` below is built before the dynamic import of config.mjs further down resolves
import { sqlState } from "./sqlstate.ts";
import { newReport, resolveSettings, type Context, type Status } from "./preflight/context.ts";
import { check as checkConfiguration } from "./preflight/configuration.ts";
import { check as checkProvider } from "./preflight/provider.ts";
// The typed-decision tier's rows (tierRows) read the local probe's helpers and egressRow beside the two checks.
import { check as checkLocalEndpoint, hostnameOf, LOCAL_PROBE_SECONDS, LOCAL_PROBE_TIMEOUT_MS, probeFailure, proxyKnobFor, resolveFirst } from "./preflight/local-endpoint.ts";
import { check as checkEgress, egressRow } from "./preflight/egress.ts";
import { check as checkKnobs } from "./preflight/knobs.ts";
import { check as checkAccessKeys } from "./preflight/access-keys.ts";
import { check as checkPlugins } from "./preflight/plugins.ts";
import { check as checkOrigin } from "./preflight/origin.ts";
import { check as checkDatabaseUrl } from "./preflight/database-url.ts";
import { check as checkVersionModule } from "./preflight/version-module.ts";
import { DIRECT_CHECKS, run as runSchemaChecks } from "./preflight/schema/index.ts";

const args = process.argv.slice(2);
const deep = args.includes("--deep");
/** The service --deep's spans and points are sent as (OTEL_SERVICE_NAME, set, names it instead), and how long their send is waited for. */
const PREFLIGHT_SERVICE = "open-brain-preflight";
const PREFLIGHT_FLUSH_MS = 5_000;
const asJson = args.includes("--json");

/** The report: its rows, and the one way every check adds one (preflight/context.ts). */
const { results, add } = newReport();


// Trimmed once, as root.ts's initEnv trims the server's — the gate judges the
// values the server will read (SMD-1843).
const env = trimmedEnv(process.env as Record<string, string | undefined>);
/**
 * The settings every check reads, resolved once from that environment (preflight/context.ts, SMD-4720), and the
 * context each check module is handed. The names destructured below are the settings that the rows after the
 * configuration checks read.
 */
const settings = resolveSettings(env);
const ctx: Context = { ...settings, add, deep };
const { embModel, embDim, resolvedEmbed, metaModel, judgeModel, embEndpoint, chatEndpoint, localEmbeddings, localChat } = settings;

/** Why this configuration forms no re-embed key the heartbeat rows carry — its width or its model name — or null: the sleep scheduler and a hand follower run none under it (SMD-3486). */
const embUnfit = reembedKeyUnfit(embModel, embDim);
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


// ── Configuration ────────────────────────────────────────────────────────────
// Each section's rows are a module of preflight/ (SMD-4720), run in the report's order.

checkConfiguration(ctx);
await checkProvider(ctx);
await checkLocalEndpoint(ctx);
checkEgress(ctx);
checkKnobs(ctx);
/** The access keys' records, parsed once: the `agent identity` row reads them too. */
const accessKeys = checkAccessKeys(ctx);
checkPlugins(ctx);
checkOrigin(ctx);
/** The connection string, read once: every direct-connection check below dials it. */
const conn = checkDatabaseUrl(ctx);
await checkVersionModule(ctx);

const configFailed = results.some((r) => r.status === "fail");

// ── Connectivity and schema ──────────────────────────────────────────────────
// Only worth attempting once the configuration itself is coherent.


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

    // Checks that ran and had nothing to say (the review list on a brain before migration 159, the claim place on one
    // before 167; claims.ts sets them): the catch below must not then call them unreached. One object, handed to the
    // areas by reference, so a flag an area set before a throw is still set in the catch.
    const quiet = { reviewList: false, claimPlace: false };
    // Every check under preflight/schema/ (index.ts's run) reads the catalog over this direct connection.
    if (conn) {
      try {
        const { SQL } = await import("bun");
        const sql = new SQL({ url: conn, max: 1 });
        await runSchemaChecks(ctx, { sql, conn, results, quiet, accessKeys, embUnfit, retagVersion, retagWord, retagOffHere, retagUnfitHere, retagOnHere, sleepTakesRetag });
        await sql.close();
      } catch (e) {
        // The connection, or a read between two checks, failed: the first
        // check that has not reported carries the error as a warning, and
        // every later one says it was not reached — never a second row for a
        // check that already reported, never silence for one that did not.
        const missing = DIRECT_CHECKS.filter((name) => !results.some((r) => r.name === name) && !(name === "review list" && quiet.reviewList) && !(name === "claim place" && quiet.claimPlace));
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
  egressRow(ctx, `${t.row} egress`, t.cfg.endpoint, t.localKnob, "decision", t.refusedMeans, false);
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
