/**
 * auth.ts — named, scoped, hashed access keys.
 *
 * What this replaces: a single shared secret compared with `!==`, accepted from
 * either a header or a `?key=` query parameter, granting full read and write. One
 * key for every client, no way to revoke one without re-keying all of them, and
 * the key itself sitting in plaintext in the environment.
 *
 * What changes, and why each matters here:
 *
 *   Scopes. The tools that write — `capture_thought`, and since changes 22 and 60
 *   `update_thought` and `delete_thought`, and twenty-four of the extensions'
 *   forty-five until they became plugins (SMD-2311) — are registered only for a
 *   write-scoped key. A read-only key means a leaked ChatGPT connector URL cannot
 *   add or alter anything: read-only keys do not merely fail to write, the write
 *   tools are never registered for them, so they do not appear in tools/list at
 *   all. The vendored recipe and integration servers (change 67), HTTP routes
 *   and workers alone since SMD-3747, refuse a read key's write with a 403.
 *
 *   A third scope, `capture` (SMD-1298), is the mirror image: `capture_thought`,
 *   `set_priority` and `clear_priority` on a thought the key captured (SMD-3664,
 *   migration 116's rule), and the open-item writers on an item it opened
 *   (SMD-3665, migration 117's) — no read tool, no update of a thought, no
 *   delete. It is the key a
 *   session-end hook holds: a credential that sits in a config file on every
 *   machine that runs the hook, and whose leak must be worth as little as
 *   possible. A leaked capture key can add a thought, state how much its own
 *   thoughts matter at its own tier, and keep its own to-dos; it cannot read one,
 *   alter one, remove one, state a priority on another key's, or confirm or close
 *   another key's item. The core servers ask tools.ts's mayCall, which reads a
 *   tool's group from the manifest (SMD-1931); canRead, canCapture and
 *   canWrite below state the same three groups for a caller without a tool
 *   name — whether a capture's writer may read (core/writes.ts, and the REST
 *   core's capture reply, which tells a key that cannot read less) — and for
 *   the copies of this file, which have no manifest; test-auth.ts holds the
 *   three to UNLOCKS. The vendored servers (the copies
 *   of this file) ask only canWrite and register their read tools for every
 *   authenticated key — so authenticate() ADMITS only the scopes its caller
 *   names, and a caller that names none admits read and write: to a vendored
 *   server a capture key is no principal at all (unauthorized inside the
 *   envelope), whatever MCP_ACCESS_KEYS it was pasted into. The core server
 *   passes `{ admit: CLIENT_SCOPES }` (first review pass: a docblock sentence asking
 *   operators to keep the key out of the extensions' env was the only guard).
 *   Migration 049 lets the agent registry record the scope.
 *
 *   A fourth, `forward` (SMD-2284), is no caller's scope. It is the MCP
 *   server's own key when it forwards a client's key to the REST core: the
 *   client's key decides what the request may do, and the forwarder's names
 *   who carried it. No server admits it as a caller — the core servers admit
 *   CLIENT_SCOPES, and the vendored copies DEFAULT_ADMIT — so as a caller's
 *   key it is refused like an unknown one everywhere. It is read in one
 *   place: the REST core's forwarder slot (`x-brain-forwarder`, rest/app.ts),
 *   which records it as the request's `act`, and where, alone, it may ask
 *   whether callers still stand (SMD-4493). The registry records it with no scope
 *   (agents.ts, recordedScope): 049's CHECK does not hold `forward`, and no
 *   migration widens it.
 *
 *   Two more are no caller's either, for the run path the coordinator's record
 *   draws (docs/brain-coordinator.md, "Credentials"; SMD-3477, SMD-5499): `run`,
 *   the key n8n will hold, one per plugin (SMD-5535), which alone will grant
 *   nothing and with an open run's id will be that run's bounded caller; and
 *   `coordinate`, the coordinator's, which will open runs of declared tasks and
 *   report a run's end. Neither is a caller's key anywhere. The REST core reads
 *   a `run` key in two places alone (SMD-5501, rest/app.ts): beside an open
 *   run's id in `x-brain-run`, where the pair is that run's bounded caller, and
 *   at the fetch of a run's input. The plugin a `run` key serves is its agent's
 *   in the registry (`ob1_agents.metadata.plugin`). It reads a `coordinate`
 *   key at one route, the coordinator's report of a run's end (SMD-5501,
 *   rest/app.ts RUN_END_PATH); opening a task's run and asking for a retry's
 *   handle with it are SMD-5504's. The registry records each with no scope
 *   (recordedScope), as a forwarder's. SERVICE_SCOPES names the three.
 *
 *   Named keys, revocable independently. One per client, so retiring the key you
 *   pasted into a laptop does not break the rest.
 *
 *   Hashed at rest. The server stores SHA-256 digests, so a leaked environment or
 *   config file does not hand over a usable credential.
 *
 *   Timing-safe comparison. `!==` on a secret leaks its prefix through response
 *   timing. Realistically hard to exploit across the internet against a 256-bit
 *   key, and upstream issue #216 says as much — but the fix is four lines.
 *
 * What deliberately does NOT change: `?key=` is still accepted. Claude Desktop's
 * custom connectors are URL-only, so removing it would break the primary client.
 * It remains the weakest part of this design — query strings reach access logs,
 * browser history and shell history — which is why scopes matter: give the
 * URL-embedded key read-only access wherever the client only needs to read.
 *
 * Consumers: the REST core (rest/app.ts) and mcp-server/; and the vendored
 * recipes and integrations that compared with `key !== expected` — nine MCP and
 * HTTP servers, four workers and one webhook receiver when they became
 * consumers (SMD-1455, change 67), an HTTP API and four workers now (the
 * webhook receiver is the readwise plugin's hook since SMD-2690). The six
 * vendored extensions under extensions/ (seven servers), which authenticated
 * with `key !== expected` on a URL query key and ran as the
 * service role until they were made consumers of this module (SMD-1252, FORK.md
 * change 64), are plugins since SMD-2311. Each vendored server imports
 * `../_shared/auth.ts` — a Supabase Edge Function is bundled from
 * supabase/functions/, one level under which every function sits, and
 * `_shared/` beside it is the one place a shared module can live — so a
 * byte-for-byte copy of this file sits in every directory that holds a
 * function directory: recipes/editorial-policy/_shared/ and integrations/_shared/
 * (extensions/_shared/ went with the extension servers — SMD-2311, SMD-3747 —
 * integrations/consolidation-workers/_shared/ with the consolidation workers —
 * SMD-3319 — recipes/_shared/ with
 * ob-graph and work-operating-model-activation — SMD-2920 — and the cost
 * recipe's examples/_shared/ with that recipe — SMD-1800).
 * `bun run sync-auth` in integrations/ rewrites them all from this file;
 * integrations/test-auth.ts fails if any copy differs or is missing from either list.
 * Everything here is runtime-neutral — node:crypto and node:buffer resolve on
 * Bun, Node, Workers (nodejs_compat) and Deno — so the copies run as they are.
 */

