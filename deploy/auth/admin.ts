/**
 * admin.ts — the authorization server's admin listener, which the operator
 * GUI's page of grants reads and revokes through (SMD-3307 PR 3; ADR decision
 * 15's revocation page), and which the MCP server asks of the grants its
 * listen streams are held under, once a minute where it holds any
 * (SMD-4493; decision 5 of
 * docs/mcp-listen-streams.md). server.ts serves it on its own port,
 * ADMIN_PORT, on the `auth` service's networks: the `mesh`, where the GUI and
 * the MCP server reach it, and `auth-egress`, which holds the authorization
 * server alone. No proxy rule routes to it (check 28 of
 * scripts/check-consistency.ts holds every route table and who joins each
 * network) and no host port publishes it. On a Linux engine a process on the
 * host can still reach the container's bridge address, as it can port 3000's;
 * the credentials below are what guard it (review pass 1).
 *
 * Every request presents a static client's credentials as HTTP Basic (the
 * client id and secret form-urlencoded, as RFC 6749 §2.3.1 has them for the
 * token endpoint), the secret from deploy/.env, compared in constant time.
 * The path says whose: `/ended-grants` takes an `exchange` client's, which is
 * a tier's MCP server (layout.ts: `mcp`, `mcp-canary`, `mcp-working`), and
 * every other path, a route or not, takes a `gui` client's. Neither kind's
 * credentials are taken where the other's are. Any other credential, or
 * none, is 401 in the same words on every path and before the route is
 * read, so a caller without one learns nothing of the routes. The handler
 * counts every failure against the socket's address, in a window server.ts
 * hands it, 20 in 15 minutes (the token endpoint's numbers), and answers
 * that address 429 for the rest of the window.
 *
 * The GUI's routes:
 * - `GET /grants`: the live grants, newest first and bounded (store.ts
 *   `grants()`), as JSON `{ grants, more }`;
 * - `POST /grants/<id>/revoke`: the grant revoked whole (store.ts
 *   `dropGrant()`): its refresh tokens are refused from then on. An access
 *   token already issued is a JWT the REST core checks on its own, so the
 *   client's next call is refused once it lapses, within the access-token
 *   lifetime (600 s; the maintainer's choice of 2026-10-26). The grant goes on
 *   the store's list of ended grants in the same transaction, and the server
 *   logs it (SMD-4493). 204, or 404 when no live grant has that id: a lapsed
 *   one is removed all the same, and not listed.
 *
 * The MCP servers' route:
 * - `POST /ended-grants`: which of some grants are on the list of ended
 *   grants now (store.ts `listed()`). The question is a JSON body,
 *   `{"digests": [...]}`: at most MAX_DIGESTS digests, each as a token's
 *   `ob1_grant` claim has it (layout.ts GRANT_DIGEST), in at most
 *   ENDED_BODY_LIMIT bytes. The answer is 200 `{"grants": [{"digest",
 *   "listed"}, ...]}`, one for each digest asked, in the order asked, so a
 *   whole answer is told from a cut one. `listed` is a yes or a no. It says
 *   nothing of how the grant ended, when, or whose it was, and a grant that
 *   was never ended, one signed out of less than 600 s ago and one whose 30
 *   days on the list are over are all `false`. It only reads, and is not of a
 *   tier: every exchange client is answered alike. A body of another shape is
 *   400 and a larger one 413, neither counted as a failure; 503 says the list
 *   could not be read, which is not "not listed".
 *
 * `adminListener` is the handler whole, which server.ts serves; the self-check
 * serves it too, on a port of its own on loopback with a store of its own,
 * and holds the order of its checks there.
 *
 *   bun deploy/auth/admin.ts --self-check   # the routes, the credential rule, the question, and the handler served (CI)
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { GRANT_DIGEST, grantDigest, type ClientPolicy } from "./layout.ts";
import { retryAfter, WindowLimit } from "./limits.ts";
import type { EndedGrant } from "./store.ts";
import { bodyWithin, targetOf, whyOf, type Listener } from "./target.ts";

/** The admin listener's port in the `auth` container: on the mesh, routed by no proxy rule. */
export const ADMIN_PORT = 3001;

/** A grant id as the library makes one (nanoid's alphabet), bounded: anything else in the path is no route. */
const GRANT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The path the MCP servers ask of ended grants. */
export const ENDED_PATH = "/ended-grants";

/** What a request on the admin listener asks: the listing, a revocation, which grants are ended, a route with another method, or nothing. */
export type AdminRoute = { kind: "list" } | { kind: "revoke"; id: string } | { kind: "ended" } | { kind: "method"; allow: string } | { kind: "none" };

/** The route a method and path name (the path as target.ts reads it: never decoded). */
export function adminRoute(method: string, path: string): AdminRoute {
  if (path === "/grants") return method === "GET" ? { kind: "list" } : { kind: "method", allow: "GET" };
  if (path === ENDED_PATH) return method === "POST" ? { kind: "ended" } : { kind: "method", allow: "POST" };
  const revoke = /^\/grants\/([^/]+)\/revoke$/.exec(path);
  if (!revoke || !GRANT_ID.test(revoke[1])) return { kind: "none" };
  return method === "POST" ? { kind: "revoke", id: revoke[1] } : { kind: "method", allow: "POST" };
}

