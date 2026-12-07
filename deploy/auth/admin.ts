/**
 * admin.ts — the authorization server's admin listener, which the operator
 * GUI's page of grants reads and revokes through (SMD-3307 PR 3; ADR decision
 * 15's revocation page), and which each tier's MCP server is to ask of the
 * grants its listen streams are held under (SMD-4493; decision 5 of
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
 * read, so a caller without one learns nothing of the routes. server.ts
 * counts every failure against the socket's address, 20 in 15 minutes (the
 * token endpoint's numbers), and answers that address 429 for the rest of the
 * window.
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
 *   bun deploy/auth/admin.ts --self-check   # the routes, the credential rule and the question (CI)
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { GRANT_DIGEST, grantDigest, type ClientPolicy } from "./layout.ts";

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

/** The kind of client whose credentials a path takes: an exchange client's for the one route the MCP servers ask, a GUI client's for every other path, a route or not. */
export const admittedAt = (path: string): "exchange" | "gui" => (path === ENDED_PATH ? "exchange" : "gui");

/** Each client of one kind in the layout, with its secret: what `isClient` is handed for the paths that take that kind. */
export function secretsOf(kind: ClientPolicy["kind"], clients: Record<string, ClientPolicy>, secrets: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(clients).flatMap(([id, policy]) => (policy.kind === kind ? [[id, secrets[id]]] : [])));
}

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
 * own keys (server.ts passes the clients of the kind the path takes, and no
 * other's) and the secret that client's, compared in constant time over their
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

/** The rules above, each a named probe. */
function selfCheck(): number {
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
      same(adminRoute("DELETE", "/grants"), { kind: "method", allow: "GET" }) && same(adminRoute("GET", "/grants/g1/revoke"), { kind: "method", allow: "POST" }) && ["GET", "PUT", "DELETE", "HEAD", ""].every((m) => same(adminRoute(m, "/ended-grants"), { kind: "method", allow: "POST" })),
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
      isClient({ id: "mcp", secret: "m" }, secretsOf(admittedAt("/ended-grants"), clients, every))
        && isClient({ id: "mcp-canary", secret: "c" }, secretsOf(admittedAt("/ended-grants"), clients, every))
        && !isClient({ id: "gui", secret: "g" }, secretsOf(admittedAt("/ended-grants"), clients, every))
        && !isClient({ id: "runner", secret: "r" }, secretsOf(admittedAt("/ended-grants"), clients, every))
        && isClient({ id: "gui", secret: "g" }, secretsOf(admittedAt("/grants"), clients, every))
        && !isClient({ id: "mcp", secret: "m" }, secretsOf(admittedAt("/grants"), clients, every))
        && !isClient({ id: "runner", secret: "r" }, secretsOf(admittedAt("/grants"), clients, every)),
    ],
    ["one exchange client's secret is not another's", !isClient({ id: "mcp", secret: "c" }, secretsOf("exchange", clients, every)) && !isClient({ id: "mcp-canary", secret: "m" }, secretsOf("exchange", clients, every))],
    ["Basic credentials are read form-urlencoded, a colon and a plus in the secret kept", same(basicCredentials(basic("gui", "s3cret:with+symbols and space")), { id: "gui", secret: "s3cret:with+symbols and space" })],
    ["a space sent as `+`, as the GUI's own Basic sends it (oauth.ts basic), is a space", basicCredentials(`Basic ${Buffer.from("gui:s3cret%3Awith%2Bsymbols+and+space").toString("base64")}`)?.secret === "s3cret:with+symbols and space"],
    ["the scheme in any case, and nothing else read as Basic", basicCredentials(basic("gui", "x")!.replace("Basic", "bAsIc")) !== null && basicCredentials(undefined) === null && basicCredentials("Bearer abc") === null && basicCredentials("Basic") === null && basicCredentials("Basic !!!") === null],
    ["a credential with no colon, or a half that will not decode, is none", basicCredentials(`Basic ${Buffer.from("gui").toString("base64")}`) === null && basicCredentials(`Basic ${Buffer.from("gui:%E0%A4%A").toString("base64")}`) === null],
    ["a client's id and secret are that client's", isClient(basicCredentials(basic("gui", "s3cret:with+symbols and space")), secrets)],
    ["a wrong secret, a prefix of it, or an empty one is not", !isClient({ id: "gui", secret: "s3cret" }, secrets) && !isClient({ id: "gui", secret: "" }, secrets) && !isClient({ id: "gui", secret: "s3cret:with+symbols and spaceX" }, secrets)],
    ["another client with its own secret is not: only the ids handed in count", !isClient({ id: "mcp", secret: "m" }, secrets) && !isClient({ id: "__proto__", secret: "" }, secrets) && !isClient({ id: "constructor", secret: "x" }, secrets)],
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
    ["a body that is not an object with a list at `digests` is refused, the list unread", [null, 7, '"text"', [d1], {},{ digest: [d1] }, { digests: d1 }, { digests: { 0: d1, length: 1 } }, { digests: null }].every(refusedUnread)],
    [
      "a digest of another shape is refused, the list unread: a number, a list, null, 42 or 44 characters, padded, hex, a character outside the alphabet, one whose last character carries more than four bits, a space or a newline around it",
      [7, [d1], null, d1.slice(1), `${d1}A`, `${d1}=`, createHash("sha256").update("grant-one").digest("hex"), `+${d1.slice(1)}`, `/${d1.slice(1)}`, `${d1.slice(0, 42)}B`, ` ${d1}`, `${d1}\n`].every((d) => refusedUnread({ digests: [d2, d] })),
    ],
    ["a digest as the server makes one has the shape, whatever its grant's id", ["", "a", "Ab-_0123456789abcdefghijklmnopqrstuvwxyzABC", "grant-one", String.fromCharCode(233)].every((id) => GRANT_DIGEST.test(grantDigest(id))) && d1.length === 43],
    ["a refusal repeats nothing of the body", ((a) => a.status === 400 && !JSON.stringify(a.body).includes("s3cret"))(ask({ digests: ["s3cret"] })) && ((a) => a.status === 400 && !JSON.stringify(a.body).includes("s3cret"))(ask('{"s3cret'))],
    [
      "a list that cannot be read is 503, not an answer of none listed, and carries what was thrown for the log",
      unread.status === 503 && unread.body.error === "temporarily_unavailable" && !("grants" in unread.body) && !JSON.stringify(unread.body).includes("closed") && unread.cause instanceof Error && unread.cause.message === "the store is closed",
    ],
    ["a body nested past what the parser takes is refused, not thrown", refusedUnread("[".repeat(ENDED_BODY_LIMIT))],
  ];
  for (const [name, ok] of cases) console.log((ok ? "ok   " : "FAIL ") + name);
  const failed = cases.filter(([, ok]) => !ok).length;
  console.log(failed ? `\n${failed} probe(s) failed` : "\nall probes hold");
  return failed ? 1 : 0;
}

if (import.meta.main && process.argv.includes("--self-check")) process.exit(selfCheck());