import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";

/** A scope a caller may hold: what the core servers admit, and what an operation or a tool group needs. */
export type ClientScope = "read" | "write" | "capture";
/** A scope no caller holds: a key one of the stack's own services holds, refused as a caller's everywhere. */
export type ServiceScope = "forward" | "run" | "coordinate";
export type Scope = ClientScope | ServiceScope;
/** Every scope keygen.ts mints and parseKeyRecords accepts, in the order the docs list them. */
export const SCOPES: readonly Scope[] = Object.freeze(["read", "write", "capture", "forward", "run", "coordinate"]);
/**
 * The scopes a caller may hold: every one but the services' (SERVICE_SCOPES).
 * What the core servers admit.
 */
export const CLIENT_SCOPES: readonly ClientScope[] = Object.freeze(["read", "write", "capture"]);
/**
 * The scopes no caller holds (SMD-5499), each read by the REST core alone:
 * `forward` in its forwarder slot (SMD-2284), `run` beside a run's id and at
 * the fetch of a run's input, and `coordinate` at the report of a run's end
 * (SMD-5501). The registry records each it is asked of with no scope (agents.ts, recordedScope).
 */
export const SERVICE_SCOPES: readonly ServiceScope[] = Object.freeze(["forward", "run", "coordinate"]);
/** True for a scope a caller may hold, false for a service's. */
export const isClientScope = (s: Scope): s is ClientScope => (CLIENT_SCOPES as readonly Scope[]).includes(s);
/**
 * The scopes a consumer admits when it does not say: the two every consumer
 * knew before SMD-1298. A server that registers a tool group for a capture key
 * — the core servers — names CLIENT_SCOPES; one that never asked (the vendored copies
 * of this file) refuses such a key as it refuses an unknown one.
 */