/** The kind of client whose credentials a path takes: an exchange client's for the one path the MCP servers ask, a GUI client's for every other path, a route or not. */
export const admittedAt = (path: string): "exchange" | "gui" => (path === ENDED_PATH ? "exchange" : "gui");

/** Each client of one kind in the layout, with its secret: what `isClient` is handed for the paths that take that kind. */
export function secretsOf(kind: ClientPolicy["kind"], clients: Record<string, ClientPolicy>, secrets: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(clients).flatMap(([id, policy]) => (policy.kind === kind ? [[id, secrets[id]]] : [])));
}

/**
 * The clients each kind of path takes, with their secrets, from the layout:
 * every `gui` client, and every `exchange` client, each tier's among them.
 * `adminListener` checks a request against the one `admittedAt` names for its
 * path.
 */
export const admitted = (clients: Record<string, ClientPolicy>, secrets: Record<string, string | undefined>) => ({ gui: secretsOf("gui", clients, secrets), exchange: secretsOf("exchange", clients, secrets) });

/** HTTP Basic credentials, each half form-urlencoded (RFC 6749 §2.3.1); null for any other header. */
export function basicCredentials(authorization: string | undefined): { id: string; secret: string } | null {
  const m = /^basic +([A-Za-z0-9+/]+={0,2}) *$/i.exec(authorization ?? "");
  if (!m) return null;
  const raw = Buffer.from(m[1], "base64").toString();
  const colon = raw.indexOf(":");
  if (colon < 0) return null;
  const decoded = (v: string) => {
    try {
      return decodeURIComponent(v.replace(/\+/g, " "));
    } catch {
      return null;
    }
  };
  const id = decoded(raw.slice(0, colon));
  const secret = decoded(raw.slice(colon + 1));
  return id === null || secret === null ? null : { id, secret };
}

/**
 * Whether the credentials are one of these clients': the id one of `secrets`'
 * own keys (`adminListener` passes the clients of the kind the path takes, and
 * no other's) and the secret that client's, compared in constant time over their
 * digests, so neither the secret's bytes nor its length show in the time
 * taken. A client with no secret configured matches nothing.
 */
export function isClient(creds: { id: string; secret: string } | null, secrets: Record<string, string | undefined>): boolean {
  if (!creds || !Object.hasOwn(secrets, creds.id)) return false;
  const want = secrets[creds.id];
  if (!want) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(creds.secret), digest(want));
}

/**
 * The most digests one question may carry: an MCP server holds at most 256
 * listen streams (mcp-server/listen-streams.ts LISTEN_STREAMS_MAX), so at
 * most 256 grants. That file is not in this image, so the number is written
 * out.
 */
export const MAX_DIGESTS = 256;
/** The most bytes of a question: MAX_DIGESTS digests, quoted and separated, are under 12 KiB. */
export const ENDED_BODY_LIMIT = 16 * 1024;

/** The answer to a question of ended grants; `cause` is what the list's read threw, for the log alone. */
export type EndedAnswer =
  | { status: 200; body: { grants: { digest: string; listed: boolean }[] } }
  | { status: 400 | 503; body: { error: string; error_description: string }; cause?: unknown };

/**
 * `POST /ended-grants`, from the body to the answer. `listed` is the store's
 * read (store.ts `listed()`), which bounds and checks nothing: this does
 * both, so the read is handed strings of a digest's shape, each once, and no
 * more than MAX_DIGESTS. A member of the body other than `digests` is not
 * read. A refusal says what is wrong with the body and repeats none of it. A
 * read that throws is 503: that the list could not be read must not be taken
 * for "not listed".
 */
export function endedGrants(raw: string, listed: (digests: string[]) => string[]): EndedAnswer {
  const refused = (why: string): EndedAnswer => ({ status: 400, body: { error: "invalid_request", error_description: why } });
  let asked: unknown;
  try {
    asked = JSON.parse(raw);
  } catch {
    return refused("the body is not JSON");
  }
  const digests = asked !== null && typeof asked === "object" && !Array.isArray(asked) ? (asked as { digests?: unknown }).digests : undefined;
  if (!Array.isArray(digests)) return refused('the body is not an object with a list at "digests"');
  if (digests.length > MAX_DIGESTS) return refused(`the body names more than ${MAX_DIGESTS} digests`);
  if (!digests.every((d): d is string => typeof d === "string" && GRANT_DIGEST.test(d))) return refused("the body names something that is not a grant's digest: 43 characters of base64url, as a token's ob1_grant has it");
  let on: Set<string>;
  try {
    on = new Set(listed([...new Set(digests)]));
  } catch (cause) {
    return { status: 503, body: { error: "temporarily_unavailable", error_description: "the list of ended grants could not be read" }, cause };
  }
  return { status: 200, body: { grants: digests.map((digest) => ({ digest, listed: on.has(digest) })) } };
}

/** What the listener is handed (server.ts): everything it reads or writes that is not the request. */
export type AdminDeps = {
  /** Each kind of path's clients, with their secrets (`admitted`). */
  admitted: ReturnType<typeof admitted>;
  /** The failed authentications, by the socket's address: 20 in 15 minutes (limits.ts TOKEN_FAILURES). */
  failures: Pick<WindowLimit, "wait" | "record">;
  /** The store's page of grants, its revocation and the list's read (store.ts). */
  store: { grants(): unknown; dropGrant(id: string): { clientId: string; ended: EndedGrant } | null; listed(digests: string[]): string[] };
  /** Told of a grant the operator revoked, once it is ended and listed: the server's line for it. */
  revoked: (grantId: string, clientId: string, ended: EndedGrant) => void;
  /** A line for the log, which must not throw. */
  log: (line: string) => void;
};

