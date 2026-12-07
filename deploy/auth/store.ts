/**
 * store.ts — the authorization server's state in one SQLite file (SMD-2285,
 * Work step 3): an oidc-provider adapter on bun:sqlite, so a restart keeps
 * every session, grant, refresh token and registered client. The library's
 * own memory adapter forgets them all, and keeps at most 1,000 entries.
 *
 * One table for the library's objects, one row per stored object, keyed by
 * its model and id (the list of ended grants, below, has a table of its own). Beside
 * the payload, the three columns the library looks things up by (a grant's
 * id, a session's uid, a device flow's user code) and the expiry the library
 * gives on every save. An expired row is never returned, and `purge()` deletes
 * it a day later, with every registered client that has had nothing of its
 * own alive for a day. The file holds no secret the environment does not already
 * hold: the signing key, the cookie keys and the static clients' secrets stay
 * in deploy/.env, and a registered client's secret is its own.
 *
 * It behaves as the memory adapter does, which the proof of concept passed
 * against:
 * - `upsert` replaces a row whole, expiry included;
 * - `consume` stamps the payload's `consumed` with the time, which is how the
 *   library spots a replayed code or rotated refresh token;
 *
 * and departs from it once (SMD-2286): a refresh token spent less than
 * REFRESH_REUSE_GRACE_S (10 s) ago is found unspent, so the library rotates it
 * again, each time it is presented, rather than revoking its grant, and a
 * later consume keeps the first time, so the grace runs from the first spend
 * and never extends. Past it, a replay revokes the grant as the library
 * intends. Inside it, a replay forks the chain undetected (layout.ts says why
 * that is the price);
 * - `revokeByGrantId` removes every grantable row of the grant, whichever
 *   model's adapter is asked (the library asks each in turn);
 * - `find`, `findByUid` and `findByUserCode` return a payload or `undefined`.
 *
 * And it keeps the list of ended grants (SMD-4493; decision 5 of
 * docs/mcp-listen-streams.md), in a table of its own in the same file, so a
 * backup holds the grants and the list as of one moment. A grant is put on it
 * where its live row is deleted, in one transaction with the delete, by one
 * of four ways: the operator's revocation (`dropGrant`), and the library's
 * three, which all come through the adapter's `destroy` for the model
 * `Grant`: a client's sign-out, and a refresh token or an authorization code
 * used twice. Which of the three it is, the server reads from the library's
 * request and says through `ends.way`. What the list keeps of one grant is
 * its entry: the digest by which the grant's tokens name it (layout.ts
 * grantDigest), how it ended and when, and the time it is listed from and
 * until: from its end, or for a sign-out from ACCESS_TTL_S after it, when the
 * last token issued under it has lapsed; until ENDED_LISTED_S, 30 days, after
 * that. It names no client. An entry not yet due is in the file from the
 * sign-out on, so a restart loses nothing, and `listed()` passes over it
 * until its time. The first entry of a digest stands: no grant's id is saved
 * again once its row is deleted, so nothing gives a digest a second. A grant
 * already lapsed, or not there, is given no entry when its row is deleted.
 * `purge()` deletes an entry once its 30 days are up.
 *
 * Beyond the library's contract, for the server (SMD-2285's third cut):
 * - `countClients()`, the registered clients stored, which the server holds
 *   to OB1_AUTH_MAX_CLIENTS;
 * - `grants()` and `dropGrant()`, for the operator's page of grants (SMD-3307):
 *   the live grants, newest first and bounded, each with its client's
 *   registered name and its newest refresh token; and one grant revoked whole, its
 *   rows and the Grant itself, with its listing as ended, in one transaction;
 * - `listed()` and `ended()`, the list's two reads (SMD-4493): which of some
 *   digests are listed now, and one digest's entry whatever its times;
 * - `purge()`, which the server runs once listening and hourly. Registration is
 *   open, as MCP clients expect, so without it the clients of abandoned
 *   sign-ins, and of anyone registering for the sake of it, would fill the
 *   cap for good. A client is idle once it is more than a day old and
 *   nothing that names it (a grant, a code, a refresh token, a sign-in under
 *   way) has been alive for a day; it goes with its registration access
 *   token. The static clients are
 *   configuration, not rows, and a metadata-document client is never stored.
 *
 * WAL mode, so a backup's `VACUUM INTO` runs beside the server
 * (deploy/README.md, "Authorization server").
 *
 *   bun deploy/auth/store.ts --self-check   # the adapter's rules, on a scratch file (CI)
 */
import { Database } from "bun:sqlite";
import { ACCESS_TTL_S, ENDED_LISTED_S, grantDigest, REFRESH_REUSE_GRACE_S, TOKEN_EXCHANGE } from "./layout.ts";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The models whose rows a grant's revocation removes (the memory adapter's list). */
const GRANTABLE = ["AccessToken", "AuthorizationCode", "RefreshToken", "DeviceCode", "BackchannelAuthenticationRequest", "PreAuthorizedCode"];

type Payload = Record<string, unknown> & { grantId?: string; uid?: string; userCode?: string };

/**
 * A live grant as the page of grants shows it (SMD-3307). The times are the
 * library's, in seconds: when it was made, its last renewal (the newest live
 * refresh token's issue, when it is more than a minute after the grant's: the
 * sign-in's own comes a second after it; a rotation, or a second sign-in on
 * the grant, is later), and when it lapses; `refreshTokens` counts its live
 * ones, spent ones included until they lapse (none: an answer never exchanged,
 * a session idle past 14 days, or a client that takes no refresh token; review
 * pass 2). `clientName` is a registered
 * client's own `client_name`, null for a static client or a metadata-document
 * one (whose id names its host), and is the client's word, not a checked one.
 */
export type GrantRow = { id: string; clientId: string; clientName: string | null; accountId: string; scope: string; resources: string[]; createdAt: number | null; renewedAt: number | null; expiresAt: number | null; refreshTokens: number };

/**
 * How a grant came to end, as the list of ended grants keeps it (SMD-4493):
 * the operator revoked it on the page of grants; its client signed out of it,
 * which is a refresh token's revocation; the library ended it for a refresh
 * token, or for an authorization code, used twice; or the library ended it in
 * a request this file does not know.
 */
export type EndWay = "operator" | "sign-out" | "refresh-reuse" | "code-reuse" | "other";
export type LibraryEndWay = Exclude<EndWay, "operator">;

/** An ended grant as the list has it: its digest, its way, and its times in the store's seconds. It is listed from `listedFrom` until `listedUntil`. */
export type EndedGrant = { digest: string; way: EndWay; endedAt: number; listedFrom: number; listedUntil: number };

/**
 * How the library is ending a grant, from the request it does so in
 * (oidc-provider's `ctx.oidc.route`, and the request's `grant_type`). Its
 * revocation endpoint is a client's sign-out. Its token endpoint ends a grant
 * only for a credential used twice, and the grant type says which. Any other
 * request, and none, is "other", which is listed at once, as the two uses
 * twice are: a sign-out alone waits.
 */
export function libraryEndWay(route: unknown, grantType: unknown): LibraryEndWay {
  if (route === "revocation") return "sign-out";
  if (route === "token" && grantType === "refresh_token") return "refresh-reuse";
  if (route === "token" && grantType === "authorization_code") return "code-reuse";
  return "other";
}

/**
 * What the server says to the store of the library's ends of a grant, and
 * hears of each: `way`, how the library is ending the grant whose row it is
 * deleting as this is called ("other" without it); and `listed`, called once
 * such an end is on the list, with the grant's id, the client it was for and
 * its row, for the server's log.
 */
export type Ends = { way?: () => LibraryEndWay; listed?: (grantId: string, clientId: string, ended: EndedGrant) => void };