export const DEFAULT_ADMIT: readonly Scope[] = Object.freeze(["read", "write"]);
export type AuthOptions = { admit?: readonly Scope[] };
const isScope = (s: string): s is Scope => (SCOPES as readonly string[]).includes(s);

export type Principal = {
  /** Which configured key authenticated, for logging. Never the key itself. */
  name: string;
  scope: Scope;
  /**
   * The SHA-256 digest of the presented key. A digest, never the key — the same
   * thing already sitting in MCP_ACCESS_KEYS, so carrying it leaks nothing that
   * the configuration does not.
   *
   * Migration 010 needs it because `name` alone cannot tell a RENAME from a new
   * agent: the digest is what stays constant when the name changes, exactly as
   * the name is what stays constant when the key is rotated. See agents.ts.
   */
  keyHash: string;
  /**
   * Stable agent id from ob1_agents, resolved after authentication. Undefined
   * when the registry is unreachable or migration 010 has not been applied —
   * attribution then falls back to `name`, which is where it was before 010.
   */
  agentId?: string;
  /** Why `agentId` is absent, when it is: the registry could not be reached (a retry may answer), cannot answer this server as it is set up (not migrated, a CHECK refusing the key's scope, a grant or search_path missing — not until an operator acts), or refused the argument (it will not). Set beside agentId by index.ts from agents.ts's outcome. */
  agentUnresolved?: "unreachable" | "misconfigured" | "refused";
  /**
   * Who carried the request, when it was forwarded (SMD-2284): the forwarder
   * key's name and agent id, from the REST core's forwarder slot — RFC 8693's
   * `act`. The subject (name, scope, keyHash) stays the client's key; this
   * grants nothing and decides nothing, it is recorded.
   */
  act?: { name: string; agentId?: string };
  /**
   * The run the request was made through (SMD-5501): the sha256 of the run's
   * id, in hex, never the id. Set by the REST core alone, for a `run` key
   * presented with an open run's id; the subject is then the run's caller,
   * `scope` the run's bound and `act` the `run` key. Recorded, as `act` is.
   */
  run?: string;
};

export type KeyRecord = { name: string; scope: Scope; sha256: string };

const SHA256_HEX = /^[0-9a-f]{64}$/i;