/**
 * The admin listener's handler, whole. In this order, which the rules above
 * rest on:
 * - a target that is not a path is 400 (target.ts);
 * - an address past its failures is 429, on every path, whatever it presents;
 * - the credentials the path takes are checked, and anything else is 401 and
 *   one failure more for the address, in the same words and headers on every
 *   path, a route or not, whatever the method, and before a byte of a body
 *   is read;
 * - only then is the route read: its answer, 405 for a route by another
 *   method, 404 for no route.
 * It returns its promise where it goes async (the question's body), so the
 * guard that serves it sees a failure there.
 */
export function adminListener(deps: AdminDeps): Listener {
  const answer = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };
  /** `POST /ended-grants`: the question read within its bound, and answered from the store's list (endedGrants). */
  const endedAsked = async (req: IncomingMessage, res: ServerResponse) => {
    // A body that does not arrive whole (its client gone part way) has no one to answer, as at the token endpoint.
    const raw = await bodyWithin(req, ENDED_BODY_LIMIT).catch(() => undefined);
    if (raw === undefined) return void res.destroy();
    // The rest of a body past the bound is not read, so the connection is not kept for another request.
    if (raw === null) return answer(res, 413, { error: "invalid_request", error_description: `the body is larger than ${ENDED_BODY_LIMIT} bytes` }, { connection: "close" });
    const asked = endedGrants(raw, (digests) => deps.store.listed(digests));
    if (asked.status === 503) deps.log(`the list of ended grants could not be read for the admin listener: ${whyOf(asked.cause)}`);
    answer(res, asked.status, asked.body);
  };
  return (req, res) => {
    const target = targetOf(req.url);
    if (!target) return answer(res, 400, { error: "invalid_request", error_description: "bad request target: send the path alone" });
    const address = req.socket.remoteAddress ?? "";
    const wait = deps.failures.wait(address);
    if (wait) return answer(res, 429, { error: "temporarily_unavailable", error_description: `too many failed authentications from this address; try again in ${retryAfter(wait)} s` }, { "retry-after": retryAfter(wait) });
    if (!isClient(basicCredentials(req.headers.authorization), deps.admitted[admittedAt(target.path)])) {
      deps.failures.record(address);
      return answer(res, 401, { error: "invalid_client", error_description: "the admin listener takes the credentials of the client a path is for, as HTTP Basic" }, { "www-authenticate": 'Basic realm="ob1-auth-admin"' });
    }
    const route = adminRoute(req.method ?? "", target.path);
    if (route.kind === "list") return answer(res, 200, deps.store.grants());
    if (route.kind === "ended") return endedAsked(req, res);
    if (route.kind === "revoke") {
      const dropped = deps.store.dropGrant(route.id);
      if (dropped === null) return answer(res, 404, { error: "not_found", error_description: "no live grant has that id" });
      deps.revoked(route.id, dropped.clientId, dropped.ended);
      res.writeHead(204, { "cache-control": "no-store" });
      return res.end();
    }
    if (route.kind === "method") return answer(res, 405, { error: "method_not_allowed" }, { allow: route.allow });
    answer(res, 404, { error: "not_found" });
  };
}