/** The most grants one listing returns, newest first: each GUI sign-in is a grant of its own, so a busy month holds many. */
export const MAX_GRANTS_LISTED = 500;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS oidc (
  model TEXT NOT NULL,
  id TEXT NOT NULL,
  payload TEXT NOT NULL,
  grant_id TEXT,
  uid TEXT,
  user_code TEXT,
  expires_at INTEGER,
  PRIMARY KEY (model, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS oidc_grant ON oidc (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_uid ON oidc (model, uid) WHERE uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS oidc_user_code ON oidc (model, user_code) WHERE user_code IS NOT NULL;
CREATE TABLE IF NOT EXISTS ended_grant (
  digest TEXT NOT NULL PRIMARY KEY,
  way TEXT NOT NULL,
  ended_at INTEGER NOT NULL,
  listed_from INTEGER NOT NULL,
  listed_until INTEGER NOT NULL
) WITHOUT ROWID;
`;

const nowS = () => Math.floor(Date.now() / 1000);

/** How long after a grant's making its first refresh token may come and still be the sign-in's own, not a renewal: the code's exchange follows the consent by a second or so. */
export const RENEWAL_AFTER_S = 60;
/** A grant's last renewal: its newest live refresh token's issue, when it comes later than the sign-in's own. */
const renewedAfter = (made: number | null, newest: number | null) => (made !== null && newest !== null && newest > made + RENEWAL_AFTER_S ? newest : null);

/**
 * The library's clock tolerance, in seconds: it accepts a token until its
 * `exp` plus this, and its memory adapter keeps a row as long. server.ts sets
 * the provider's `clockTolerance` from it, so the two cannot differ.
 */
export const CLOCK_TOLERANCE = 15;

/**
 * A day, in seconds: how long an expired row is kept before purge() deletes
 * it, and how long a registered client is kept with nothing of its own
 * alive. Keeping expired rows the day is what lets purge() see that a
 * client's last grant lapsed less than a day ago.
 */
export const IDLE_S = 86_400;

/**
 * A JSON path read that cannot throw: NULL for a payload SQLite will not
 * parse. SQLite refuses JSON nested past 1,000 levels (2,000 on older builds),
 * which JSON.parse takes, and a client's registration can carry that: one
 * such row made every purge throw, for good (review, measured). upsert()
 * refuses such a payload; this keeps a row written before that, or by hand,
 * from stopping the purge.
 */
const read = (col: string, path: string) => `CASE WHEN json_valid(${col}) THEN json_extract(${col}, '${path}') END`;

/** The store's statements, prepared once: inside the open's `try`, so a table of another shape is refused there too. */
function prepare(db: Database) {
  const live = "(expires_at IS NULL OR expires_at > $now)";
  return {
    readable: db.query<{ ok: number }, { payload: string }>(`SELECT json_valid($payload) AS ok`),
    upsert: db.query(`INSERT INTO oidc (model, id, payload, grant_id, uid, user_code, expires_at) VALUES ($model, $id, $payload, $grant, $uid, $code, $exp)
      ON CONFLICT (model, id) DO UPDATE SET payload = excluded.payload, grant_id = excluded.grant_id, uid = excluded.uid, user_code = excluded.user_code, expires_at = excluded.expires_at`),
    find: db.query<{ payload: string }, { model: string; id: string; now: number }>(`SELECT payload FROM oidc WHERE model = $model AND id = $id AND ${live}`),
    byUid: db.query<{ payload: string }, { model: string; uid: string; now: number }>(`SELECT payload FROM oidc WHERE model = $model AND uid = $uid AND ${live}`),
    byCode: db.query<{ payload: string }, { model: string; code: string; now: number }>(`SELECT payload FROM oidc WHERE model = $model AND user_code = $code AND ${live}`),
    // The first time it was spent stands: a second consume (a refresh token honoured in its reuse grace, find below) keeps it, so the grace never extends.
    consume: db.query(`UPDATE oidc SET payload = json_set(payload, '$.consumed', coalesce(json_extract(payload, '$.consumed'), $at)) WHERE model = $model AND id = $id`),
    destroy: db.query(`DELETE FROM oidc WHERE model = $model AND id = $id`),
    revoke: db.query(`DELETE FROM oidc WHERE grant_id = $grant AND model IN (${GRANTABLE.map((m) => `'${m}'`).join(", ")})`),
    countClients: db.query<{ n: number }, []>(`SELECT count(*) AS n FROM oidc WHERE model = 'Client'`),
    // The live grants, newest first, one more than asked so the caller knows there are more; each with its live
    // refresh tokens (how many, spent ones included until they lapse, and the newest's issue) and its client's
    // registered name.
    grants: db.query<{ id: string; payload: string; renewed: number | null; refreshes: number; client_name: string | null }, { now: number; limit: number }>(`SELECT g.id, g.payload,
      (SELECT max(${read("r.payload", "$.iat")}) FROM oidc r WHERE r.model = 'RefreshToken' AND r.grant_id = g.id AND (r.expires_at IS NULL OR r.expires_at > $now)) AS renewed,
      (SELECT count(*) FROM oidc r WHERE r.model = 'RefreshToken' AND r.grant_id = g.id AND (r.expires_at IS NULL OR r.expires_at > $now)) AS refreshes,
      (SELECT ${read("c.payload", "$.client_name")} FROM oidc c WHERE c.model = 'Client' AND c.id = ${read("g.payload", "$.clientId")}) AS client_name
      FROM oidc g WHERE g.model = 'Grant' AND (g.expires_at IS NULL OR g.expires_at > $now)
      ORDER BY coalesce(${read("g.payload", "$.iat")}, 0) DESC, g.id LIMIT $limit`),
    // A client older than $before that nothing alive since $before names: a
    // grant, a code or a refresh token (by its clientId), or a sign-in under
    // way (an interaction, by its request's client_id). Its registration access
    // token does not count: it never expires, and it is the client's own, not
    // a use of it. One pass over the table for the names in use, not one per
    // client: per client, a purge of 200 clients over 300,000 rows took 10 s
    // with the server answering nothing (bun:sqlite is synchronous), measured.
    idleClients: db.query<{ id: string }, { before: number }>(`SELECT c.id FROM oidc c WHERE c.model = 'Client'
      AND coalesce(${read("c.payload", "$.client_id_issued_at")}, 0) <= $before
      AND c.id NOT IN (
        SELECT ${read("r.payload", "$.clientId")} FROM oidc r WHERE r.model NOT IN ('Client', 'RegistrationAccessToken', 'Interaction')
          AND (r.expires_at IS NULL OR r.expires_at > $before) AND ${read("r.payload", "$.clientId")} IS NOT NULL
        UNION
        SELECT ${read("i.payload", "$.params.client_id")} FROM oidc i WHERE i.model = 'Interaction'
          AND (i.expires_at IS NULL OR i.expires_at > $before) AND ${read("i.payload", "$.params.client_id")} IS NOT NULL)`),
    // Every idle client and every row naming one, in one statement ($ids a JSON array).
    dropClients: db.query(`DELETE FROM oidc WHERE (model = 'Client' AND id IN (SELECT value FROM json_each($ids)))
      OR ${read("payload", "$.clientId")} IN (SELECT value FROM json_each($ids))`),
    dropExpired: db.query(`DELETE FROM oidc WHERE expires_at IS NOT NULL AND expires_at <= $before`),
    // The list of ended grants (SMD-4493). The first row of a digest stands.
    end: db.query(`INSERT INTO ended_grant (digest, way, ended_at, listed_from, listed_until) VALUES ($digest, $way, $at, $from, $until) ON CONFLICT (digest) DO NOTHING`),
    ended: db.query<{ digest: string; way: string; ended_at: number; listed_from: number; listed_until: number }, { digest: string }>(`SELECT digest, way, ended_at, listed_from, listed_until FROM ended_grant WHERE digest = $digest`),
    // Listed now: from its listing's time, which for a sign-out is after its end, until its 30 days are up.
    listed: db.query<{ digest: string }, { digests: string; now: number }>(`SELECT digest FROM ended_grant WHERE digest IN (SELECT value FROM json_each($digests)) AND listed_from <= $now AND listed_until > $now`),
    dropEnded: db.query(`DELETE FROM ended_grant WHERE listed_until <= $now`),
  };
}

/**
 * Open (or create) the store at `path` and return the adapter factory
 * oidc-provider's `adapter` option takes: one adapter per model name, with
 * `close()` for a clean stop. A file that will not open as this store throws
 * one Error saying what to do. `clock` is for the self-check. `ends` is the
 * server's word on the library's ends of a grant (Ends, above).
 */
export function sqliteAdapter(path: string, clock: () => number = nowS, ends: Ends = {}) {
  let db: Database;
  let q: ReturnType<typeof prepare>;
  try {
    db = new Database(path, { create: true, strict: true });
    // The wait first, so it covers the switch to WAL as well.
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec(SCHEMA);
    q = prepare(db);
  } catch (e) {
    const { code, message } = e as { code?: string; message: string };
    // A file the server cannot open or write is a permissions matter, and
    // dropping the volume would cost every sign-in for nothing; a file that
    // is not this store (corrupt, or another shape) is not.
    const what = code === "SQLITE_CANTOPEN" || code === "SQLITE_READONLY" || code === "SQLITE_PERM"
      ? "the server's user cannot open or write it: check the directory's owner (in the image, /data is bun's, mode 700) and the volume's"
      : "restore it from a backup, or remove the auth-data volume to start empty, after which every client signs in again";
    throw new Error(`the store at ${path} will not open (${code ?? "error"}: ${message}): ${what} (deploy/README.md, "Authorization server")`);
  }
  const parsed = (row: { payload: string } | null) => (row ? (JSON.parse(row.payload) as Payload) : undefined);
  const endedOf = (row: { digest: string; way: string; ended_at: number; listed_from: number; listed_until: number } | null): EndedGrant | null =>
    row && { digest: row.digest, way: row.way as EndWay, endedAt: row.ended_at, listedFrom: row.listed_from, listedUntil: row.listed_until };
  /**
   * One grant's end, inside its caller's transaction: the Grant's row deleted
   * and, when that row was live, its end put on the list. The client it was
   * for and its row on the list, or null when no live grant had that id: a
   * lapsed row goes too, and is not listed. A payload that will not parse (a
   * row written by hand) is a live grant of no client.
   */
  const end = (id: string, way: EndWay): { clientId: string; ended: EndedGrant } | null => {
    const live = q.find.get({ model: "Grant", id, now: clock() });
    q.destroy.run({ model: "Grant", id });
    if (!live) return null;
    let clientId = "";
    try {
      clientId = String((JSON.parse(live.payload) as Payload).clientId ?? "");
    } catch {}
    const at = clock();
    // A sign-out is listed once the last token issued under the grant has lapsed (layout.ts ACCESS_TTL_S); every other end at once.
    const from = way === "sign-out" ? at + ACCESS_TTL_S : at;
    const digest = grantDigest(id);
    q.end.run({ digest, way, at, from, until: from + ENDED_LISTED_S });
    return { clientId, ended: endedOf(q.ended.get({ digest }))! };
  };
  /**
   * An end that failed, said with the grant's id: the library's own report of
   * a fault names none. Nothing of the transaction is kept, so the grant's row
   * stays, with no entry on the list. (The library has by then deleted the
   * grant's tokens, each in a statement of its own, before it asks for the
   * row's delete.) The failure's own kind and code are in the words, since a
   * log that prints this error's stack does not print its cause's.
   */
  const notEnded = (id: string, e: unknown) => {
    const { name, code, message } = e as { name?: string; code?: string; message?: string };
    const why = e instanceof Error ? `${name ?? "Error"}${code ? ` ${code}` : ""}: ${message}` : String(e);
    return new Error(`grant ${id} was not ended: nothing of its end was kept, and its row stays with no entry on the list (${why})`, { cause: e });
  };
  /** The library's end of a grant: its row and its listing, together. The library deletes the grant's other rows itself, in the same turn. */
  const endByLibrary = db.transaction((id: string, way: LibraryEndWay) => end(id, way));

  const factory = (model: string) => ({
    async upsert(id: string, payload: Payload, expiresIn?: number) {
      const json = JSON.stringify(payload);
      // A payload SQLite cannot read (nested past its depth limit) would stop the purge: refused, so the library's save fails and nothing is stored.
      if (!q.readable.get({ payload: json })?.ok) throw new Error(`the store refuses a ${model} payload SQLite cannot read as JSON (nested too deep)`);
      q.upsert.run({
        model,
        id,
        payload: json,
        grant: GRANTABLE.includes(model) ? (payload.grantId ?? null) : null,
        uid: payload.uid ?? null,
        code: payload.userCode ?? null,
        exp: typeof expiresIn === "number" ? clock() + expiresIn + CLOCK_TOLERANCE : null,
      });
    },
    async find(id: string) {
      const found = parsed(q.find.get({ model, id, now: clock() }));
      // A refresh token spent less than REFRESH_REUSE_GRACE_S ago reads as unspent, so the library rotates it again
      // instead of revoking the grant: a client refreshing several times at once (the MCP SDK has no lock) is not signed out.
      // An age below zero (the wall clock stepped back past the spend) is no grace: the token stays spent.
      const age = typeof found?.consumed === "number" ? clock() - found.consumed : -1;
      if (model === "RefreshToken" && age >= 0 && age < REFRESH_REUSE_GRACE_S) delete found!.consumed;
      return found;
    },
    async findByUid(uid: string) {
      return parsed(q.byUid.get({ model, uid, now: clock() }));
    },
    async findByUserCode(userCode: string) {
      return parsed(q.byCode.get({ model, code: userCode, now: clock() }));
    },
    async consume(id: string) {
      q.consume.run({ model, id, at: clock() });
    },
    async destroy(id: string) {
      if (model !== "Grant") {
        q.destroy.run({ model, id });
        return;
      }
      // The library deletes a Grant's row where it ends a grant, and nowhere else (helpers/revoke.js, 9.12.2).
      let done: ReturnType<typeof endByLibrary>;
      try {
        done = endByLibrary(id, ends.way?.() ?? "other");
      } catch (e) {
        throw notEnded(id, e);
      }
      if (done) ends.listed?.(id, done.clientId, done.ended);
    },
    async revokeByGrantId(grantId: string) {
      q.revoke.run({ grant: grantId });
    },
  });
  /** A grant's rows (revokeByGrantId's), the Grant itself and its listing as ended, together: the client it was for and its row on the list when it was live, else null. */
  const dropGrant = db.transaction((id: string) => {
    q.revoke.run({ grant: id });
    return end(id, "operator");
  });
  /** One pass, in one transaction: idle clients (with everything that names them), rows expired a day ago, then ended grants listed their 30 days. */
  const purge = db.transaction(() => {
    const now = clock();
    const before = now - IDLE_S;
    const idle = q.idleClients.all({ before }).map((r) => r.id);
    if (idle.length) q.dropClients.run({ ids: JSON.stringify(idle) });
    const expired = q.dropExpired.run({ before }).changes;
    const ended = q.dropEnded.run({ now }).changes;
    return { clients: idle.length, expired, ended };
  });
  return Object.assign(factory, {
    // The last connection's close checkpoints the WAL into the file (macOS's
    // SQLite then keeps the WAL file, empty; Linux's removes it). A second
    // close is a no-op.
    close: () => db.close(),
    /** The registered clients stored now. */
    countClients: () => q.countClients.get()?.n ?? 0,
    purge: (): { clients: number; expired: number; ended: number } => purge(),
    /** The live grants, newest first, at most `limit`, and whether there are more. A payload that will not parse is skipped. */
    grants: (limit = MAX_GRANTS_LISTED): { grants: GrantRow[]; more: boolean } => {
      const rows = q.grants.all({ now: clock(), limit: limit + 1 });
      const grants = rows.slice(0, limit).flatMap((r): GrantRow[] => {
        let p: Payload;
        try {
          p = JSON.parse(r.payload) as Payload;
        } catch {
          return [];
        }
        const num = (v: unknown) => (typeof v === "number" ? v : null);
        const openid = p.openid as { scope?: unknown } | undefined;
        const resources = p.resources && typeof p.resources === "object" ? (p.resources as Record<string, unknown>) : {};
        const scopes = new Set([openid?.scope, ...Object.values(resources)].flatMap((v) => (typeof v === "string" ? v.split(" ").filter(Boolean) : [])));
        return [{
          id: r.id,
          clientId: String(p.clientId ?? ""),
          clientName: typeof r.client_name === "string" ? r.client_name : null,
          accountId: String(p.accountId ?? ""),
          scope: [...scopes].join(" "),
          resources: Object.keys(resources),
          createdAt: num(p.iat),
          renewedAt: renewedAfter(num(p.iat), num(r.renewed)),
          expiresAt: num(p.exp),
          refreshTokens: r.refreshes,
        }];
      });
      return { grants, more: rows.length > limit };
    },
    /** One grant revoked whole: its codes and tokens and the Grant itself, with its listing as ended, in one transaction. The client it was for and its row on the list, or null when no live grant had that id. */
    dropGrant: (id: string): { clientId: string; ended: EndedGrant } | null => {
      try {
        return dropGrant(id);
      } catch (e) {
        throw notEnded(id, e);
      }
    },
    /** Which of these digests are on the list of ended grants now: from each one's listing until its 30 days are up. */
    listed: (digests: string[]): string[] => q.listed.all({ digests: JSON.stringify(digests), now: clock() }).map((r) => r.digest),
    /** One digest's row on the list, whatever its times: a sign-out's is there before it is listed. Null when the list has none. */
    ended: (digest: string): EndedGrant | null => endedOf(q.ended.get({ digest })),
  });
}

/** The adapter's rules on a scratch file: each a named probe, the run failing on the first that does not hold. */
async function selfCheck(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "ob1-auth-store-"));
  const file = join(dir, "auth.sqlite");
  let failed = 0;
  const expect = (what: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || !detail ? "" : ` — ${detail}`}`);
    if (!ok) failed++;
  };
  /** How many rows of a model and id a file holds: one handle per file, closed at the end. */
  const handles: Database[] = [];
  const counter = (path: string) => {
    const h = new Database(path);
    handles.push(h);
    const q = h.query<{ n: number }, [string, string]>("SELECT count(*) AS n FROM oidc WHERE model = ? AND id = ?");
    return (model: string, id: string) => q.get(model, id)?.n ?? 0;
  };
  try {
    let t = 1_000_000;
    const clock = () => t;
    let open = sqliteAdapter(file, clock);
    const session = open("Session");
    const code = open("AuthorizationCode");
    const refresh = open("RefreshToken");
    const access = open("AccessToken");
    const grant = open("Grant");
    const client = open("Client");
    const device = open("DeviceCode");

    await session.upsert("s1", { uid: "u1", accountId: "operator" }, 60);
    expect("a saved payload is found by its id", (await session.find("s1"))?.accountId === "operator");
    expect("a session is found by its uid", (await session.findByUid("u1"))?.accountId === "operator");
    await open("Interaction").upsert("i1", { uid: "u9" }, 60);
    await open("Interaction").upsert("i2", { userCode: "WXYZ-0000" }, 60);
    expect("a uid or user code another model holds finds nothing", (await session.findByUid("u9")) === undefined && (await open("DeviceCode").findByUserCode("WXYZ-0000")) === undefined);
    expect("an id another model holds is not found", (await code.find("s1")) === undefined);
    await session.upsert("s1", { uid: "u2", accountId: "operator", touched: true }, 60);
    expect("an upsert replaces the row whole, its uid included", (await session.findByUid("u1")) === undefined && (await session.findByUid("u2"))?.touched === true);

    t += 61;
    expect("a row past its expiry but inside the clock tolerance is still found, as the memory adapter keeps it", (await session.find("s1"))?.accountId === "operator");
    t += CLOCK_TOLERANCE;
    expect("an expired row is not found", (await session.find("s1")) === undefined && (await session.findByUid("u2")) === undefined);
    await session.upsert("s1", { uid: "u2", accountId: "operator" }, 60);
    expect("an expired row saved again is found again", (await session.find("s1"))?.accountId === "operator");

    await client.upsert("c1", { client_id: "c1", redirect_uris: ["https://client.example/cb"] });
    t += 10 * 365 * 86_400;
    expect("a row saved with no expiry never expires (a registered client)", (await client.find("c1"))?.client_id === "c1");

    await code.upsert("k1", { grantId: "g1", accountId: "operator" }, 60);
    await refresh.upsert("r1", { grantId: "g1" }, 3600);
    await access.upsert("a1", { grantId: "g1" }, 600);
    await refresh.upsert("r2", { grantId: "g2" }, 3600);
    await grant.upsert("g1", { accountId: "operator", grantId: "g1" }, 86_400);
    await code.consume("k1");
    const consumed = await code.find("k1");
    expect("consume stamps the payload's `consumed` with the time", consumed?.consumed === t && consumed?.accountId === "operator");
    await access.revokeByGrantId("g1");
    expect(
      "revoking a grant through one model's adapter removes every grantable row of it",
      (await code.find("k1")) === undefined && (await refresh.find("r1")) === undefined && (await access.find("a1")) === undefined,
    );
    expect("revoking a grant leaves another grant's rows", (await refresh.find("r2")) !== undefined);
    expect("revoking a grant leaves the Grant itself, which the library destroys on its own", (await grant.find("g1"))?.accountId === "operator");
    await grant.destroy("g1");
    expect("destroy removes the row", (await grant.find("g1")) === undefined);

    // The page of grants (SMD-3307): the live ones newest first, each with its last renewal and its client's own name.
    await client.upsert("named", { client_id: "named", client_name: "Claude Code" });
    await grant.upsert("ga", { accountId: "operator", clientId: "named", iat: t - 100, exp: t + 86_400, openid: { scope: "openid offline_access" }, resources: { "https://b.example/mcp": "brain:read" } }, 86_400);
    await grant.upsert("gb", { accountId: "operator", clientId: "gui", iat: t - 50, exp: t + 86_400, resources: { "https://b.example/api": "brain:write" } }, 86_400);
    await grant.upsert("gold", { accountId: "operator", clientId: "gui", iat: t - 200, exp: t + 10 }, 10);
    await refresh.upsert("ra1", { grantId: "ga", iat: t - 100 }, 3600);
    await refresh.upsert("ra2", { grantId: "ga", iat: t - 20 }, 3600);
    await refresh.upsert("rb1", { grantId: "gb", iat: t - 50 }, 10);
    await grant.upsert("gc", { accountId: "operator", clientId: "gui", iat: t - 40, exp: t + 86_400 }, 86_400);
    await refresh.upsert("rc1", { grantId: "gc", iat: t - 39 }, 3600);
    // Rotated long ago, its newer token since lapsed: the renewal reads the live tokens alone (review pass 2's mutant S21).
    await grant.upsert("gd", { accountId: "operator", clientId: "gui", iat: t - 400, exp: t + 86_400 }, 86_400);
    await refresh.upsert("rd1", { grantId: "gd", iat: t - 399 }, 3600);
    await refresh.upsert("rd2", { grantId: "gd", iat: t - 200 }, 10);
    t += 11 + CLOCK_TOLERANCE;
    const listed = open.grants();
    const ga = listed.grants.find((g) => g.id === "ga");
    const gc = listed.grants.find((g) => g.id === "gc");
    const gd = listed.grants.find((g) => g.id === "gd");
    expect("the live grants are listed newest first, an expired one left out", listed.grants.map((g) => g.id).join() === "gc,gb,ga,gd" && !listed.more, JSON.stringify(listed));
    expect("a grant's row names its client, the registered name, its scopes, resources and times, its lapse included", ga?.clientId === "named" && ga.clientName === "Claude Code" && ga.scope === "openid offline_access brain:read" && ga.resources.join() === "https://b.example/mcp" && ga.createdAt === t - 111 - CLOCK_TOLERANCE && ga.expiresAt === t + 86_400 - 11 - CLOCK_TOLERANCE, JSON.stringify(ga));
    expect("a rotated grant's last renewal is its newest live refresh token's issue, and it counts both", ga?.renewedAt === t - 31 - CLOCK_TOLERANCE && ga.refreshTokens === 2, JSON.stringify(ga));
    expect("one live refresh token is the sign-in's own, no renewal", gc?.renewedAt === null && gc.refreshTokens === 1, JSON.stringify(gc));
    expect("a refresh token lapsed is no renewal, nor counted: the live one left is the sign-in's own", gd?.renewedAt === null && gd.refreshTokens === 1, JSON.stringify(gd));
    expect("a static client's grant has no registered name, and with its refresh tokens lapsed no renewal and none counted", listed.grants[1]?.clientName === null && listed.grants[1]?.renewedAt === null && listed.grants[1]?.refreshTokens === 0, JSON.stringify(listed.grants[1]));
    expect("a listing is bounded, and says there are more", open.grants(1).grants.length === 1 && open.grants(1).more);
    // A payload JSON.parse will not read (a row written by hand): skipped, the listing still answering.
    const rawList = new Database(file);
    rawList.query("INSERT INTO oidc (model, id, payload, expires_at) VALUES ('Grant', 'gbad', '{not json', ?)").run(t + 600);
    rawList.close();
    let listThrew = "";
    let withBad: { grants: { id: string }[] } = { grants: [] };
    try {
      withBad = open.grants();
    } catch (e) {
      listThrew = (e as Error).message;
    }
    expect("a grant whose payload will not parse is skipped, not the listing's end", listThrew === "" && !withBad.grants.some((g) => g.id === "gbad") && withBad.grants.length === 4, listThrew || JSON.stringify(withBad.grants.map((g) => g.id)));
    await grant.destroy("gbad");
    expect("dropping a grant removes its refresh tokens and the Grant, and names the client it was for", open.dropGrant("ga")?.clientId === "named" && (await refresh.find("ra2")) === undefined && (await grant.find("ga")) === undefined && open.grants().grants.map((g) => g.id).join() === "gc,gb,gd");
    expect("dropping a grant that is not there says so", open.dropGrant("ga") === null && open.dropGrant("no-such-grant") === null);
    // A grant lapsed but not yet purged (a stale page's revoke): removed all the same, and said as no live grant (review pass 3).
    await grant.upsert("glapsed", { accountId: "operator", clientId: "named", iat: t - 100, exp: t - 1 }, -CLOCK_TOLERANCE - 1);
    const lapsedSaid = open.dropGrant("glapsed");
    const peek = new Database(file, { readonly: true });
    const lapsedLeft = peek.query<{ n: number }, []>("SELECT count(*) AS n FROM oidc WHERE model = 'Grant' AND id = 'glapsed'").get()?.n;
    peek.close();
    expect("dropping a lapsed grant removes it and says no live grant had that id", lapsedSaid === null && lapsedLeft === 0);
    await grant.destroy("gb");
    await grant.destroy("gc");
    await grant.destroy("gd");
    expect("with no word from the server of the way, the library's end of a grant is listed as other, at once", open.ended(grantDigest("gc"))?.way === "other" && open.listed([grantDigest("gc")]).length === 1, JSON.stringify(open.ended(grantDigest("gc"))));

    await device.upsert("d1", { userCode: "ABCD-EFGH", grantId: "g3" }, 600);
    expect("a device code is found by its user code", (await device.findByUserCode("ABCD-EFGH")) !== undefined);
    await device.upsert("d1", { userCode: "IJKL-MNOP", grantId: "g3" }, 600);
    expect("an upsert moves the user code with the row", (await device.findByUserCode("ABCD-EFGH")) === undefined && (await device.findByUserCode("IJKL-MNOP")) !== undefined);
    t += 601 + CLOCK_TOLERANCE;
    expect("an expired device code is not found by its user code", (await device.findByUserCode("IJKL-MNOP")) === undefined);

    await code.upsert("same", { accountId: "code" }, 60);
    await refresh.upsert("same", { accountId: "refresh" }, 60);
    // A refresh token's reuse grace (SMD-2286): unspent to find for 10 s after its first spend, however often presented, a later spend keeping the first time.
    await refresh.upsert("rg", { grantId: "g4" }, 3600);
    await refresh.consume("rg");
    const spentAt = t;
    t += 4;
    expect("a refresh token spent 4 s ago reads as unspent (the reuse grace)", (await refresh.find("rg"))?.consumed === undefined);
    await refresh.consume("rg");
    t += REFRESH_REUSE_GRACE_S - 5;
    expect(`at ${REFRESH_REUSE_GRACE_S - 1} s, after a second spend, still unspent: the grace runs from the first`, (await refresh.find("rg"))?.consumed === undefined);
    await refresh.consume("rg");
    t += 1;
    const late = await refresh.find("rg");
    expect(`at ${REFRESH_REUSE_GRACE_S} s it reads as spent, stamped with its first spend, which the later consumes kept`, late?.consumed === spentAt && REFRESH_REUSE_GRACE_S === 10, JSON.stringify(late));
    const now0 = t;
    t = spentAt - 7200;
    expect("the wall clock stepped back two hours past the spend: still spent, no grace reopened", (await refresh.find("rg"))?.consumed === spentAt);
    t = now0;
    await code.upsert("kg", { grantId: "g4" }, 60);
    await code.consume("kg");
    expect("a code spent a second ago reads as spent: the grace is a refresh token's alone", (await code.find("kg"))?.consumed === t);
    await code.consume("same");
    await code.destroy("same");
    const other = await refresh.find("same");
    expect("consume and destroy touch only their own model's row of an id", other?.accountId === "refresh" && other?.consumed === undefined);

    open.close();
    open = sqliteAdapter(file, clock);
    expect("a second open of the file finds what the first saved (a restart)", (await open("Client").find("c1"))?.client_id === "c1" && (await open("RefreshToken").find("r2")) !== undefined);
    const look = new Database(file);
    expect("the file is in WAL mode, so a backup can run beside the server", look.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode === "wal");
    look.close();
    open.close();
    expect("close() checkpoints the WAL into the file, so a stop leaves nothing in it", !existsSync(`${file}-wal`) || statSync(`${file}-wal`).size === 0);
    let again = "";
    try {
      open.close();
    } catch (e) {
      again = (e as Error).message;
    }
    expect("a second close() is a no-op (a second stop signal)", again === "", again);

    // purge() and countClients(), on a file of their own.
    let u = 2_000_000;
    const pclock = () => u;
    const ps = sqliteAdapter(join(dir, "purge.sqlite"), pclock);
    const day = IDLE_S;
    const registered = (id: string, issuedAgo: number) => ps("Client").upsert(id, { client_id: id, client_id_issued_at: u - issuedAgo });
    await registered("fresh", 60); // registered a minute ago, never used
    await registered("abandoned", day + 60); // over a day old, never used
    await ps("RegistrationAccessToken").upsert("rat-abandoned", { clientId: "abandoned" });
    await registered("granted", 10 * day); // old, with a live grant
    await ps("Grant").upsert("g-live", { clientId: "granted", accountId: "operator" }, 30 * day);
    await registered("lapsed-lately", 10 * day); // its grant lapsed an hour ago
    await ps("Grant").upsert("g-lately", { clientId: "lapsed-lately" }, -3600 - CLOCK_TOLERANCE);
    await registered("lapsed-long", 10 * day); // its refresh token lapsed two days ago
    await ps("RefreshToken").upsert("rt-long", { clientId: "lapsed-long", grantId: "g-long" }, -2 * day - CLOCK_TOLERANCE);
    await ps("Session").upsert("s-old", { uid: "u-old" }, -2 * day - CLOCK_TOLERANCE); // expired two days ago
    await ps("Session").upsert("s-new", { uid: "u-new" }, -60 - CLOCK_TOLERANCE); // expired a minute ago
    expect("countClients() counts the registered clients stored", ps.countClients() === 5);
    const purged = ps.purge();
    const inPurge = counter(join(dir, "purge.sqlite"));
    const gone = async (model: string, id: string) => inPurge(model, id) === 0;
    expect(
      "purge() removes a client over a day old that nothing ever used, with its registration token, and one whose last token lapsed over a day ago, with that token",
      (await gone("Client", "abandoned")) && (await gone("RegistrationAccessToken", "rat-abandoned")) && (await gone("Client", "lapsed-long")) && (await gone("RefreshToken", "rt-long")),
      JSON.stringify(purged),
    );
    expect(
      "purge() keeps a client registered within the day, one with a live grant, and one whose grant lapsed within the day",
      !(await gone("Client", "fresh")) && !(await gone("Client", "granted")) && !(await gone("Client", "lapsed-lately")) && !(await gone("Grant", "g-live")),
    );
    expect("purge() deletes a row expired over a day ago and keeps one expired within the day", (await gone("Session", "s-old")) && !(await gone("Session", "s-new")));
    expect("purge() says what it removed", purged.clients === 2 && purged.expired === 1, JSON.stringify(purged));
    expect("countClients() counts what is left", ps.countClients() === 3);
    u += 2 * day;
    const later = ps.purge();
    expect("two days on, every client with nothing alive goes, and the lapsed grant with its client", later.clients === 2 && (await gone("Client", "fresh")) && (await gone("Client", "lapsed-lately")) && (await gone("Grant", "g-lately")) && !(await gone("Client", "granted")), JSON.stringify(later));
    ps.close();

    // The day itself, and its edges: a day is 86,400 s, not whatever IDLE_S says.
    expect("a day is 86,400 s", IDLE_S === 86_400);
    let w = 3_000_000;
    const edge = sqliteAdapter(join(dir, "edge.sqlite"), () => w);
    await edge("Client").upsert("day-old", { client_id: "day-old", client_id_issued_at: w - 86_400 });
    await edge("Client").upsert("day-old-less-1", { client_id: "day-old-less-1", client_id_issued_at: w - 86_399 });
    await edge("Client").upsert("code-only", { client_id: "code-only", client_id_issued_at: w - 10 * 86_400 });
    await edge("AuthorizationCode").upsert("code-1", { clientId: "code-only", grantId: "gx" }, 60);
    await edge("Client").upsert("signing-in", { client_id: "signing-in", client_id_issued_at: w - 10 * 86_400 });
    await edge("Interaction").upsert("int-1", { params: { client_id: "signing-in" }, uid: "int-1" }, 600);
    await edge("Client").upsert("grant-day-ago", { client_id: "grant-day-ago", client_id_issued_at: w - 10 * 86_400 });
    await edge("Grant").upsert("g-day-ago", { clientId: "grant-day-ago" }, -86_400 - CLOCK_TOLERANCE); // lapsed exactly a day ago
    await edge("Client").upsert("grant-day-ago-less-1", { client_id: "grant-day-ago-less-1", client_id_issued_at: w - 10 * 86_400 });
    await edge("Grant").upsert("g-day-ago-less-1", { clientId: "grant-day-ago-less-1" }, -86_399 - CLOCK_TOLERANCE); // a second inside the day
    await edge("Session").upsert("s-edge", { uid: "u-edge" }, -86_400 - CLOCK_TOLERANCE); // its expiry exactly a day ago
    await edge("Session").upsert("s-edge-1", { uid: "u-edge-1" }, -86_399 - CLOCK_TOLERANCE); // a second inside the day
    edge.purge();
    const inEdge = counter(join(dir, "edge.sqlite"));
    const left = (id: string, model = "Client") => inEdge(model, id) === 1;
    expect("a client exactly a day old with nothing alive goes; a second younger, it stays", !left("day-old") && left("day-old-less-1"));
    expect("a client whose last grant lapsed exactly a day ago goes; a second later, it stays", !left("grant-day-ago") && left("grant-day-ago-less-1"));
    expect("a live authorization code alone keeps its client", left("code-only"));
    expect("a sign-in under way (an interaction naming the client) keeps its client", left("signing-in"));
    expect("a row whose expiry was exactly a day ago goes; a second later, it stays", !left("s-edge", "Session") && left("s-edge-1", "Session"));
    // A live interaction with no client_id, or one expired over a day ago, keeps no client; an interaction expired exactly a day ago keeps none.
    await edge("Client").upsert("nameless-beside", { client_id: "nameless-beside", client_id_issued_at: w - 10 * 86_400 });
    await edge("Interaction").upsert("int-nameless", { uid: "int-nameless", params: {} }, 600);
    await edge("Client").upsert("int-long-gone", { client_id: "int-long-gone", client_id_issued_at: w - 10 * 86_400 });
    await edge("Interaction").upsert("int-old", { uid: "int-old", params: { client_id: "int-long-gone" } }, -2 * 86_400 - CLOCK_TOLERANCE);
    await edge("Client").upsert("int-day-ago", { client_id: "int-day-ago", client_id_issued_at: w - 10 * 86_400 });
    await edge("Interaction").upsert("int-edge", { uid: "int-edge", params: { client_id: "int-day-ago" } }, -86_400 - CLOCK_TOLERANCE);
    edge.purge();
    expect("an interaction with no client_id stops nothing being purged, and one expired over a day ago, or exactly a day ago, keeps no client", !left("nameless-beside") && !left("int-long-gone") && !left("int-day-ago"));

    // A payload SQLite cannot read: refused at write, and one already stored stops nothing.
    const deep = (n: number): unknown => (n ? { d: deep(n - 1) } : 1);
    let refusedDeep = "";
    try {
      await edge("Client").upsert("too-deep", { client_id: "too-deep", jwks: { keys: [], x: deep(2_500) } });
    } catch (e) {
      refusedDeep = (e as Error).message;
    }
    expect("a payload nested past SQLite's depth limit is refused at write, and not stored", /SQLite cannot read as JSON/.test(refusedDeep) && !left("too-deep") && edge.countClients() >= 0, refusedDeep || "stored");
    const poison = new Database(join(dir, "edge.sqlite"));
    poison.query("INSERT INTO oidc (model, id, payload, expires_at) VALUES ('Client', 'poison', ?, NULL)").run(JSON.stringify({ client_id: "poison", x: deep(2_500) }));
    poison.query("INSERT INTO oidc (model, id, payload, expires_at) VALUES ('Grant', 'poison-g', ?, ?)").run(JSON.stringify({ clientId: "x", y: deep(2_500) }), w - 3 * 86_400);
    poison.close();
    await edge("Client").upsert("idle-beside-poison", { client_id: "idle-beside-poison", client_id_issued_at: w - 10 * 86_400 });
    let purgeThrew = "";
    let afterPoison = { clients: 0, expired: 0 };
    try {
      afterPoison = edge.purge();
    } catch (e) {
      purgeThrew = (e as Error).message;
    }
    expect(
      "rows SQLite cannot read, already stored, stop no purge: the unreadable client goes as idle, the expired row goes, and an idle client beside them goes",
      purgeThrew === "" && !left("poison") && !left("poison-g", "Grant") && !left("idle-beside-poison"),
      purgeThrew || JSON.stringify(afterPoison),
    );
    edge.close();

    // The list of ended grants (SMD-4493), on a file of its own: each way onto it, a sign-out's wait, the 30 days, and what is not an end.
    expect("an access token lasts 600 s and an ended grant is listed 30 days, a grant's own life", ACCESS_TTL_S === 600 && ENDED_LISTED_S === 30 * 86_400);
    const ways = [["revocation", undefined], ["revocation", "refresh_token"], ["token", "refresh_token"], ["token", "authorization_code"], ["token", TOKEN_EXCHANGE], ["token", undefined], ["end_session", undefined], [undefined, undefined], ["authorization", "refresh_token"]].map(([route, type]) => libraryEndWay(route, type)).join();
    expect("the library's request says how it ends a grant: its revocation endpoint a sign-out, a token request by its grant type, anything else other", ways === "sign-out,sign-out,refresh-reuse,code-reuse,other,other,other,other,other", ways);
    let v = 4_000_000;
    let how: LibraryEndWay | undefined;
    const said: { id: string; clientId: string; ended: EndedGrant; committed: boolean }[] = [];
    const endedFile = join(dir, "ended.sqlite");
    // What another connection sees as the server is told: the row on the list, and the grant's own row gone.
    const committed = (id: string, digest: string) => {
      const sees = seen.query<{ listed: number; grant: number }, [string, string]>("SELECT (SELECT count(*) FROM ended_grant WHERE digest = ?) AS listed, (SELECT count(*) FROM oidc WHERE model = 'Grant' AND id = ?) AS grant").get(digest, id);
      return sees?.listed === 1 && sees.grant === 0;
    };
    const openEnded = () => sqliteAdapter(endedFile, () => v, { way: () => how ?? "other", listed: (id, clientId, ended) => said.push({ id, clientId, ended, committed: committed(id, ended.digest) }) });
    let es = openEnded();
    const seen = new Database(endedFile, { readonly: true });
    handles.push(seen);
    const inEnded = counter(endedFile);
    const saveGrant = (id: string, clientId = "c-ended") => es("Grant").upsert(id, { accountId: "operator", clientId, iat: v }, 30 * day);
    const row = (way: EndWay, at: number, wait = 0) => JSON.stringify({ digest: "", way, endedAt: at, listedFrom: at + wait, listedUntil: at + wait + 30 * 86_400 });
    const rowOf = (id: string) => JSON.stringify({ ...es.ended(grantDigest(id)), digest: "" });

    await saveGrant("g-out");
    await es("RefreshToken").upsert("rt-out", { grantId: "g-out", clientId: "c-ended" }, 14 * day);
    expect("a live grant is not on the list, and has no row there", es.ended(grantDigest("g-out")) === null && es.listed([grantDigest("g-out")]).length === 0);
    // Each grant is ended some time after it was made: an end's time is the delete's, not the grant's own.
    v += 700;
    how = "sign-out";
    const outAt = v;
    await es("Grant").destroy("g-out");
    expect("a sign-out deletes the grant's row and writes its row on the list: the digest its tokens name it by, listed from 600 s on, until 30 days after that", inEnded("Grant", "g-out") === 0 && es.ended(grantDigest("g-out"))?.digest === grantDigest("g-out") && rowOf("g-out") === row("sign-out", outAt, 600), rowOf("g-out"));
    expect("the server is told the end once it is listed: the grant's id, its client and its row", said.length === 1 && said[0].id === "g-out" && said[0].clientId === "c-ended" && JSON.stringify(said[0].ended) === JSON.stringify(es.ended(grantDigest("g-out"))), JSON.stringify(said));
    expect("it is told after the end is committed: another connection sees the row by then, and the grant's own gone", said[0]?.committed === true);
    expect("a signed-out grant is not listed at its sign-out", es.listed([grantDigest("g-out")]).length === 0);
    v = outAt + 599;
    expect("nor 599 s on", es.listed([grantDigest("g-out")]).length === 0);
    const early = es.purge();
    expect("the purge leaves a row not yet due", early.ended === 0 && rowOf("g-out") === row("sign-out", outAt, 600), JSON.stringify(early));
    es.close();
    es = openEnded();
    expect("a restart inside the 600 s keeps its row, still not listed", rowOf("g-out") === row("sign-out", outAt, 600) && es.listed([grantDigest("g-out")]).length === 0, rowOf("g-out"));
    v = outAt + 600;
    expect("at 600 s it is listed", es.listed([grantDigest("g-out")]).join() === grantDigest("g-out"));
    es.close();
    v = outAt + 4 * 3600;
    es = openEnded();
    expect("a server away across the due time lists it once back", es.listed([grantDigest("g-out")]).join() === grantDigest("g-out"));

    const atOnce: [LibraryEndWay, string][] = [["refresh-reuse", "g-refresh"], ["code-reuse", "g-code"], ["other", "g-other"]];
    for (const [way, id] of atOnce) {
      await saveGrant(id);
      v += 7;
      how = way;
      await es("Grant").destroy(id);
      expect(`a grant the library ends as ${way} is listed at once, with that way`, rowOf(id) === row(way, v) && es.listed([grantDigest(id)]).join() === grantDigest(id), rowOf(id));
    }
    const refreshRow = rowOf("g-refresh");
    how = undefined;
    await saveGrant("g-op", "c-op");
    await es("RefreshToken").upsert("rt-op", { grantId: "g-op", clientId: "c-op" }, 14 * day);
    v += 7;
    const toldBefore = said.length;
    const dropped = es.dropGrant("g-op");
    expect("the operator's revocation is listed at once, as the operator's, and answers with the client and the row", dropped?.clientId === "c-op" && JSON.stringify(dropped.ended) === JSON.stringify(es.ended(grantDigest("g-op"))) && rowOf("g-op") === row("operator", v) && es.listed([grantDigest("g-op")]).length === 1 && inEnded("RefreshToken", "rt-op") === 0, JSON.stringify(dropped));
    expect("the operator's revocation is its caller's to log: the library's listener is not called", said.length === toldBefore);
    const asked = es.listed([grantDigest("g-op"), grantDigest("no-such-grant"), grantDigest("g-refresh"), "not-a-digest"]).sort().join();
    expect("a question of several digests is answered with the listed ones alone, and one of none with none", asked === [grantDigest("g-op"), grantDigest("g-refresh")].sort().join() && es.listed([]).length === 0, asked);

    // What is not an end: no row deleted, a lapsed row deleted, another model's row of the id.
    const listRows = () => seen.query<{ n: number }, []>("SELECT count(*) AS n FROM ended_grant").get()?.n;
    const had = listRows();
    const toldSoFar = said.length;
    how = "sign-out";
    await es("Grant").destroy("no-such-grant");
    await es("Grant").upsert("g-lapsed", { accountId: "operator", clientId: "c-ended", iat: v - 100 }, -CLOCK_TOLERANCE - 1);
    await es("Grant").destroy("g-lapsed");
    await es("Grant").upsert("g-lapsed-op", { accountId: "operator", clientId: "c-ended", iat: v - 100 }, -CLOCK_TOLERANCE - 1);
    const lapsedOp = es.dropGrant("g-lapsed-op");
    await saveGrant("g-kept");
    await es("RefreshToken").upsert("g-kept", { grantId: "g-kept", clientId: "c-ended" }, 14 * day);
    await es("RefreshToken").destroy("g-kept");
    await es("AccessToken").revokeByGrantId("g-kept");
    expect("deleting no row, a lapsed grant's row (the library's delete or the operator's), or another model's row of a grant's id lists nothing and tells no one", listRows() === had && said.length === toldSoFar && lapsedOp === null && inEnded("Grant", "g-lapsed") === 0 && inEnded("Grant", "g-lapsed-op") === 0 && inEnded("Grant", "g-kept") === 1 && es.ended(grantDigest("g-kept")) === null, `${listRows()} rows, ${said.length} told`);
    // A payload that will not parse, written by hand: a live grant of no client, ended and listed all the same.
    const rawEnded = new Database(endedFile);
    rawEnded.query("INSERT INTO oidc (model, id, payload, expires_at) VALUES ('Grant', 'g-bad', '{not json', ?)").run(v + 600);
    rawEnded.close();
    how = "refresh-reuse";
    await es("Grant").destroy("g-bad");
    expect("a grant whose payload will not parse is ended and listed, its client said as none", rowOf("g-bad") === row("refresh-reuse", v) && said.at(-1)?.id === "g-bad" && said.at(-1)?.clientId === "", JSON.stringify(said.at(-1)));
    expect("a later end of the same way leaves an earlier one's entry as it was", rowOf("g-refresh") === refreshRow && rowOf("g-refresh") !== rowOf("g-bad"), rowOf("g-refresh"));

    // The first row of a digest stands: an id ended once more, another way, later, changes nothing.
    v += 50;
    await saveGrant("g-out");
    how = "refresh-reuse";
    await es("Grant").destroy("g-out");
    expect("the first row of a digest stands, and it is the row told", rowOf("g-out") === row("sign-out", outAt, 600) && said.at(-1)?.id === "g-out" && said.at(-1)?.ended.way === "sign-out", rowOf("g-out"));

    // A row on the list names no client: the purge frees a client whose grant ended, and leaves the list.
    await es("Client").upsert("c-op", { client_id: "c-op", client_id_issued_at: v - 10 * day });
    const freed = es.purge();
    expect("the purge frees a registered client whose one grant was revoked, the list keeping its row", freed.clients === 1 && inEnded("Client", "c-op") === 0 && es.ended(grantDigest("g-op")) !== null && freed.ended === 0, JSON.stringify(freed));

    // The 30 days, to the second, and from the listing: listed until them, purged at them. The signed-out grant's are up first.
    const outUntil = outAt + 600 + 30 * 86_400;
    v = outUntil - 1;
    const keptByPurge = es.purge();
    expect("a second before its 30 days are up, which run from its listing, a signed-out grant is listed, and the purge keeps its row", es.listed([grantDigest("g-out")]).length === 1 && keptByPurge.ended === 0 && es.ended(grantDigest("g-out")) !== null, JSON.stringify(keptByPurge));
    v = outUntil;
    const stillRow = es.ended(grantDigest("g-out")) !== null;
    const notListed = es.listed([grantDigest("g-out")]).length === 0;
    const atUntil = es.purge();
    expect("at its 30 days it is listed no more, and the purge deletes its row alone, and says so", stillRow && notListed && es.ended(grantDigest("g-out")) === null && atUntil.ended === 1 && es.listed([grantDigest("g-op")]).length === 1, JSON.stringify(atUntil));

    // The row and the delete are one transaction: a list that cannot be written keeps the grant's row, and in the operator's revocation its tokens.
    await saveGrant("g-both");
    await es("RefreshToken").upsert("rt-both", { grantId: "g-both", clientId: "c-ended" }, 14 * day);
    const breaker = new Database(endedFile);
    breaker.exec("ALTER TABLE ended_grant RENAME TO ended_grant_away");
    breaker.close();
    let libraryThrew = "";
    let operatorThrew = "";
    how = "sign-out";
    try {
      await es("Grant").destroy("g-both");
    } catch (e) {
      libraryThrew = (e as Error).message;
    }
    try {
      es.dropGrant("g-both");
    } catch (e) {
      operatorThrew = (e as Error).message;
    }
    expect("with the list unwritable, the library's delete of the grant's row fails and the row stays, and the operator's revocation fails whole, the grant's refresh token kept too, each failure naming the grant and what failed", libraryThrew.includes("grant g-both was not ended") && operatorThrew.includes("grant g-both was not ended") && libraryThrew.includes("SQLiteError") && operatorThrew.includes("no such table") && inEnded("Grant", "g-both") === 1 && inEnded("RefreshToken", "rt-both") === 1, `${libraryThrew || "no throw"} / ${operatorThrew || "no throw"}`);
    es.close();
    // A store from before the list has no such table: the open makes it, empty, and the grant ends as any.
    es = openEnded();
    const made = es.dropGrant("g-both");
    expect("a file with no list is given an empty one at its open, and a grant then ends onto it", made?.ended.way === "operator" && es.ended(grantDigest("g-op")) === null && es.listed([grantDigest("g-both")]).length === 1 && inEnded("RefreshToken", "rt-both") === 0, JSON.stringify(made));
    es.close();

    // At scale, one pass: 2,000 clients, half idle, over 30,000 rows. Per client it took seconds with the server answering nothing.
    const big = sqliteAdapter(join(dir, "big.sqlite"), () => w);
    const raw = new Database(join(dir, "big.sqlite"));
    raw.transaction(() => {
      const ins = raw.query("INSERT INTO oidc (model, id, payload, expires_at) VALUES (?, ?, ?, ?)");
      for (let i = 0; i < 2_000; i++) ins.run("Client", `c${i}`, JSON.stringify({ client_id: `c${i}`, client_id_issued_at: w - 10 * 86_400 }), null);
      for (let i = 0; i < 30_000; i++) ins.run("Grant", `g${i}`, JSON.stringify({ clientId: `c${(i % 1_000) * 2}` }), w + 86_400);
    })();
    raw.close();
    const t0 = performance.now();
    const bigPurge = big.purge();
    const took = performance.now() - t0;
    expect("a purge of 2,000 clients over 30,000 rows takes one pass, under 2 s, and removes the 1,000 idle ones", took < 2_000 && bigPurge.clients === 1_000 && big.countClients() === 1_000, `${took.toFixed(0)} ms, ${JSON.stringify(bigPurge)}`);
    big.close();
    const junk = join(dir, "junk.sqlite");
    await Bun.write(junk, "not a database, ".repeat(512));
    let refused = "";
    try {
      sqliteAdapter(junk, clock);
    } catch (e) {
      refused = (e as Error).message;
    }
    expect("a file that is not a store is refused with what to do", refused.includes(`the store at ${junk} will not open (SQLITE_NOTADB`) && refused.includes("restore it from a backup"), refused || "opened");
    const shaped = join(dir, "shaped.sqlite");
    new Database(shaped).exec("CREATE TABLE oidc (model TEXT, id TEXT, grant_id TEXT, uid TEXT, user_code TEXT)"); // indexable, so it fails at the statements, not the schema
    refused = "";
    try {
      sqliteAdapter(shaped, clock);
    } catch (e) {
      refused = (e as Error).message;
    }
    expect("a store of another shape is refused the same way, not with a bare error", refused.includes(`the store at ${shaped} will not open`) && refused.includes("restore it from a backup"), refused || "opened");
    const locked = join(dir, "locked");
    mkdirSync(locked, { mode: 0o500 });
    refused = "";
    try {
      sqliteAdapter(join(locked, "auth.sqlite"), clock);
    } catch (e) {
      refused = (e as Error).message;
    }
    chmodSync(locked, 0o700);
    // As root (a container's default) the directory's mode does not stop the open, and there is nothing to refuse.
    expect(
      "a directory the server cannot write is a permissions matter, with no advice to drop the volume",
      process.getuid?.() === 0 || (refused.includes("SQLITE_CANTOPEN") && refused.includes("check the directory's owner") && !refused.includes("remove the auth-data volume")),
      refused || "opened",
    );
  } finally {
    for (const h of handles) h.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? `\n${failed} probe(s) failed` : "\nall probes hold");
  return failed ? 1 : 0;
}

if (import.meta.main && process.argv.includes("--self-check")) process.exit(await selfCheck());