export function hashKey(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

/**
 * Parse `MCP_ACCESS_KEYS`: one `name:scope:sha256` per entry, separated by commas
 * or newlines. Comments and blank entries are ignored so the value can be kept in
 * a readable multi-line secret.
 */
export function parseKeyRecords(spec: string): { keys: KeyRecord[]; problems: string[] } {
  const keys: KeyRecord[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const seenHashes = new Map<string, string>();

  for (const rawEntry of spec.split(/[,\n]/)) {
    const entry = rawEntry.trim();
    if (!entry || entry.startsWith("#")) continue;

    const parts = entry.split(":");
    if (parts.length !== 3) {
      problems.push(`"${entry}" is not name:scope:sha256`);
      continue;
    }
    const [name, scope, sha] = parts.map((p) => p.trim());
    if (!name) problems.push(`an entry has no name`);
    if (!isScope(scope)) problems.push(`key "${name}" has scope "${scope}" — expected ${SCOPES.join(", ")}`);
    if (!SHA256_HEX.test(sha)) {
      problems.push(
        `key "${name}" does not carry a SHA-256 hex digest. Store the HASH, not the key — mint one with: bun keygen.ts --name ${name || "client"} --scope ${scope || "read"}`
      );
    }
    if (seen.has(name)) problems.push(`key name "${name}" is used more than once`);
    seen.add(name);

    /**
     * The same raw key registered under two names.
     *
     * Harmless before migration 010 — `authenticate` returns the first match and
     * the second entry is dead config. It stopped being harmless once a digest
     * identifies an agent: two names claiming one digest means the registry
     * cannot say which agent a write belongs to, and resolve_agent would rename
     * the same agent back and forth depending on which client spoke last. The
     * database guards against that too, but a config error should be reported
     * where it was made.
     */
    const shaLower = sha.toLowerCase();
    if (SHA256_HEX.test(sha) && seenHashes.has(shaLower)) {
      problems.push(
        `keys "${seenHashes.get(shaLower)}" and "${name}" share one digest — the same key cannot be two agents. Mint a separate key with: bun keygen.ts --name ${name} --scope ${scope}`
      );
    } else if (SHA256_HEX.test(sha)) {
      seenHashes.set(shaLower, name);
    }

    if (name && isScope(scope) && SHA256_HEX.test(sha)) {
      keys.push({ name, scope, sha256: sha.toLowerCase() });
    }
  }

  return { keys, problems };
}

/** Constant-time digest comparison. Both inputs are fixed-length hex. */
function digestsMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Whether a shared secret the caller echoes — a webhook's `secret_token`, the
 * value Readwise puts in its payload — is the one configured. Both sides are
 * hashed first and the digests compared timing-safe, so neither the secret's
 * length nor its prefix reaches the response time; empty on either side is a
 * refusal, never a match, and so is anything that is not a string — a payload
 * field is the caller's to shape, and a number or an object is refused here
 * rather than hashed or thrown on. No scope and no name: a webhook secret
 * identifies the caller's platform, not a client, so there is no principal to give.
 * No vendored server calls it since the readwise receiver became a plugin
 * (SMD-2690), whose hook compares digests with the plugin SDK's safeEqual;
 * kept for a receiver of the kind.
 */
export function secretMatches(presented: unknown, expected: string | null | undefined): boolean {
  if (typeof presented !== "string" || typeof expected !== "string" || !presented || !expected) return false;
  return digestsMatch(hashKey(presented), hashKey(expected));
}

export type AuthConfig = {
  /** Named, hashed, scoped keys — the preferred form. */
  MCP_ACCESS_KEYS?: string;
  /** A single raw key. Legacy: full write access, unhashed. */
  MCP_ACCESS_KEY?: string;
};

/**
 * Resolve a presented key to a principal, or null.
 *
 * Every configured key is compared even after a match, so the work done does not
 * depend on which key matched or on how many are configured. A key whose scope
 * the caller does not admit (`opts.admit`, DEFAULT_ADMIT when absent) is
 * compared like every other and never returned: to that caller it is unknown.
 */
export function authenticate(presented: string | null | undefined, cfg: AuthConfig, opts: AuthOptions = {}): Principal | null {
  if (!presented) return null;
  const presentedHash = hashKey(presented);
  const admit = opts.admit ?? DEFAULT_ADMIT;

  let found: Principal | null = null;

  if (cfg.MCP_ACCESS_KEYS) {
    for (const k of parseKeyRecords(cfg.MCP_ACCESS_KEYS).keys) {
      if (digestsMatch(presentedHash, k.sha256) && found === null && admit.includes(k.scope)) {
        found = { name: k.name, scope: k.scope, keyHash: presentedHash };
      }
    }
  }

  // Legacy single key. Full write access, kept so an existing deployment keeps
  // working; preflight warns about it.
  if (cfg.MCP_ACCESS_KEY) {
    const legacyMatch = digestsMatch(presentedHash, hashKey(cfg.MCP_ACCESS_KEY));
    if (legacyMatch && found === null && admit.includes("write")) {
      found = { name: "MCP_ACCESS_KEY", scope: "write", keyHash: presentedHash };
    }
  }

  return found;
}

/**
 * True when the principal may use tools that modify data — update, delete, and
 * whatever a vendored server writes. Write scope alone: a capture key adds
 * thoughts and touches nothing that exists.
 */
export function canWrite(p: Principal): boolean {
  return p.scope === "write";
}

/** True when the principal may use the tools that read — read and write scope; not capture, and no service's. */
export function canRead(p: Principal): boolean {
  return p.scope === "read" || p.scope === "write";
}

/** True when the principal may add a thought — write scope, or the capture-only scope (SMD-1298). */
export function canCapture(p: Principal): boolean {
  return p.scope === "write" || p.scope === "capture";
}

/**
 * A request URL's query string, read without parsing the rest of the URL,
 * which Bun builds from the `Host` header unchecked: a `Host` the URL parser
 * refuses would make `new URL(req.url)` throw (SMD-2535). The text from the
 * first `?` before any `#` is handed over with that `?`, which the parser
 * drops as `URL` does (`??key=` is a `?key` parameter), so for any URL Bun
 * builds the parameters are its `searchParams`.
 */
export function queryOf(url: string): URLSearchParams {
  const beforeHash = url.split("#", 1)[0];
  const start = beforeHash.indexOf("?");
  return new URLSearchParams(start === -1 ? "" : beforeHash.slice(start));
}

// routable, requestAt and listenHostFrom live here, not in root.ts, because
// this is the module whose byte-identical copies sit in each vendored tree
// (`bun run sync-auth` in integrations/) (SMD-2595, SMD-3323).

/** Where a request whose URL will not parse is rebuilt: `.invalid` (RFC 6761) is no host a client dials or an origin names. */
export const REBUILD_ORIGIN = "http://unparsable-host.invalid";

/**
 * The request at `url`, built from its parts — method, headers, body and abort
 * signal as they came — and never as `new Request(url, req)`: Bun's copy of a
 * body does not settle when the client leaves mid-upload (its handler would
 * wait forever), and a URL given beside a request is not normalised. A GET or
 * HEAD arrives with a null body, so no method makes this throw. It is a new
 * object, so a Bun API keyed by the request (`server.requestIP`) does not know
 * it; nothing that calls this calls one.
 */
export function requestAt(req: Request, url: string | URL): Request {
  // `duplex` is in no RequestInit type; typed, not cast, so a misspelt field still fails.
  const init: RequestInit & { duplex: "half" } = { method: req.method, headers: req.headers, body: req.body, duplex: "half", signal: req.signal };
  return new Request(url, init);
}

/**
 * The request each entry that routes by its path routes by. Bun builds
 * `req.url` from the request's `Host` header unchecked: a `Host` the URL
 * parser refuses (`x:99999`, `[::1`, an unbracketed `::1:8000`) leaves a URL
 * that will not parse, and no `Host` (HTTP/1.0) or one with userinfo, a path
 * or a non-ASCII name leaves the bare request target (`/mcp`). Hono reads the
 * path from that string, so a bare target is routed wrong (a 405 at /health),
 * and a `new URL(req.url)` past it throws (a 500) (SMD-2535). Such a request
 * is rebuilt at REBUILD_ORIGIN by requestAt: its path (normalised, as Bun
 * normalises one at a `Host` that parses), and its query, method, headers,
 * body and abort signal as they came; its `Host` header is kept, for
 * oauth-edge.ts atOrigin to judge. A request whose URL parses passes as it
 * came.
 */
export function routable(req: Request): Request {
  if (URL.canParse(req.url)) return req;
  const target = req.url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, "");
  // Joined, not resolved against the origin: a target of `//x` is a path, not another host.
  return requestAt(req, `${REBUILD_ORIGIN}${target.startsWith("/") ? "" : "/"}${target}`);
}

/** IPv4 in dotted decimal, each part 0 to 255 with no leading zero. */
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * An IP address in one form, or null for anything else: IPv4 as written, IPv6
 * as the URL parser writes it (`::0001` is `::1`), and an IPv4-mapped one
 * (`::ffff:127.0.0.1`) as its IPv4. Only hex digits, colons and dots are read,
 * so no bracket, zone (`%lo0`), port or path reaches the parser.
 */
function canonicalIp(text: string): string | null {
  if (IPV4.test(text)) return text;
  if (!/^[0-9a-f:.]+$/i.test(text) || !text.includes(":") || !URL.canParse(`http://[${text}]/`)) return null;
  const v6 = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (!mapped) return v6;
  const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/**
 * Where an entry listens (SMD-3323): every address, or the one IP address
 * OB1_LISTEN_HOST names. `0.0.0.0` is every IPv4 address and `::` every
 * address, as unset is. A suite starts its children on 127.0.0.1: Bun with no
 * hostname listens on every address, and on macOS a port picked for it can be
 * one another app (Tailscale, a VM's port forwarder) holds on 127.0.0.1 alone;
 * that app then takes every connection to 127.0.0.1 at the port, so a suite's
 * requests, or a child's exports to the suite's collector, reached it. A port
 * picked on 127.0.0.1 is not one held there (0 of 18,000 measured binds).
 *
 * Unset or blank is every address. A value that is no IP address, a
 * link-local IPv6 one (fe80::/10, which needs an interface, a zone, that this
 * setting does not take; with its zone it is refused the same way), or, where
 * the entry passes `hostAddresses` (its network interfaces' addresses, as the
 * OS lists them: Linux's other 127/8 addresses are not listed, so not taken),
 * one this host does not have, is a problem, which the core entries say before
 * they start and exit 2 on, and listenOn throws: Bun's own word for an address
 * it cannot listen on misleads ("Is port N in use?" on macOS, EADDRNOTAVAIL on
 * Linux). The value is never said, so a secret pasted into it is not printed
 * (SMD-3235).
 */
export function listenHostFrom(raw: string | undefined, hostAddresses?: readonly string[]): { hostname?: string; problem: string | null } {
  const text = raw?.trim() ?? "";
  if (!text) return { problem: null };
  const ip = canonicalIp(text);
  const fix = "so the server did not start: name one this host has, such as 127.0.0.1, or unset it to listen on every address (SMD-3323)";
  const scoped = canonicalIp(text.split("%")[0]);
  if (scoped !== null && /^fe[89ab][0-9a-f]:/.test(scoped)) return { problem: `OB1_LISTEN_HOST (a value not shown) is a link-local address, which needs an interface this setting does not take, ${fix}` };
  if (ip === null) return { problem: `OB1_LISTEN_HOST (a value not shown) is not an IP address, ${fix}` };
  if (ip !== "0.0.0.0" && ip !== "::" && hostAddresses && !hostAddresses.some((a) => canonicalIp(a) === ip)) {
    return { problem: `OB1_LISTEN_HOST (a value not shown) is not an address of this host, ${fix}` };
  }
  return { hostname: ip, problem: null };
}

/**
 * Bun's listen options for a vendored server's default export (SMD-3323 PR 2b): `{ hostname }` where OB1_LISTEN_HOST
 * names one IP address, `{}` for every address, unset or blank. The problem listenHostFrom finds in any other value
 * is thrown, so the server stops at start, in words, the value never said. It does not check the host's interfaces
 * as the core servers do: that needs `node:os`, and this file stays runtime-neutral.
 */
export function listenOn(raw: string | undefined): { hostname?: string } {
  const { hostname, problem } = listenHostFrom(raw);
  if (problem) throw new Error(problem);
  return hostname ? { hostname } : {};
}

/** The headers a key may come in, in the order they are read: `x-brain-key`, then `x-access-key`. */
export const KEY_HEADERS = ["x-brain-key", "x-access-key"] as const;

/** The token of an `Authorization: Bearer` header, or undefined. Another scheme (`Basic`) carries no key. */
export function bearerOf(req: Request): string | undefined {
  return req.headers.get("authorization")?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
}

/** The forms that hold a value, each once, in the order given. */
const distinctKeys = (forms: (string | null | undefined)[]): string[] =>
  [...new Set(forms.filter((k): k is string => Boolean(k)))];

/**
 * The keys a request presents in its headers alone: each of KEY_HEADERS, then
 * a bearer token, empty values and repeats dropped. Never `?key=`. The REST
 * core reads keys this way: nothing that calls the REST core needs the URL
 * form, and a key in a URL reaches access logs and history. The MCP server
 * reads `?key=` too, through presentedKeys. So does the vendored
 * editorial-policy auditor, through authenticateRequest.
 */
export function headerKeys(req: Request): string[] {
  return distinctKeys([...KEY_HEADERS.map((h) => req.headers.get(h)), bearerOf(req)]);
}

/**
 * Every key a request presents, wherever a client can put one: the `x-brain-key`
 * header (the core server's), `x-access-key` (the extensions'), `?key=` — the
 * URL form Claude Desktop's connectors need, kept for the reason the header of
 * this file gives — and a bearer token, in that order, empty values and repeats
 * dropped. All of them, not the first: a gateway with "verify JWT" on, the
 * Supabase SDK and `mcp-remote --header` each put a token of their own in
 * `Authorization` beside the `?key=` the client means, and a reader that took
 * the first form present would hash the gateway's token and refuse the request.
 * One spelling for the core server and the extensions, so where a key may come
 * from is decided here and nowhere else. These are headerKeys' forms with
 * `?key=` placed before the bearer token.
 */
export function presentedKeys(req: Request): string[] {
  return distinctKeys([...KEY_HEADERS.map((h) => req.headers.get(h)), queryOf(req.url).get("key"), bearerOf(req)]);
}

/**
 * The principal for a request: the first presented key that authenticates, or
 * null. Each candidate is compared against every configured key, so the work
 * done depends on how many forms the client sent and on which of its own forms
 * authenticated — nothing the server holds.
 */
export function authenticateRequest(req: Request, cfg: AuthConfig, opts: AuthOptions = {}): Principal | null {
  for (const key of presentedKeys(req)) {
    const principal = authenticate(key, cfg, opts);
    if (principal) return principal;
  }
  return null;
}