/** The rules above, each a named probe. */
async function selfCheck(): Promise<number> {
  const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
  const secrets = { gui: "s3cret:with+symbols and space" };
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  // Digests as the server makes them, and what the list's read was handed for each question.
  const [d1, d2, d3] = ["grant-one", "grant-two", "grant-three"].map(grantDigest);
  const handed: string[][] = [];
  const read = (on: string[]) => (digests: string[]) => {
    handed.push(digests);
    return on.filter((d) => digests.includes(d));
  };
  const ask = (body: unknown, on: string[] = []) => endedGrants(typeof body === "string" ? body : JSON.stringify(body), read(on));
  const refusedUnread = (body: unknown) => {
    const before = handed.length;
    const a = ask(body, [d1]);
    return a.status === 400 && a.body.error === "invalid_request" && handed.length === before;
  };
  const clients: Record<string, ClientPolicy> = {
    gui: { kind: "gui", resources: [], redirect: "" },
    mcp: { kind: "exchange", from: "", to: "" },
    "mcp-canary": { kind: "exchange", from: "", to: "" },
    runner: { kind: "service", resources: [], scope: "" },
  };
  const every = { gui: "g", mcp: "m", "mcp-canary": "c", runner: "r" };
  const unread = endedGrants(JSON.stringify({ digests: [d1] }), () => {
    throw new Error("the store is closed");
  });
  const cases: [string, boolean][] = [
    ["GET /grants lists", adminRoute("GET", "/grants").kind === "list"],
    ["POST /grants/<id>/revoke revokes that id", same(adminRoute("POST", "/grants/AbC_9-x/revoke"), { kind: "revoke", id: "AbC_9-x" })],
    ["POST /ended-grants asks which grants are ended", adminRoute("POST", "/ended-grants").kind === "ended"],
    [
      "another method on a route is 405, naming the one it takes",
      ["DELETE", "HEAD", "POST", "PUT"].every((m) => same(adminRoute(m, "/grants"), { kind: "method", allow: "GET" })) && ["GET", "HEAD", "PUT", "PATCH", "DELETE"].every((m) => same(adminRoute(m, "/grants/g1/revoke"), { kind: "method", allow: "POST" })) && ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "post", ""].every((m) => same(adminRoute(m, "/ended-grants"), { kind: "method", allow: "POST" })),
    ],
    [
      "a path of another shape is no route: a trailing slash on a route, an encoded or empty id, more segments, the bare root, another case",
      ["/grants/", "/grants/g1/revoke/", "/grants/a%2Fb/revoke", "/grants//revoke", "/grants/g1/revoke/x", "/", "/Grants", "/ended-grants/", "/ended-grants/x", "/Ended-Grants", "/ended_grants", "/grants/ended"].every((p) => adminRoute("POST", p).kind === "none" && adminRoute("GET", p).kind === "none"),
    ],
    ["an id past 128 characters is no route", adminRoute("POST", `/grants/${"a".repeat(129)}/revoke`).kind === "none" && adminRoute("POST", `/grants/${"a".repeat(128)}/revoke`).kind === "revoke"],
    [
      "the one path the MCP servers ask takes an exchange client's credentials, and every other path a GUI client's, a route or not",
      admittedAt("/ended-grants") === "exchange" && ["/grants", "/grants/g1/revoke", "/", "/no-such-route", "/ended-grants/", "/ended-grants/x", "/Ended-Grants", "/grants/ended"].every((p) => admittedAt(p) === "gui"),
    ],
    [
      "a kind's clients are the layout's of that kind, each with its own secret, and no other's",
      same(secretsOf("gui", clients, every), { gui: "g" }) && same(secretsOf("exchange", clients, every), { mcp: "m", "mcp-canary": "c" }) && same(secretsOf("service", clients, every), { runner: "r" }),
    ],
    ["a client with no secret is among its kind's with none, and matches nothing", Object.hasOwn(secretsOf("exchange", clients, { gui: "g" }), "mcp") && !isClient({ id: "mcp", secret: "" }, secretsOf("exchange", clients, { gui: "g" }))],
    [
      "each kind's credentials are taken where its kind is admitted and not where the other's is",
      isClient({ id: "mcp", secret: "m" }, admitted(clients, every)[admittedAt("/ended-grants")])
        && !isClient({ id: "gui", secret: "g" }, admitted(clients, every)[admittedAt("/ended-grants")])
        && !isClient({ id: "runner", secret: "r" }, admitted(clients, every)[admittedAt("/ended-grants")])
        && isClient({ id: "gui", secret: "g" }, admitted(clients, every)[admittedAt("/grants")])
        && !isClient({ id: "mcp", secret: "m" }, admitted(clients, every)[admittedAt("/grants")])
        && !isClient({ id: "mcp-canary", secret: "c" }, admitted(clients, every)[admittedAt("/grants")])
        && !isClient({ id: "runner", secret: "r" }, admitted(clients, every)[admittedAt("/grants")]),
    ],
    [
      "every tier's exchange client is admitted at the route, the stable tier's and another's, each by its own secret",
      same(admitted(clients, every), { gui: { gui: "g" }, exchange: { mcp: "m", "mcp-canary": "c" } }) && isClient({ id: "mcp-canary", secret: "c" }, admitted(clients, every)[admittedAt("/ended-grants")]) && !isClient({ id: "mcp-canary", secret: "m" }, admitted(clients, every)[admittedAt("/ended-grants")]),
    ],
    ["one exchange client's secret is not another's", !isClient({ id: "mcp", secret: "c" }, secretsOf("exchange", clients, every)) && !isClient({ id: "mcp-canary", secret: "m" }, secretsOf("exchange", clients, every))],
    ["Basic credentials are read form-urlencoded, a colon and a plus in the secret kept", same(basicCredentials(basic("gui", "s3cret:with+symbols and space")), { id: "gui", secret: "s3cret:with+symbols and space" })],
    ["a space sent as `+`, as the GUI's own Basic sends it (oauth.ts basic), is a space", basicCredentials(`Basic ${Buffer.from("gui:s3cret%3Awith%2Bsymbols+and+space").toString("base64")}`)?.secret === "s3cret:with+symbols and space"],
    ["the scheme in any case, and nothing else read as Basic", basicCredentials(basic("gui", "x")!.replace("Basic", "bAsIc")) !== null && basicCredentials(undefined) === null && basicCredentials("Bearer abc") === null && basicCredentials("Basic") === null && basicCredentials("Basic !!!") === null],
    ["a credential with no colon, or a half that will not decode, is none", basicCredentials(`Basic ${Buffer.from("gui").toString("base64")}`) === null && basicCredentials(`Basic ${Buffer.from("gui:%E0%A4%A").toString("base64")}`) === null],
    ["a client's id and secret are that client's", isClient(basicCredentials(basic("gui", "s3cret:with+symbols and space")), secrets)],
    ["a wrong secret, a prefix of it, or an empty one is not", !isClient({ id: "gui", secret: "s3cret" }, secrets) && !isClient({ id: "gui", secret: "" }, secrets) && !isClient({ id: "gui", secret: "s3cret:with+symbols and spaceX" }, secrets)],
    ["another client with its own secret is not, nor the client by its id in another case: only the ids handed in count", !isClient({ id: "mcp", secret: "m" }, secrets) && !isClient({ id: "GUI", secret: "s3cret:with+symbols and space" }, secrets) && !isClient({ id: "__proto__", secret: "" }, secrets) && !isClient({ id: "constructor", secret: "x" }, secrets)],
    ["a client with no secret configured matches nothing, an empty secret included", !isClient({ id: "gui", secret: "" }, { gui: undefined }) && !isClient({ id: "gui", secret: "" }, { gui: "" })],
    ["no credential is not", !isClient(null, secrets)],
    [
      "a question is answered for each digest asked, in the order asked: listed or not",
      same(ask({ digests: [d1, d2, d3] }, [d3, d1]), { status: 200, body: { grants: [{ digest: d1, listed: true }, { digest: d2, listed: false }, { digest: d3, listed: true }] } }),
    ],
    [
      "a digest asked twice is answered twice, and read once",
      same(ask({ digests: [d2, d1, d2] }, [d2]), { status: 200, body: { grants: [{ digest: d2, listed: true }, { digest: d1, listed: false }, { digest: d2, listed: true }] } }) && same(handed.at(-1), [d2, d1]),
    ],
    ["a question of no digest is answered with none, the list read all the same", same(ask({ digests: [] }, [d1]), { status: 200, body: { grants: [] } }) && same(handed.at(-1), [])],
    ["another member of the body is not read", same(ask({ digests: [d1], listed: [d1], way: "sign-out" }), { status: 200, body: { grants: [{ digest: d1, listed: false }] } })],
    ["the answer says nothing but each digest and a yes or no", Object.keys((ask({ digests: [d1] }, [d1]).body as { grants: object[] }).grants[0]).join() === "digest,listed" && Object.keys(ask({ digests: [d1] }, [d1]).body).join() === "grants"],
    [
      "256 digests, an MCP server's bound of streams, are a question, and fit in the body's bound with room; one more is refused, the list unread",
      ((many) => ask({ digests: many }).status === 200 && Buffer.byteLength(JSON.stringify({ digests: many }, null, 1)) < ENDED_BODY_LIMIT && refusedUnread({ digests: [...many, d1] }))(Array.from({ length: 256 }, (_, i) => grantDigest(`grant-${i}`))),
    ],
    ["a body that is not JSON is refused, the list unread: empty, cut short, two values", ["", "{", '{"digests":[', `{"digests":[]}{"digests":[]}`, "digests"].every(refusedUnread)],
    ["a body that is not an object with a list at `digests` is refused, the list unread", [null, 7, '"text"', [d1], {}, { digest: [d1] }, { digests: d1 }, { digests: { 0: d1, length: 1 } }, { digests: null }].every(refusedUnread)],
    [
      "a digest of another shape is refused, the list unread: a number, a list, null, 42 or 44 characters, padded, hex, a character outside the alphabet, one whose last character carries more than four bits, a space or a newline around it",
      [7, [d1], null, d1.slice(1), `${d1}A`, `${d1}=`, createHash("sha256").update("grant-one").digest("hex"), `+${d1.slice(1)}`, `/${d1.slice(1)}`, `${d1.slice(0, 42)}B`, ` ${d1}`, `${d1}\n`].every((d) => refusedUnread({ digests: [d2, d] })),
    ],
    [
      "each of the 48 characters a digest cannot end in is refused in the last place, and each of the 16 it can is taken; a character outside the alphabet is refused in every place",
      [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"].every((c) => ("AEIMQUYcgkosw048".includes(c) ? ask({ digests: [d1.slice(0, 42) + c] }).status === 200 : refusedUnread({ digests: [d1.slice(0, 42) + c] })))
        && Array.from({ length: 43 }, (_, at) => at).every((at) => [".", "+", "/", "=", " ", "~", String.fromCharCode(233)].every((c) => refusedUnread({ digests: [d1.slice(0, at) + c + d1.slice(at + 1)] }))),
    ],
    ["257 digests are refused though they are one digest 257 times: the bound is of the digests asked", refusedUnread({ digests: Array.from({ length: 257 }, () => d1) }) && ask({ digests: Array.from({ length: 256 }, () => d1) }).status === 200],
    ["a digest as the server makes one has the shape, whatever its grant's id", ["", "a", "Ab-_0123456789abcdefghijklmnopqrstuvwxyzABC", "grant-one", String.fromCharCode(233)].every((id) => GRANT_DIGEST.test(grantDigest(id))) && d1.length === 43],
    ["a refusal repeats nothing of the body", ((a) => a.status === 400 && !JSON.stringify(a.body).includes("s3cret"))(ask({ digests: ["s3cret"] })) && ((a) => a.status === 400 && !JSON.stringify(a.body).includes("s3cret"))(ask('{"s3cret'))],
    [
      "a list that cannot be read is 503, not an answer of none listed, and carries what was thrown for the log",
      unread.status === 503 && unread.body.error === "temporarily_unavailable" && !("grants" in unread.body) && !JSON.stringify(unread.body).includes("closed") && unread.cause instanceof Error && unread.cause.message === "the store is closed",
    ],
    ["a body nested past what the parser takes is refused, not thrown", refusedUnread("[".repeat(ENDED_BODY_LIMIT))],
  ];

  // The handler itself (adminListener), served on a port of its own on loopback, a new one for each row so that each
  // starts with no failure counted: over the layout above, a store that records what it was asked, and a real window.
  const http = await import("node:http");
  const net = await import("node:net");
  const entry: EndedGrant = { digest: d1, way: "operator", endedAt: 1, listedFrom: 1, listedUntil: 2 };
  type Answered = { status: number; text: string; allow: string | null; retry: string | null; connection: string | null; challenge: string | null; cache: string | null; type: string | null };
  type Served = {
    asked: string[];
    lines: string[];
    revoked: string[];
    threw: unknown[];
    port: number;
    call: (method: string, path: string, opts?: { auth?: string; body?: BodyInit }) => Promise<Answered>;
    raw: (text: string, ms: number, then?: (s: import("node:net").Socket) => void) => Promise<string>;
  };
  const served = async (run: (s: Served) => Promise<boolean>, listed: (digests: string[]) => string[] = () => [], clock?: () => number): Promise<boolean> => {
    const state = { asked: [] as string[], lines: [] as string[], revoked: [] as string[], threw: [] as unknown[] };
    const listener = adminListener({
      admitted: admitted(clients, every),
      failures: new WindowLimit(20, 900_000, clock),
      store: {
        grants: () => (state.asked.push("grants"), { grants: [{ id: "known" }], more: false }),
        dropGrant: (id) => (state.asked.push(`dropGrant ${id}`), id === "known" ? { clientId: "a-client", ended: entry } : null),
        listed: (digests) => (state.asked.push(`listed ${digests.join()}`), listed(digests)),
      },
      revoked: (grantId, clientId, ended) => void state.revoked.push(`${grantId} ${clientId} ${ended.digest}`),
      log: (line) => void state.lines.push(line),
    });
    // As target.ts's guard serves it (a failure is a 500, or the connection closed), but the failure is kept for the row to see, not logged.
    const failed = (res: ServerResponse) => (e: unknown) => {
      state.threw.push(e);
      if (res.headersSent) return void res.destroy();
      res.writeHead(500);
      res.end();
    };
    const server = http.createServer((req, res) => {
      try {
        Promise.resolve(listener(req, res)).catch(failed(res));
      } catch (e) {
        failed(res)(e);
      }
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as import("node:net").AddressInfo).port;
    try {
      return await run({
        ...state,
        port,
        call: async (method, path, opts = {}) => {
          const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: opts.auth ? { authorization: opts.auth } : {}, body: opts.body, signal: AbortSignal.timeout(10_000), ...(opts.body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit);
          return { status: r.status, text: await r.text(), allow: r.headers.get("allow"), retry: r.headers.get("retry-after"), connection: r.headers.get("connection"), challenge: r.headers.get("www-authenticate"), cache: r.headers.get("cache-control"), type: r.headers.get("content-type") };
        },
        // What the listener writes back to bytes sent as they are, until it closes or `ms` pass; `then` acts on the socket once they are sent.
        raw: (text, ms, then) =>
          new Promise<string>((done) => {
            const s = net.connect(port, "127.0.0.1");
            let got = "";
            const end = () => {
              s.destroy();
              done(got);
            };
            s.on("connect", () => {
              s.write(text);
              then?.(s);
            });
            s.on("data", (d) => {
              got += d.toString();
              if (!then) end();
            });
            s.on("close", () => done(got));
            s.on("error", () => {});
            setTimeout(end, ms);
          }),
      });
    } catch (e) {
      // A request of the row's that failed outright (a reset, no answer in its ten seconds): the row fails, said with why, and the rows after it run.
      console.log(`     a served row's request failed: ${whyOf(e).split("\n")[0]}`);
      return false;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  };
  const gui = basic("gui", "g");
  const mcp = basic("mcp", "m");
  const question = (digests: unknown) => JSON.stringify({ digests });
  const refusedAs = async (s: Served, requests: [string, string, string?][]) => {
    const answers = await Promise.all(requests.map(([method, path, auth]) => s.call(method, path, { auth, body: method === "POST" ? question([d1]) : undefined })));
    // HEAD has no body to compare: its status and its headers are held.
    return answers.every((a, i) => a.status === 401 && a.challenge === 'Basic realm="ob1-auth-admin"' && a.allow === null && a.cache === "no-store" && a.type === "application/json" && (requests[i][0] === "HEAD" || a.text === answers[0].text)) && JSON.parse(answers[0].text).error === "invalid_client" && s.asked.length === 0;
  };
  const padded = (bytes: number) => JSON.stringify({ digests: [d1], pad: "x".repeat(bytes - JSON.stringify({ digests: [d1], pad: "" }).length) });
  const chunked = (bytes: number) => {
    let left = bytes;
    return new ReadableStream<Uint8Array>({
      pull(c) {
        if (left <= 0) return c.close();
        c.enqueue(new TextEncoder().encode("x".repeat(Math.min(4096, left))));
        left -= 4096;
      },
    });
  };
  /** A body that never ends, and how many of its bytes were asked for. */
  const endless = () => {
    const pulled = { bytes: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled.bytes += 4096;
        c.enqueue(new TextEncoder().encode("x".repeat(4096)));
      },
    });
    return { pulled, body };
  };
  cases.push(
    [
      "served: with no credential every path is 401 in the same words and with the same challenge, whatever the method, a route by another method among them, and nothing of the store is asked",
      await served((s) => refusedAs(s, [["GET", "/grants"], ["POST", "/grants"], ["POST", "/ended-grants"], ["GET", "/ended-grants"], ["DELETE", "/ended-grants"], ["HEAD", "/ended-grants"], ["POST", "/grants/known/revoke"], ["GET", "/grants/known/revoke"], ["GET", "/no-such-route"], ["POST", "/"]])),
    ],
    [
      "served: each kind's credentials on the other's paths, a service client's on both, another tier's on the page of grants, and a wrong secret, are the 401 a caller with none is given, in its words, and nothing of the store is asked",
      await served((s) => refusedAs(s, [["GET", "/no-such-route"], ["POST", "/ended-grants", gui], ["GET", "/grants", mcp], ["POST", "/grants/known/revoke", mcp], ["GET", "/grants", basic("mcp-canary", "c")], ["GET", "/grants", basic("runner", "r")], ["POST", "/ended-grants", basic("runner", "r")], ["POST", "/ended-grants", basic("mcp", "c")], ["GET", "/grants", basic("gui", "m")], ["POST", "/ended-grants", basic("mcp-working", "m")]])),
    ],
    [
      "served: the GUI's credentials list and revoke, the server told of the grant revoked; a route by another method is 405 once its path's credentials are given, and no route 404; none of those refusals, 21 times over, is a failed authentication",
      await served(async (s) => {
        const list = await s.call("GET", "/grants", { auth: gui });
        const revoke = await s.call("POST", "/grants/known/revoke", { auth: gui });
        const none = await s.call("POST", "/grants/unknown/revoke", { auth: gui });
        const byPost = await s.call("POST", "/grants", { auth: gui, body: "" });
        const byGet = await s.call("GET", "/ended-grants", { auth: mcp });
        const nowhere = await s.call("GET", "/no-such-route", { auth: gui });
        const refusedRight: number[] = [];
        for (let i = 0; i < 21; i++) refusedRight.push((await s.call("POST", "/grants", { auth: gui, body: "" })).status, (await s.call("POST", "/grants/unknown/revoke", { auth: gui })).status, (await s.call("GET", "/no-such-route", { auth: gui })).status);
        const still = await s.call("GET", "/grants", { auth: gui });
        return list.status === 200 && list.cache === "no-store" && list.type === "application/json" && same(JSON.parse(list.text), { grants: [{ id: "known" }], more: false }) && revoke.status === 204 && same(s.revoked, [`known a-client ${d1}`]) && none.status === 404 && byPost.status === 405 && byPost.allow === "GET" && byGet.status === 405 && byGet.allow === "POST" && nowhere.status === 404
          && refusedRight.join() === Array.from({ length: 21 }, () => "405,404,404").join() && still.status === 200 && same(s.asked, ["grants", "dropGrant known", "dropGrant unknown", ...Array.from({ length: 21 }, () => "dropGrant unknown"), "grants"]);
      }),
    ],
    [
      "served: each tier's MCP server's credentials are answered at the route, from the list's read and nothing else of the store",
      await served(
        async (s) => {
          const stable = await s.call("POST", "/ended-grants", { auth: mcp, body: question([d1, d2]) });
          const canary = await s.call("POST", "/ended-grants", { auth: basic("mcp-canary", "c"), body: question([d2]) });
          // The path is the target up to its query: the route with a query is the route still, and takes the same credentials.
          const queried = await s.call("POST", "/ended-grants?of=these", { auth: mcp, body: question([d2]) });
          const queriedAsGui = await s.call("POST", "/ended-grants?of=these", { auth: gui, body: question([d2]) });
          return stable.status === 200 && stable.cache === "no-store" && stable.type === "application/json" && same(JSON.parse(stable.text), { grants: [{ digest: d1, listed: false }, { digest: d2, listed: true }] }) && canary.status === 200 && same(JSON.parse(canary.text), { grants: [{ digest: d2, listed: true }] }) && queried.status === 200 && queriedAsGui.status === 401 && same(s.asked, [`listed ${d1},${d2}`, `listed ${d2}`, `listed ${d2}`]);
        },
        (digests) => digests.filter((d) => d === d2),
      ),
    ],
    [
      "served: a list that cannot be read is 503 and one line in the log, which says what was thrown and names no digest; the answer says neither, and the next question is answered",
      await ((reads) =>
        served(
          async (s) => {
            const unreadable = await s.call("POST", "/ended-grants", { auth: mcp, body: question([d1]) });
            const next = await s.call("POST", "/ended-grants", { auth: mcp, body: question([d1]) });
            return unreadable.status === 503 && same(JSON.parse(unreadable.text), { error: "temporarily_unavailable", error_description: "the list of ended grants could not be read" }) && s.lines.length === 1 && s.lines[0].includes("could not be read") && s.lines[0].includes("the store is closed") && !s.lines[0].includes(d1) && next.status === 200 && s.threw.length === 0;
          },
          () => {
            if (reads++ === 0) throw new Error("the store is closed");
            return [];
          },
        ))(0),
    ],
    [
      "served: a body of 16 KiB is read; one a byte larger is 413 with the connection closed, and so is one that arrives with no length declared, and one that never ends, of which little is read; 21 of them and 21 questions of another shape, each more than the failure limit, leave the address answered",
      await served(async (s) => {
        const at = await s.call("POST", "/ended-grants", { auth: mcp, body: padded(ENDED_BODY_LIMIT) });
        const past = await s.call("POST", "/ended-grants", { auth: mcp, body: padded(ENDED_BODY_LIMIT + 1) });
        const stream = await s.call("POST", "/ended-grants", { auth: mcp, body: chunked(4 * ENDED_BODY_LIMIT) });
        // The read stops at the bound: of a body with no end, the listener takes a few chunks past it and no more.
        const never = endless();
        const unending = await s.call("POST", "/ended-grants", { auth: mcp, body: never.body });
        const large = await Promise.all(Array.from({ length: 21 }, () => s.call("POST", "/ended-grants", { auth: mcp, body: padded(ENDED_BODY_LIMIT + 1) })));
        const shapeless = await Promise.all(Array.from({ length: 21 }, () => s.call("POST", "/ended-grants", { auth: mcp, body: "{" })));
        const after = await s.call("POST", "/ended-grants", { auth: mcp, body: question([d1]) });
        return at.status === 200 && past.status === 413 && past.connection === "close" && stream.status === 413 && stream.connection === "close" && unending.status === 413 && unending.connection === "close" && never.pulled.bytes < 64 * ENDED_BODY_LIMIT && large.every((r) => r.status === 413) && shapeless.every((r) => r.status === 400) && after.status === 200 && same(s.asked, [`listed ${d1}`, `listed ${d1}`]);
      }),
    ],
    [
      "served: the credential is checked before a byte of a body is read: a caller with none, whose body never comes, is answered 401 at once",
      await served(async (s) => (await s.raw("POST /ended-grants HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n", 3000)).startsWith("HTTP/1.1 401 ")),
    ],
    [
      "served: a client that goes away part way through its body leaves no line in the log and throws nothing to the guard that serves the handler, and what had come of its body, a question whole but short of the length it declared, is not asked of the list; the next question is answered",
      await served(async (s) => {
        const came = question([d1]);
        await s.raw(`POST /ended-grants HTTP/1.1\r\nhost: x\r\nauthorization: ${mcp}\r\ncontent-length: ${came.length + 50}\r\n\r\n${came}`, 300, (socket) => setTimeout(() => socket.destroy(), 100));
        await new Promise((done) => setTimeout(done, 300));
        return s.lines.length === 0 && s.threw.length === 0 && s.asked.length === 0 && (await s.call("POST", "/ended-grants", { auth: mcp, body: question([d1]) })).status === 200;
      }),
    ],
    [
      "served: a target that is not a path is 400, whatever it presents, and is no failed authentication: 21 of them leave the address answered",
      await served(async (s) => {
        const absolute = [];
        for (let i = 0; i < 21; i++) absolute.push(await s.raw(`GET http://127.0.0.1:${s.port}/grants HTTP/1.1\r\nhost: x\r\n${i % 2 ? `authorization: ${gui}\r\n` : ""}\r\n`, 3000));
        return absolute.every((a) => a.startsWith("HTTP/1.1 400 ")) && (await s.call("GET", "/grants", { auth: gui })).status === 200 && same(s.asked, ["grants"]);
      }),
    ],
    [
      "served: the 20th refused credential from an address, with none or a wrong one, at the route or not, turns it away from every path with a Retry-After, its right credentials too; a right one before the 20th forgives none",
      await served(async (s) => {
        const refused: number[] = [];
        for (let i = 0; i < 19; i++) refused.push((await (i % 4 === 0 ? s.call("GET", "/grants") : i % 4 === 1 ? s.call("POST", "/ended-grants", { body: question([d1]) }) : i % 4 === 2 ? s.call("POST", "/ended-grants", { auth: basic("mcp", "wrong"), body: question([d1]) }) : s.call("GET", "/grants", { auth: basic("gui", "wrong") }))).status);
        const right = await s.call("POST", "/ended-grants", { auth: mcp, body: question([d1]) });
        const twentieth = await s.call("POST", "/ended-grants", { auth: gui, body: question([d1]) });
        const away = [await s.call("POST", "/ended-grants", { auth: mcp, body: question([d1]) }), await s.call("GET", "/grants", { auth: gui }), await s.call("GET", "/no-such-route"), await s.call("GET", "/ended-grants")];
        return refused.every((c) => c === 401) && right.status === 200 && twentieth.status === 401 && away.every((r) => r.status === 429 && Number(r.retry) > 0 && JSON.parse(r.text).error === "temporarily_unavailable") && same(s.asked, [`listed ${d1}`]);
      }),
    ],
    [
      "served: the 429 says the seconds left of the address's window; asking while turned away adds nothing to it, and the address is answered again 15 minutes after its first failure, not a millisecond before",
      await ((clock) =>
        served(
          async (s) => {
            const ask = () => s.call("POST", "/ended-grants", { auth: mcp, body: question([d1]) });
            for (let i = 0; i < 20; i++) await s.call("GET", "/grants");
            const first = await ask();
            clock.now += 60_000;
            const meanwhile = [];
            for (let i = 0; i < 30; i++) meanwhile.push(await ask());
            clock.now += 839_999;
            const last = await ask();
            clock.now += 1;
            const after = await ask();
            return first.status === 429 && first.retry === "900" && meanwhile.every((r) => r.status === 429 && r.retry === "840") && last.status === 429 && last.retry === "1" && after.status === 200 && same(s.asked, [`listed ${d1}`]);
          },
          undefined,
          () => clock.now,
        ))({ now: 1_800_000_000_000 }),
    ],
  );
  for (const [name, ok] of cases) console.log((ok ? "ok   " : "FAIL ") + name);
  const failed = cases.filter(([, ok]) => !ok).length;
  console.log(failed ? `\n${failed} probe(s) failed` : "\nall probes hold");
  return failed ? 1 : 0;
}

if (import.meta.main && process.argv.includes("--self-check")) process.exit(await selfCheck());
