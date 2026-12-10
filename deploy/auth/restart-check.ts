#!/usr/bin/env bun
/**
 * restart-check.ts — the authorization server keeps its state across a
 * restart (SMD-2285): run inside the `auth` container, against its own port.
 *
 *   compose exec -T auth bun restart-check.ts --register > client.json   # before the restart
 *   compose restart auth
 *   compose exec -T auth bun restart-check.ts --read < client.json        # after it
 *
 * `--register` registers a client by DCR and prints its id and registration
 * token; `--read` reads it back with that token (RFC 7592), which answers 200
 * only when the store kept the client and the token. The memory adapter forgot
 * both on every restart. CI's deploy-stack-auth job runs it (brain-checks.yml). Each
 * `--register` leaves a client in the store, so it is for a test stack, not a
 * running deploy.
 *
 *   compose exec -T -e OB1_AUTH_OPERATOR_PASSWORD auth bun restart-check.ts --session-cookie < client.json
 *
 * `--session-cookie` signs the operator in for that client (an authorization
 * request, the sign-in page, the password) and prints the Path of the session
 * cookie the server sets: `/auth`, so behind the proxy it never rides a
 * request to `/mcp` or any other route on the origin (SMD-1846 PR 2). The
 * password comes from the environment `exec -e` hands it; the container is
 * given only the hash.
 *
 *   compose exec -T -e OB1_AUTH_OPERATOR_PASSWORD auth bun restart-check.ts --tokens 'brain:read'
 *
 * `--tokens <scope>` (SMD-2286) registers a public client, signs the operator
 * in, allows the consent, takes the code for an `/mcp` token with that scope,
 * and exchanges it as the MCP service (`mcp`, its secret from the container's
 * environment) for a REST-core token, as the MCP server does at the hop. It
 * prints them as JSON `{ mcp, api, client }`, `client` the id it registered,
 * for CI to present to the REST core, which names the caller by that client
 * (SMD-3064). Before it prints, the exchanged token, which is for the REST
 * core, must carry no `ob1_grant` (SMD-4493). What the `/mcp` token's claim
 * is, `--hold-grant` holds.
 *
 *   compose exec -T -e OB1_AUTH_OPERATOR_PASSWORD auth bun restart-check.ts --gui-refresh
 *
 * `--gui-refresh` (SMD-3307) signs the operator in as the operator GUI does —
 * the confidential `gui` client (its secret from the container's environment),
 * S256, `offline_access` with `prompt=login consent`, for the REST core — and checks
 * what the GUI's session leans on: the code gives a refresh token, a refresh
 * gives a new pair (the refresh token rotated), and the refresh token revoked
 * as the GUI's sign-out revokes it is refused at the next refresh; a second
 * sign-in in the same browser, prompt=login dropped and a day's max_age asked,
 * is asked the password all the same, and is on a grant of its own, which the
 * first one's revocation — sent while its consent page is up — leaves; and
 * with the AS's session live, prompt=none is answered login_required (review
 * passes 4 and 5). The first sign-in's two access tokens, which are for the
 * REST core, name no grant (SMD-4493). It prints one line saying so, or why
 * not, and no token.
 *
 *   compose exec -T -e OB1_AUTH_OPERATOR_PASSWORD auth bun restart-check.ts --hold-grant > held.json
 *   compose exec -T auth bun restart-check.ts --admin
 *   compose exec -T auth bun restart-check.ts --refused < held.json
 *   compose exec -T auth bun restart-check.ts --admin-lockout   # locks the container's own address out for 15 min
 *
 * The page of grants (SMD-3307 PR 3). `--hold-grant` registers a public
 * client that may refresh, signs the operator in for it with
 * `offline_access`, refreshes once (so the token it holds is one the server
 * took: `--refused` has its control), and prints its id and refresh token as
 * JSON, for CI to revoke its grant on the GUI's page. Before it prints,
 * it reads the grant's id from the admin listener (the GUI's secret from
 * the container's environment) and holds both access tokens to it: each
 * names the grant by the SHA-256 of that id, as base64url, and neither
 * carries the id (SMD-4493). That read is from 127.0.0.1, the address
 * `--admin` dials, and each `--admin` run counts eight failures toward
 * that address's 20 in 15 minutes (nine on a stack with a second tier, ten
 * with a third). So three `--admin` runs on one server with no restart
 * between reach the limit: the third is turned away (429), the second on a
 * stack of three tiers, and so is a `--hold-grant` after it. `--admin` holds
 * the admin listener (admin.ts, on 3001) to its rules: no credential,
 * another client's own and a wrong secret are 401, the GUI's lists the
 * grants, and the routes refuse other methods and shapes. And the MCP
 * servers' route there, `POST /ended-grants` (SMD-4493): no credential, the
 * GUI's own and a wrong secret are 401, each in the words the page of
 * grants' 401 has; the `mcp` client's is answered, each digest asked given
 * back in the order asked, and so is another tier's client's where the stack
 * has that tier; a question of another shape or of more than 256 digests is
 * 400 and names nothing it was sent; a body of 16 KiB is read and one a byte
 * larger is 413; and 21 refused questions, one more than the failure limit,
 * leave the address answered. `--refused` refreshes with the held
 * token and passes only on 400 `invalid_grant`, which the grant's revocation
 * makes. `--admin-lockout` dials the container's own address (its first
 * non-loopback interface, on the mesh or on auth-egress: the listener is on
 * both), not 127.0.0.1, so the listener sees an address that neither --admin
 * nor --hold-grant's read has used: 20
 * refused credentials each 401, the 21st 429 with a Retry-After of the
 * window's 900 s at most, and the GUI's own credentials from that address 429
 * too — the failure limit, 20 in the window (SMD-3307 PR 3's review passes 1
 * and 2). Each names another address in X-Forwarded-For, which the listener
 * does not read: the count is by the socket's address. Nine of the 20 are the
 * `mcp` client's wrong secrets at the MCP servers' route, which answered that
 * client from this address before them and answers it 429 after: a credential
 * refused there is one of the address's 20, and an address turned away is
 * turned away there too (SMD-4493). Two more are each route by a method it
 * does not take, with no credential: 401 as any path is, not the 405 that
 * would tell a caller with nothing that a route is there. It leaves that
 * address locked out for the window; nothing else dials it.
 *
 *   compose exec -T -e OB1_AUTH_OPERATOR_PASSWORD auth bun restart-check.ts --end-grants > ended.json
 *   compose restart auth
 *   compose exec -T auth bun restart-check.ts --ended < ended.json
 *
 * The list of ended grants (SMD-4493; store.ts). `--end-grants` registers a
 * public client and signs the operator in for it four times, each in a
 * browser of its own and so on a grant of its own, and ends each grant one of
 * the four ways: the operator's revocation on the admin listener (the GUI's
 * secret from the container's environment), the sign-in's code redeemed a
 * second time, a refresh token presented again, and the client's revocation
 * of its refresh token. A refresh token's 10 s of grace are waited out before
 * any of the four (so the mode takes 12 s and more), which makes each grant
 * at least 11 s old at its end, and the ends are a part of a second apart, so
 * that they do not all fall at one point of a second. It opens the store's
 * file beside the server, which WAL mode allows, and holds the list to each:
 * an entry under the digest the grant's access token named it by
 * (`ob1_grant`), with that way; ended in the seconds its ending request took,
 * not when the grant was made; listed from its end, or for the sign-out from
 * 600 s after it and so not listed yet; until 30 days after that. Each access
 * token lasts those 600 s. No grant has an entry before it is ended, and each
 * ended grant's row is gone from the page of grants. The admin listener's
 * route for the MCP servers (`POST /ended-grants`, asked as the `mcp` client,
 * its secret from the container's environment) is asked of the four before
 * any is ended, and says none is listed, and after, and says the three ended
 * otherwise than by a sign-out are and the signed-out one is not. It prints
 * the four entries as JSON, each with the server's line its log must have for
 * it, from the grant's id on, for CI to look for. They hold no token.
 * `--ended` reads them back after a restart: each entry is as it was, and the
 * list answers as each one's times say, the sign-out's still not listed
 * inside its 600 s; and the route, asked of the four, answers as their times
 * say too. The four ways' words, the 600 s, the 30 days and the route's path
 * and shapes are written out here, not imported, as the claim's name is.
 */
import { createHash, randomBytes } from "node:crypto";
import { DEFAULT_DB } from "./config.ts";
import { sqliteAdapter } from "./store.ts";

const BASE = "http://127.0.0.1:3000/auth";

/**
 * A JWT's payload, unverified, or null when it will not read as one. The
 * modes below read `ob1_grant` from it, the claim by which a token for an MCP
 * server names its grant (layout.ts GRANT_CLAIM, SMD-4493). Its name and its
 * value's making are written out in this file, not imported: they are what
 * the MCP server is to read, and a change to either fails here.
 */
function claimsOf(jwt: unknown): Record<string, unknown> | null {
  try {
    const payload: unknown = JSON.parse(Buffer.from(String(jwt).split(".")[1] ?? "", "base64url").toString());
    return payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The admin listener's route for an MCP server (admin.ts; SMD-4493): which of
 * some grants are listed as ended, asked as the `mcp` client, the stable
 * tier's MCP server. The path, the body's and the answer's shapes are written
 * out here, not imported: they are what the MCP server is to send and read.
 * `listed` is the answer's yes or no for each digest, in the order asked, or
 * null where the answer is not a 200 of that shape for exactly those digests.
 */
async function askEnded(mcpSecret: string, digests: string[]): Promise<{ status: number; listed: boolean[] | null }> {
  const r = await fetch("http://127.0.0.1:3001/ended-grants", {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`mcp:${encodeURIComponent(mcpSecret)}`)}`, "content-type": "application/json" },
    body: JSON.stringify({ digests }),
  });
  const body = (await r.json().catch(() => null)) as { grants?: unknown } | null;
  const grants = body !== null && typeof body === "object" && Array.isArray(body.grants) ? (body.grants as { digest?: unknown; listed?: unknown }[]) : null;
  const whole = r.status === 200 && grants !== null && grants.length === digests.length && grants.every((g, i) => g !== null && typeof g === "object" && g.digest === digests[i] && typeof g.listed === "boolean" && Object.keys(g).length === 2);
  return { status: r.status, listed: whole ? grants!.map((g) => g.listed as boolean) : null };
}

if (process.argv.includes("--register")) {
  const r = await fetch(`${BASE}/reg`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "restart-check", redirect_uris: ["https://client.example/callback"], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  const body = (await r.json()) as { client_id?: string; registration_access_token?: string };
  if (r.status !== 201 || !body.client_id || !body.registration_access_token) {
    console.error(`registration answered ${r.status}: ${JSON.stringify(body)}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ client_id: body.client_id, registration_access_token: body.registration_access_token }));
} else if (process.argv.includes("--read")) {
  const { client_id, registration_access_token } = JSON.parse(await Bun.stdin.text()) as { client_id: string; registration_access_token: string };
  const r = await fetch(`${BASE}/reg/${encodeURIComponent(client_id)}`, { headers: { authorization: `Bearer ${registration_access_token}` } });
  const body = (await r.json()) as { client_id?: string; client_name?: string };
  if (r.status !== 200 || body.client_id !== client_id || body.client_name !== "restart-check") {
    console.error(`reading ${client_id} back answered ${r.status}: ${JSON.stringify(body)}`);
    process.exit(1);
  }
  console.log(`${client_id} and its registration token survived the restart`);
} else if (process.argv.includes("--session-cookie")) {
  const { client_id } = JSON.parse(await Bun.stdin.text()) as { client_id: string };
  const password = process.env.OB1_AUTH_OPERATOR_PASSWORD ?? "";
  const origin = process.env.OB1_PUBLIC_ORIGIN ?? "";
  if (!password || !origin) {
    console.error("--session-cookie needs OB1_AUTH_OPERATOR_PASSWORD (exec -e) and OB1_PUBLIC_ORIGIN in its environment");
    process.exit(2);
  }
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    client_id,
    response_type: "code",
    redirect_uri: "https://client.example/callback",
    scope: "openid",
    state: "session-cookie-check",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${origin}/mcp`,
  });
  // The server writes its own origin into every redirect; this side dials its port.
  const local = (href: string) => new URL(href.startsWith(origin) ? `http://127.0.0.1:3000${href.slice(origin.length)}` : href, BASE);
  const jar = new Map<string, string>();
  let url = new URL(`${BASE}/authorize?${query}`);
  let init: RequestInit = {};
  for (let step = 0; step < 10; step++) {
    const r = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers as Record<string, string>), cookie: [...jar].map(([n, v]) => `${n}=${v}`).join("; ") } });
    for (const line of r.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";").map((s) => s.trim());
      const name = pair.slice(0, pair.indexOf("="));
      jar.set(name, pair.slice(pair.indexOf("=") + 1));
      if (name === "_session") {
        console.log(attrs.find((a) => /^path=/i.test(a))?.slice(5) ?? "(no Path)");
        process.exit(0);
      }
    }
    if (r.status >= 300 && r.status < 400) {
      const location = r.headers.get("location") ?? "";
      // Back at the client before any session: the server refused the request, and says why in the query.
      if (location.startsWith("https://client.example/callback")) {
        console.error(`the authorization request came back to the client with no session cookie set: ${new URL(location).search}`);
        process.exit(1);
      }
      url = local(location);
      init = {};
      continue;
    }
    const page = await r.text();
    const action = /<form method="post" action="([^"]+)"/.exec(page)?.[1];
    if (r.status !== 200 || !/data-prompt="login"/.test(page) || !action) {
      console.error(`the sign-in stopped at ${url.pathname}: HTTP ${r.status} ${page.slice(0, 200).replace(/\s+/g, " ")}`);
      process.exit(1);
    }
    url = local(action.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))));
    init = { method: "POST", body: new URLSearchParams({ password }), headers: { origin, "content-type": "application/x-www-form-urlencoded" } };
  }
  console.error("the sign-in set no session cookie in 10 steps");
  process.exit(1);
} else if (process.argv.includes("--tokens")) {
  const scope = process.argv[process.argv.indexOf("--tokens") + 1] ?? "";
  const password = process.env.OB1_AUTH_OPERATOR_PASSWORD ?? "";
  const origin = process.env.OB1_PUBLIC_ORIGIN ?? "";
  const mcpSecret = process.env.OB1_AUTH_SECRET_MCP ?? "";
  if (!scope || !password || !origin || !mcpSecret) {
    console.error("--tokens <scope> needs OB1_AUTH_OPERATOR_PASSWORD (exec -e), and OB1_PUBLIC_ORIGIN and OB1_AUTH_SECRET_MCP in its environment");
    process.exit(2);
  }
  const fail = (why: string): never => {
    console.error(why);
    process.exit(1);
  };
  const redirect = "https://client.example/callback";
  const reg = await fetch(`${BASE}/reg`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "token-check", redirect_uris: [redirect], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = (await reg.json()) as { client_id?: string };
  if (reg.status !== 201 || !client_id) fail(`registration answered ${reg.status}`);
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    client_id: client_id!,
    response_type: "code",
    redirect_uri: redirect,
    scope,
    state: "token-check",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${origin}/mcp`,
  });
  const local = (href: string) => new URL(href.startsWith(origin) ? `http://127.0.0.1:3000${href.slice(origin.length)}` : href, BASE);
  const jar = new Map<string, string>();
  let url = new URL(`${BASE}/authorize?${query}`);
  let init: RequestInit = {};
  let code = "";
  // The sign-in page takes the password, the consent page its Allow (its first form); the code comes back to the client.
  for (let step = 0; step < 16 && !code; step++) {
    const r = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers as Record<string, string>), cookie: [...jar].map(([n, v]) => `${n}=${v}`).join("; ") } });
    for (const line of r.headers.getSetCookie()) {
      const pair = line.split(";")[0].trim();
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    if (r.status >= 300 && r.status < 400) {
      const location = r.headers.get("location") ?? "";
      if (location.startsWith(redirect)) {
        const back = new URL(location).searchParams;
        code = back.get("code") ?? fail(`the authorization request came back with no code: ${back.get("error")} ${back.get("error_description")}`);
        break;
      }
      url = local(location);
      init = {};
      continue;
    }
    const page = await r.text();
    const prompt = /data-prompt="([a-z]+)"/.exec(page)?.[1];
    const action = /<form method="post" action="([^"]+)"/.exec(page)?.[1];
    if (r.status !== 200 || (prompt !== "login" && prompt !== "consent") || !action) fail(`the sign-in stopped at ${url.pathname}: HTTP ${r.status} ${page.slice(0, 200).replace(/\s+/g, " ")}`);
    url = local(action!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))));
    init = { method: "POST", body: new URLSearchParams(prompt === "login" ? { password } : {}), headers: { origin, "content-type": "application/x-www-form-urlencoded" } };
  }
  if (!code) fail("the sign-in and consent gave no code in 16 steps");
  const form = (body: Record<string, string>, basic?: string) =>
    fetch(`${BASE}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(basic ? { authorization: `Basic ${btoa(basic)}` } : {}) }, body: new URLSearchParams(body) }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, string> }));
  const mcp = await form({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier, client_id: client_id!, resource: `${origin}/mcp` });
  if (mcp.status !== 200 || !mcp.body.access_token) fail(`the code answered ${mcp.status} ${mcp.body.error ?? ""}`);
  const api = await form(
    { grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: mcp.body.access_token, subject_token_type: "urn:ietf:params:oauth:token-type:access_token", resource: `${origin}/api` },
    `mcp:${mcpSecret}`,
  );
  if (api.status !== 200 || !api.body.access_token) fail(`the exchange answered ${api.status} ${api.body.error ?? ""}`);
  // The token exchanged from the /mcp one is for the REST core, and carries no claim of a grant (SMD-4493).
  const apiSays = claimsOf(api.body.access_token);
  if (!apiSays) fail("the exchanged token would not read as a JWT");
  if ("ob1_grant" in apiSays!) fail("the exchanged token, which is for the REST core, names a grant");
  console.log(JSON.stringify({ mcp: mcp.body.access_token, api: api.body.access_token, client: client_id }));
} else if (process.argv.includes("--gui-refresh")) {
  const password = process.env.OB1_AUTH_OPERATOR_PASSWORD ?? "";
  const origin = process.env.OB1_PUBLIC_ORIGIN ?? "";
  const guiSecret = process.env.OB1_AUTH_SECRET_GUI ?? "";
  if (!password || !origin || !guiSecret) {
    console.error("--gui-refresh needs OB1_AUTH_OPERATOR_PASSWORD (exec -e), and OB1_PUBLIC_ORIGIN and OB1_AUTH_SECRET_GUI in its environment");
    process.exit(2);
  }
  const fail = (why: string): never => {
    console.error(why);
    process.exit(1);
  };
  const redirect = `${origin}/dashboard/auth/callback`;
  const resource = `${origin}/api`;
  const local = (href: string) => new URL(href.startsWith(origin) ? `http://127.0.0.1:3000${href.slice(origin.length)}` : href, BASE);
  // One browser: the AS's session cookie is kept between the two sign-ins below.
  const jar = new Map<string, string>();
  /** A sign-in as the GUI's, with `extra` in its request, `atConsent` run once its consent page is up: the code, its verifier, and the pages the AS showed on the way. */
  const signIn = async (extra: Record<string, string>, atConsent?: () => Promise<void>) => {
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      client_id: "gui",
      response_type: "code",
      redirect_uri: redirect,
      scope: "openid offline_access brain:write",
      state: "gui-refresh-check",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource,
      ...extra,
    });
    let url = new URL(`${BASE}/authorize?${query}`);
    let init: RequestInit = {};
    const prompts: string[] = [];
    for (let step = 0; step < 16; step++) {
      const r = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers as Record<string, string>), cookie: [...jar].map(([n, v]) => `${n}=${v}`).join("; ") } });
      for (const line of r.headers.getSetCookie()) {
        const pair = line.split(";")[0].trim();
        jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
      }
      if (r.status >= 300 && r.status < 400) {
        const location = r.headers.get("location") ?? "";
        if (location.startsWith(redirect)) {
          const back = new URL(location).searchParams;
          return { code: back.get("code") ?? fail(`the authorization request came back with no code: ${back.get("error")} ${back.get("error_description")}`), verifier, prompts };
        }
        url = local(location);
        init = {};
        continue;
      }
      const page = await r.text();
      const prompt = /data-prompt="([a-z]+)"/.exec(page)?.[1];
      const action = /<form method="post" action="([^"]+)"/.exec(page)?.[1];
      if (r.status !== 200 || (prompt !== "login" && prompt !== "consent") || !action) fail(`the sign-in stopped at ${url.pathname}: HTTP ${r.status} ${page.slice(0, 200).replace(/\s+/g, " ")}`);
      prompts.push(prompt!);
      if (prompt === "consent" && atConsent) await atConsent();
      url = local(action!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))));
      init = { method: "POST", body: new URLSearchParams(prompt === "login" ? { password } : {}), headers: { origin, "content-type": "application/x-www-form-urlencoded" } };
    }
    return fail("the sign-in and consent gave no code in 16 steps");
  };
  const asGui = (path: string, body: Record<string, string>) =>
    fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${btoa(`gui:${guiSecret}`)}` }, body: new URLSearchParams(body) }).then(async (r) => ({ status: r.status, body: ((await r.json().catch(() => ({}))) ?? {}) as Record<string, string> }));
  const exchange = async (s: { code: string; verifier: string }) => {
    const t = await asGui("/token", { grant_type: "authorization_code", code: s.code, redirect_uri: redirect, code_verifier: s.verifier, resource });
    if (t.status !== 200 || !t.body.access_token || !t.body.refresh_token) fail(`the code answered ${t.status} ${t.body.error ?? ""}, ${t.body.refresh_token ? "with" : "without"} a refresh token`);
    return t.body;
  };
  const revoke = async (token: string) => {
    const r = await fetch(`${BASE}/token/revocation`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${btoa(`gui:${guiSecret}`)}` }, body: new URLSearchParams({ token, token_type_hint: "refresh_token" }) });
    if (r.status !== 200) fail(`the revocation answered ${r.status}`);
  };
  const first = await exchange(await signIn({ prompt: "login consent" }));
  const second = await asGui("/token", { grant_type: "refresh_token", refresh_token: first.refresh_token, resource });
  if (second.status !== 200 || !second.body.access_token || !second.body.refresh_token) fail(`the refresh answered ${second.status} ${second.body.error ?? ""}`);
  if (second.body.refresh_token === first.refresh_token || second.body.access_token === first.access_token) fail("the refresh handed back the same tokens: it did not rotate");
  // The GUI's tokens are for the REST core, and name no grant: the claim is an MCP server's token's alone (SMD-4493). Read of this sign-in's two.
  for (const [which, jwt] of [["first", first.access_token], ["refreshed", second.body.access_token]]) {
    const says = claimsOf(jwt);
    if (!says || "ob1_grant" in says) fail(`the GUI's ${which} access token ${says ? "names a grant, where one for the REST core names none" : "would not read as a JWT"}`);
  }
  // The same browser again, prompt=login dropped from the request and a day's max_age asked: the AS asks gui the password all the same (review pass 4).
  // The first sign-in is revoked while this one's consent page is up, as the GUI's revoker may after an outage: this one is made all the same (review pass 5).
  const again = await signIn({ prompt: "consent", max_age: "86400" }, () => revoke(second.body.refresh_token));
  if (again.prompts[0] !== "login") fail(`a sign-in as gui without prompt=login was let through on the AS's session, no password asked (${again.prompts.join(" → ") || "no page"})`);
  // One consent: the grant made at it holds what the request asks, or the AS asks again (review pass 5).
  if (again.prompts.join(" → ") !== "login → consent") fail(`the sign-in's pages were ${again.prompts.join(" → ")}, not the password then one consent: the grant made at the consent fell short of the request`);
  const next = await exchange(again);
  // With the AS's session live, prompt=none is answered login_required, as OpenID Connect has it, not let through (review pass 5).
  const silentQuery = new URLSearchParams({ client_id: "gui", response_type: "code", redirect_uri: redirect, scope: "openid offline_access brain:write", state: "gui-refresh-check", code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"), code_challenge_method: "S256", resource, prompt: "none" });
  const silent = await fetch(`${BASE}/authorize?${silentQuery}`, { redirect: "manual", headers: { cookie: [...jar].map(([n, v]) => `${n}=${v}`).join("; ") } });
  const silentAt = silent.headers.get("location") ?? "";
  if (!silentAt.startsWith(redirect) || new URL(silentAt).searchParams.get("error") !== "login_required") fail(`a gui authorization with prompt=none answered ${silent.status} ${silentAt.startsWith(redirect) ? `error=${new URL(silentAt).searchParams.get("error")}` : "elsewhere"}, not login_required`);
  const after = await asGui("/token", { grant_type: "refresh_token", refresh_token: second.body.refresh_token, resource });
  if (after.status !== 400 || after.body.error !== "invalid_grant") fail(`a refresh with the revoked token answered ${after.status} ${after.body.error ?? ""}, not 400 invalid_grant`);
  // Each sign-in on a grant of its own: revoking the first ended its grant, not the next one's (review pass 4).
  const nextRefreshed = await asGui("/token", { grant_type: "refresh_token", refresh_token: next.refresh_token, resource });
  if (nextRefreshed.status !== 200 || !nextRefreshed.body.refresh_token) fail(`revoking one sign-in's refresh token ended the next one's too (${nextRefreshed.status} ${nextRefreshed.body.error ?? ""}): they shared a grant`);
  await revoke(nextRefreshed.body.refresh_token);
  console.log("gui: the code gave a refresh token, the refresh rotated it, once revoked it is refused; a sign-in without prompt=login was asked the password, on a grant of its own; its first sign-in's two tokens, for the REST core, name no grant");
} else if (process.argv.includes("--hold-grant")) {
  const password = process.env.OB1_AUTH_OPERATOR_PASSWORD ?? "";
  const origin = process.env.OB1_PUBLIC_ORIGIN ?? "";
  const guiSecret = process.env.OB1_AUTH_SECRET_GUI ?? "";
  if (!password || !origin || !guiSecret) {
    console.error("--hold-grant needs OB1_AUTH_OPERATOR_PASSWORD (exec -e), and OB1_PUBLIC_ORIGIN and OB1_AUTH_SECRET_GUI in its environment");
    process.exit(2);
  }
  const fail = (why: string): never => {
    console.error(why);
    process.exit(1);
  };
  const redirect = "https://client.example/callback";
  const reg = await fetch(`${BASE}/reg`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "grant-check", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = (await reg.json()) as { client_id?: string };
  if (reg.status !== 201 || !client_id) fail(`registration answered ${reg.status}`);
  const verifier = randomBytes(32).toString("base64url");
  // offline_access is honoured only with a consent asked for (OpenID Connect Core §11).
  const query = new URLSearchParams({
    client_id: client_id!,
    response_type: "code",
    redirect_uri: redirect,
    scope: "openid offline_access brain:read",
    prompt: "consent",
    state: "grant-check",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: `${origin}/mcp`,
  });
  const local = (href: string) => new URL(href.startsWith(origin) ? `http://127.0.0.1:3000${href.slice(origin.length)}` : href, BASE);
  const jar = new Map<string, string>();
  let url = new URL(`${BASE}/authorize?${query}`);
  let init: RequestInit = {};
  let code = "";
  for (let step = 0; step < 16 && !code; step++) {
    const r = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers as Record<string, string>), cookie: [...jar].map(([n, v]) => `${n}=${v}`).join("; ") } });
    for (const line of r.headers.getSetCookie()) {
      const pair = line.split(";")[0].trim();
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    if (r.status >= 300 && r.status < 400) {
      const location = r.headers.get("location") ?? "";
      if (location.startsWith(redirect)) {
        const back = new URL(location).searchParams;
        code = back.get("code") ?? fail(`the authorization request came back with no code: ${back.get("error")} ${back.get("error_description")}`);
        break;
      }
      url = local(location);
      init = {};
      continue;
    }
    const page = await r.text();
    const prompt = /data-prompt="([a-z]+)"/.exec(page)?.[1];
    const action = /<form method="post" action="([^"]+)"/.exec(page)?.[1];
    if (r.status !== 200 || (prompt !== "login" && prompt !== "consent") || !action) fail(`the sign-in stopped at ${url.pathname}: HTTP ${r.status} ${page.slice(0, 200).replace(/\s+/g, " ")}`);
    url = local(action!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))));
    init = { method: "POST", body: new URLSearchParams(prompt === "login" ? { password } : {}), headers: { origin, "content-type": "application/x-www-form-urlencoded" } };
  }
  if (!code) fail("the sign-in and consent gave no code in 16 steps");
  const t = await fetch(`${BASE}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier, client_id: client_id!, resource: `${origin}/mcp` }) });
  const tokens = (await t.json()) as { access_token?: string; refresh_token?: string; error?: string };
  if (t.status !== 200 || !tokens.refresh_token) fail(`the code answered ${t.status} ${tokens.error ?? ""}, ${tokens.refresh_token ? "with" : "without"} a refresh token`);
  // Refreshed once before it is held: the token printed is one the server has just taken, so its refusal after the revoke is the revoke's.
  const r = await fetch(`${BASE}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: client_id!, resource: `${origin}/mcp` }) });
  const rotated = (await r.json()) as { access_token?: string; refresh_token?: string; error?: string };
  if (r.status !== 200 || !rotated.refresh_token) fail(`the held grant's first refresh answered ${r.status} ${rotated.error ?? ""}: it was never a working grant`);
  // What each of its access tokens says of the grant (SMD-4493): the SHA-256 of the id the page of grants revokes it
  // by, as base64url, the same in the first token and the refreshed one, and the id itself in neither.
  const page = await fetch("http://127.0.0.1:3001/grants", { headers: { authorization: `Basic ${btoa(`gui:${encodeURIComponent(guiSecret)}`)}` } });
  const listing = (await page.json().catch(() => null)) as { grants?: { id?: string; clientId?: string }[]; more?: boolean } | null;
  const mine = listing?.grants?.filter((g) => g.clientId === client_id) ?? [];
  // A 429 is the listener's failure limit for this address, which --admin's refused probes count toward; `more` is a listing cut at its bound.
  if (page.status !== 200 || mine.length !== 1 || !mine[0].id) fail(`the page of grants answered ${page.status} with ${mine.length} grant(s) of the client just signed in, not its one${page.status === 429 ? " (the admin listener has turned this address away: too many failed authentications in its window, --admin's refused probes among them)" : listing?.more ? " (the listing was cut at its bound: the store holds more grants than one listing gives)" : ""}`);
  const id = mine[0].id!;
  const want = createHash("sha256").update(id).digest("base64url");
  for (const [which, jwt] of [["first", tokens.access_token], ["refreshed", rotated.access_token]] as const) {
    const says = claimsOf(jwt);
    if (!says) fail(`the ${which} access token would not read as a JWT`);
    if (says!.ob1_grant !== want) fail(`the ${which} access token's ob1_grant is ${says!.ob1_grant === undefined ? "absent" : typeof says!.ob1_grant === "string" ? "another value" : `a ${typeof says!.ob1_grant}`}, not the digest of its grant's id`);
    if (JSON.stringify(says).includes(id)) fail(`the ${which} access token carries its grant's id itself`);
  }
  console.log(JSON.stringify({ client_id, refresh_token: rotated.refresh_token, resource: `${origin}/mcp` }));
} else if (process.argv.includes("--refused")) {
  const { client_id, refresh_token, resource } = JSON.parse(await Bun.stdin.text()) as { client_id: string; refresh_token: string; resource: string };
  const r = await fetch(`${BASE}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token, client_id, resource }) });
  const body = (await r.json().catch(() => ({}))) as { error?: string };
  if (r.status !== 400 || body.error !== "invalid_grant") {
    console.error(`a refresh on the revoked grant answered ${r.status} ${body.error ?? ""}, not 400 invalid_grant`);
    process.exit(1);
  }
  console.log(`${client_id}: its refresh token is refused (invalid_grant), its grant revoked`);
} else if (process.argv.includes("--admin")) {
  const guiSecret = process.env.OB1_AUTH_SECRET_GUI ?? "";
  const mcpSecret = process.env.OB1_AUTH_SECRET_MCP ?? "";
  if (!guiSecret || !mcpSecret) {
    console.error("--admin needs OB1_AUTH_SECRET_GUI and OB1_AUTH_SECRET_MCP in its environment");
    process.exit(2);
  }
  const ADMIN = "http://127.0.0.1:3001";
  const basic = (id: string, secret: string) => `Basic ${btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`)}`;
  const gui = basic("gui", guiSecret);
  const call = (path: string, init: RequestInit = {}) => fetch(`${ADMIN}${path}`, init).then(async (r) => ({ status: r.status, allow: r.headers.get("allow"), body: (await r.json().catch(() => null)) as { grants?: unknown[]; more?: boolean } | null }));
  const rows: [string, boolean][] = [];
  const none = await call("/grants");
  rows.push(["no credential is 401", none.status === 401]);
  rows.push(["the MCP service's own credentials are 401", (await call("/grants", { headers: { authorization: basic("mcp", mcpSecret) } })).status === 401]);
  rows.push(["the GUI's id with a wrong secret is 401", (await call("/grants", { headers: { authorization: basic("gui", `${guiSecret}x`) } })).status === 401]);
  rows.push(["no credential is 401 on any path, the route unread", (await call("/no-such-route")).status === 401 && (await call("/grants/x/revoke", { method: "POST" })).status === 401]);
  const listed = await call("/grants", { headers: { authorization: gui } });
  rows.push(["the GUI's credentials list the grants", listed.status === 200 && Array.isArray(listed.body?.grants) && typeof listed.body?.more === "boolean"]);
  const wrong = await call("/grants", { method: "POST", headers: { authorization: gui } });
  rows.push(["another method on the listing is 405, naming GET", wrong.status === 405 && wrong.allow === "GET"]);
  const byGet = await call("/grants/x/revoke", { headers: { authorization: gui } });
  rows.push(["a revoke by GET is 405, naming POST", byGet.status === 405 && byGet.allow === "POST"]);
  rows.push(["a revoke of no live grant is 404", (await call("/grants/no-such-grant/revoke", { method: "POST", headers: { authorization: gui } })).status === 404]);
  rows.push(["an unknown path is 404", (await call("/auth/token", { headers: { authorization: gui } })).status === 404]);

  // The MCP servers' route (SMD-4493): the exchange clients' credentials and no other's, and the question's shape.
  const mcp = basic("mcp", mcpSecret);
  const raw = (path: string, init: RequestInit) => fetch(`${ADMIN}${path}`, init).then(async (r) => ({ status: r.status, allow: r.headers.get("allow"), text: await r.text() }));
  const question = (body: string, authorization: string | null = mcp) => raw("/ended-grants", { method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) }, body });
  // Digests no grant has: of ids this run makes up.
  const made = (n: number) => Array.from({ length: n }, () => createHash("sha256").update(randomBytes(32)).digest("base64url"));
  const [one, other] = made(2);
  const bare = await question(JSON.stringify({ digests: [one] }), null);
  rows.push(["the route of ended grants with no credential is 401, in the words the page of grants' 401 has", bare.status === 401 && bare.text === JSON.stringify(none.body)]);
  const asGui = await question(JSON.stringify({ digests: [one] }), gui);
  rows.push(["the GUI's own credentials are 401 there, in those words", asGui.status === 401 && asGui.text === bare.text]);
  const wrongSecret = await question(JSON.stringify({ digests: [one] }), basic("mcp", `${mcpSecret}x`));
  rows.push(["the MCP service's id with a wrong secret is 401 there, in those words", wrongSecret.status === 401 && wrongSecret.text === bare.text]);
  const unknown = await askEnded(mcpSecret, [one, other, one]);
  rows.push(["the MCP service's credentials are answered there: each digest asked, in the order asked, a grant never ended not listed", unknown.status === 200 && unknown.listed?.join() === "false,false,false"]);
  // Another tier's MCP server, where this stack has one: its own client, with its own secret.
  for (const [id, secret] of [["mcp-canary", process.env.OB1_AUTH_SECRET_MCP_CANARY], ["mcp-working", process.env.OB1_AUTH_SECRET_MCP_WORKING]] as const) {
    if (!secret || !(process.env.OB1_AUTH_TIERS ?? "").split(",").some((t) => `mcp-${t.trim()}` === id)) continue;
    rows.push([`${id}'s credentials are answered there too, and not with the stable tier's secret`, (await question(JSON.stringify({ digests: [one] }), basic(id, secret))).status === 200 && (await question(JSON.stringify({ digests: [one] }), basic(id, mcpSecret))).status === 401]);
  }
  const none0 = await askEnded(mcpSecret, []);
  rows.push(["a question of no digest is answered with none", none0.status === 200 && none0.listed?.length === 0]);
  const byGetEnded = await raw("/ended-grants", { headers: { authorization: mcp } });
  rows.push(["the route by GET is 405, naming POST", byGetEnded.status === 405 && byGetEnded.allow === "POST"]);
  // Each with something of its own in it, which its refusal must not say back; a question of no body has nothing to say back.
  const many = made(257);
  const refusals: [string, string, string][] = [
    ["text that is not JSON", `digests ${one}`, one],
    ["no body", "", ""],
    ["a list, not an object", JSON.stringify([one]), one],
    ["no list at digests", JSON.stringify({ digests: one }), one],
    ["a digest cut short", JSON.stringify({ digests: [one, other.slice(1)] }), other.slice(1)],
    ["43 characters whose last is not one a digest ends in", JSON.stringify({ digests: [`${one.slice(0, 42)}B`] }), one.slice(0, 42)],
    ["257 digests", JSON.stringify({ digests: many }), many[0]],
    ["one digest 257 times", JSON.stringify({ digests: many.map(() => one) }), one],
  ];
  for (const [what, body, sent] of refusals) {
    const r = await question(body);
    rows.push([`a question of ${what} is 400${sent ? ", and says nothing of what it was sent" : ""}`, r.status === 400 && r.text.includes('"invalid_request"') && (!sent || !r.text.includes(sent))]);
  }
  rows.push(["256 digests are a question", (await askEnded(mcpSecret, made(256))).listed?.length === 256]);
  // A body of exactly the bound, 16 KiB, and one byte more: the member beside `digests` is not read, and pads it.
  const padded = (bytes: number) => JSON.stringify({ digests: [one], pad: "x".repeat(bytes - JSON.stringify({ digests: [one], pad: "" }).length) });
  rows.push(["a body of 16 KiB is read, and one a byte larger is 413", (await question(padded(16 * 1024))).status === 200 && (await question(padded(16 * 1024 + 1))).status === 413]);
  // A refused question is no failed authentication: more of them than the failure limit, and the address is still answered.
  const refusedOver = await Promise.all(Array.from({ length: 21 }, () => question("{")));
  rows.push(["21 refused questions, past the limit of 20 failures, are each 400, and the next question is answered", refusedOver.every((r) => r.status === 400) && (await askEnded(mcpSecret, [one])).status === 200]);

  const bad = rows.filter(([, ok]) => !ok).map(([name]) => name);
  if (bad.length) {
    console.error(`the admin listener: ${bad.join("; ")} — does not hold`);
    process.exit(1);
  }
  console.log(`the admin listener: ${rows.length} rules hold (${listed.body?.grants?.length} grant(s) listed)`);
} else if (process.argv.includes("--admin-lockout")) {
  const guiSecret = process.env.OB1_AUTH_SECRET_GUI ?? "";
  const mcpSecret = process.env.OB1_AUTH_SECRET_MCP ?? "";
  // The container's own address on its networks: a source no other mode uses, so its count starts at none.
  const own = Object.values((await import("node:os")).networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  if (!guiSecret || !mcpSecret || !own) {
    console.error(`--admin-lockout needs OB1_AUTH_SECRET_GUI and OB1_AUTH_SECRET_MCP in its environment and an address of its own (${own ?? "none found"})`);
    process.exit(2);
  }
  const answered = async (r: Response) => {
    await r.body?.cancel();
    return { status: r.status, retry: r.headers.get("retry-after") };
  };
  // Each request names another client address in X-Forwarded-For, which this listener does not read (no proxy stands in front of it): its count is by the socket's address, so these 20 are one address's.
  let forwarded = 0;
  const xff = () => ({ "x-forwarded-for": `203.0.113.${++forwarded}` });
  const at = (secret: string) => fetch(`http://${own}:3001/grants`, { headers: { authorization: `Basic ${btoa(`gui:${encodeURIComponent(secret)}`)}`, ...xff() } }).then(answered);
  // The MCP servers' route (SMD-4493): a credential refused there is one of the address's 20, and the address turned away is turned away there too.
  const atRoute = (secret: string) => fetch(`http://${own}:3001/ended-grants`, { method: "POST", headers: { authorization: `Basic ${btoa(`mcp:${encodeURIComponent(secret)}`)}`, ...xff() }, body: JSON.stringify({ digests: [] }) }).then(answered);
  const before = await atRoute(mcpSecret);
  const refused: number[] = [];
  for (let i = 0; i < 9; i++) refused.push((await at(`${guiSecret}-wrong-${i}`)).status, (await atRoute(`${mcpSecret}-wrong-${i}`)).status);
  // Each route by a method it does not take, with no credential: refused as any path is, 401 and counted, the route unread. It is 405 only once its path's credentials are given.
  refused.push((await fetch(`http://${own}:3001/ended-grants`, { headers: xff() }).then(answered)).status, (await fetch(`http://${own}:3001/grants`, { method: "POST", headers: xff() }).then(answered)).status);
  const past = await at(`${guiSecret}-wrong`);
  const right = await at(guiSecret);
  const rightAtRoute = await atRoute(mcpSecret);
  const holds = before.status === 200 && refused.every((c) => c === 401) && past.status === 429 && Number(past.retry) > 0 && Number(past.retry) <= 900 && right.status === 429 && rightAtRoute.status === 429;
  if (!holds) {
    console.error(`the admin listener's failure limit from ${own}: the MCP service's question before any failure answered ${before.status}; 20 refused, 9 wrong secrets of the GUI's on the page of grants, 9 of the MCP service's at its route and each route by another method with no credential, answered ${[...new Set(refused)].join("/")}, the 21st ${past.status} (Retry-After ${past.retry ?? "none"}), the GUI's right one after them ${right.status} and the MCP service's right one at its route ${rightAtRoute.status}: not 200, 401 x20, then 429 for the address on both, with a Retry-After of 1 to 900 s`);
    process.exit(1);
  }
  console.log(`the admin listener: 20 refused credentials 401, 9 of them the MCP service's wrong secrets at its route and 2 none at all on a route by another method, the 21st turned away (429, Retry-After ${past.retry} s), the GUI's own credentials from that address too, and the MCP service's own at its route`);
} else if (process.argv.includes("--end-grants")) {
  const password = process.env.OB1_AUTH_OPERATOR_PASSWORD ?? "";
  const origin = process.env.OB1_PUBLIC_ORIGIN ?? "";
  const guiSecret = process.env.OB1_AUTH_SECRET_GUI ?? "";
  const mcpSecret = process.env.OB1_AUTH_SECRET_MCP ?? "";
  if (!password || !origin || !guiSecret || !mcpSecret) {
    console.error("--end-grants needs OB1_AUTH_OPERATOR_PASSWORD (exec -e), and OB1_PUBLIC_ORIGIN, OB1_AUTH_SECRET_GUI and OB1_AUTH_SECRET_MCP in its environment");
    process.exit(2);
  }
  const fail = (why: string): never => {
    console.error(why);
    process.exit(1);
  };
  const redirect = "https://client.example/callback";
  const resource = `${origin}/mcp`;
  const reg = await fetch(`${BASE}/reg`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "ended-check", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = (await reg.json()) as { client_id?: string };
  if (reg.status !== 201 || !client_id) fail(`registration answered ${reg.status}`);
  const local = (href: string) => new URL(href.startsWith(origin) ? `http://127.0.0.1:3000${href.slice(origin.length)}` : href, BASE);
  const form = (path: string, body: Record<string, string>) =>
    fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...body, client_id: client_id! }) }).then(async (r) => ({ status: r.status, body: ((await r.json().catch(() => ({}))) ?? {}) as Record<string, string> }));
  /** One sign-in in a browser of its own (no cookie of another's), so on a grant of its own: its tokens, the code they came by, and the digest its access token names its grant by. */
  const signIn = async (what: string) => {
    const verifier = randomBytes(32).toString("base64url");
    // offline_access is honoured only with a consent asked for (OpenID Connect Core §11).
    const query = new URLSearchParams({
      client_id: client_id!,
      response_type: "code",
      redirect_uri: redirect,
      scope: "openid offline_access brain:read",
      prompt: "consent",
      state: "ended-check",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource,
    });
    const jar = new Map<string, string>();
    let url = new URL(`${BASE}/authorize?${query}`);
    let init: RequestInit = {};
    let code = "";
    for (let step = 0; step < 16 && !code; step++) {
      const r = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers as Record<string, string>), cookie: [...jar].map(([n, v]) => `${n}=${v}`).join("; ") } });
      for (const line of r.headers.getSetCookie()) {
        const pair = line.split(";")[0].trim();
        jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
      }
      if (r.status >= 300 && r.status < 400) {
        const location = r.headers.get("location") ?? "";
        if (location.startsWith(redirect)) {
          const back = new URL(location).searchParams;
          code = back.get("code") ?? fail(`the authorization request came back with no code: ${back.get("error")} ${back.get("error_description")}`);
          break;
        }
        url = local(location);
        init = {};
        continue;
      }
      const page = await r.text();
      const prompt = /data-prompt="([a-z]+)"/.exec(page)?.[1];
      const action = /<form method="post" action="([^"]+)"/.exec(page)?.[1];
      if (r.status !== 200 || (prompt !== "login" && prompt !== "consent") || !action) fail(`the sign-in stopped at ${url.pathname}: HTTP ${r.status} ${page.slice(0, 200).replace(/\s+/g, " ")}`);
      url = local(action!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))));
      init = { method: "POST", body: new URLSearchParams(prompt === "login" ? { password } : {}), headers: { origin, "content-type": "application/x-www-form-urlencoded" } };
    }
    if (!code) fail("the sign-in and consent gave no code in 16 steps");
    const redeem = () => form("/token", { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier, resource });
    const t = await redeem();
    if (t.status !== 200 || !t.body.access_token || !t.body.refresh_token) fail(`the code of the sign-in to end by ${what} answered ${t.status} ${t.body.error ?? ""}, ${t.body.refresh_token ? "with" : "without"} a refresh token`);
    const says = claimsOf(t.body.access_token);
    const digest = says?.ob1_grant;
    if (typeof digest !== "string" || !digest) fail(`the access token of the sign-in to end by ${what} names no grant`);
    // An access token lasts 600 s: what a sign-out's listing waits out.
    const { iat, exp } = says as { iat?: unknown; exp?: unknown };
    if (typeof iat !== "number" || typeof exp !== "number" || exp - iat !== 600) fail(`the access token of the sign-in to end by ${what} lasts ${typeof iat === "number" && typeof exp === "number" ? `${exp - iat} s` : "no time it says"}, not 600 s`);
    return { redeem, refresh: t.body.refresh_token, digest: digest as string };
  };
  const refreshed = (token: string) => form("/token", { grant_type: "refresh_token", refresh_token: token, resource });
  /** A refresh that must be refused as a grant's end refuses it. */
  const refused = async (token: string, what: string) => {
    const r = await refreshed(token);
    if (r.status !== 400 || r.body.error !== "invalid_grant") fail(`${what} answered ${r.status} ${r.body.error ?? ""}, not 400 invalid_grant`);
  };
  const byOperator = await signIn("the operator's revocation");
  const bySignOut = await signIn("its client's sign-out");
  const byCode = await signIn("its code used twice");
  const byRefresh = await signIn("a refresh token used twice");
  const grants = [["operator", byOperator], ["code-reuse", byCode], ["refresh-reuse", byRefresh], ["sign-out", bySignOut]] as const;
  const all = grants.map(([, g]) => g.digest);
  if (new Set(all).size !== 4) fail("four sign-ins, each in a browser of its own, did not make four grants");
  // The token to present again, spent now. Its 10 s of grace are waited out before any grant is ended, so each grant
  // is at least 11 s old at its end: an entry timed from the grant's making, not from its end, is out by as much.
  const rotated = await refreshed(byRefresh.refresh);
  if (rotated.status !== 200 || !rotated.body.refresh_token) fail(`the first refresh of the grant to end by reuse answered ${rotated.status} ${rotated.body.error ?? ""}`);
  const spentAt = Date.now();

  const store = sqliteAdapter(process.env.OB1_AUTH_DB?.trim() || DEFAULT_DB);
  try {
    const early = all.filter((d) => store.ended(d) !== null);
    if (early.length || store.listed(all).length) fail(`${early.length} of four live grants had an entry on the list of ended grants before any was ended, and ${store.listed(all).length} were listed`);
    // The route the MCP server is to ask says the same of them, asked as the MCP server asks it.
    const liveAsked = await askEnded(mcpSecret, all);
    if (liveAsked.listed?.join() !== "false,false,false,false") fail(`asked of four live grants, the admin listener's route of ended grants answered ${liveAsked.status}${liveAsked.listed ? ` and said ${liveAsked.listed.filter(Boolean).length} of them listed` : ", not each digest asked with a yes or no"}`);

    // Each grant's id is the page of grants', found by the digest its token named it by.
    const basic = `Basic ${btoa(`gui:${encodeURIComponent(guiSecret)}`)}`;
    const pageOfGrants = async () => {
      const page = await fetch("http://127.0.0.1:3001/grants", { headers: { authorization: basic } });
      const listing = (await page.json().catch(() => null)) as { grants?: { id?: string }[]; more?: boolean } | null;
      const ids = new Map((listing?.grants ?? []).flatMap((g) => (typeof g.id === "string" ? [[createHash("sha256").update(g.id).digest("base64url"), g.id] as const] : [])));
      return { status: page.status, more: listing?.more === true, ids };
    };
    const live = await pageOfGrants();
    const found = all.filter((d) => live.ids.has(d)).length;
    // A 429 is the listener's failure limit for this address, which --admin's refused probes count toward; `more` is a listing cut at its bound.
    if (live.status !== 200 || found !== 4) fail(`the page of grants answered ${live.status} and listed ${found} of the four grants whose ids' digests tokens just issued name${live.status === 429 ? " (the admin listener has turned this address away: too many failed authentications in its window, --admin's refused probes among them)" : live.more ? " (the listing was cut at its bound: the store holds more grants than one listing gives)" : ""}`);
    const idOf = (digest: string) => live.ids.get(digest)!;
    /** The whole seconds a request took, on this container's clock, which is the server's: its grant's end is one of them. */
    const during = async <T>(request: () => Promise<T>) => {
      const before = Math.floor(Date.now() / 1000);
      await request();
      return { before, after: Math.floor(Date.now() / 1000) };
    };
    /** A part of a second between two ends, so that the four do not all fall at one point of a second. */
    const apart = () => Bun.sleep(350);
    await Bun.sleep(Math.max(0, spentAt + 11_000 - Date.now()));
    const ends: Record<string, { before: number; after: number }> = {};
    ends.operator = await during(async () => {
      const revoke = await fetch(`http://127.0.0.1:3001/grants/${idOf(byOperator.digest)}/revoke`, { method: "POST", headers: { authorization: basic } });
      await revoke.body?.cancel();
      if (revoke.status !== 204) fail(`the operator's revocation answered ${revoke.status}, not 204`);
    });
    await apart();
    // The code used twice: redeemed once at the sign-in, and again here inside its minute.
    ends["code-reuse"] = await during(async () => {
      const twice = await byCode.redeem();
      if (twice.status !== 400 || twice.body.error !== "invalid_grant") fail(`a code redeemed a second time answered ${twice.status} ${twice.body.error ?? ""}, not 400 invalid_grant`);
    });
    await apart();
    // The refresh token used twice: presented again past its grace (10 s; store.ts), which ends the grant.
    ends["refresh-reuse"] = await during(() => refused(byRefresh.refresh, "a refresh token presented again past its grace"));
    await apart();
    // The client's sign-out: its refresh token revoked, as a public client revokes it.
    ends["sign-out"] = await during(async () => {
      const out = await form("/token/revocation", { token: bySignOut.refresh, token_type_hint: "refresh_token" });
      if (out.status !== 200) fail(`the sign-out's revocation answered ${out.status}, not 200`);
    });

    // Each end is real: the grant's row is gone from the page of grants, and with it every refresh of the grant.
    const after = await pageOfGrants();
    const left = all.filter((d) => after.ids.has(d)).length;
    if (after.status !== 200 || left) fail(`after the four ends the page of grants answered ${after.status} and still lists ${left} of the four grants`);

    const SAID: Record<string, string> = {
      operator: "revoked on the operator's page of grants",
      "sign-out": "ended by its client's sign-out",
      "code-reuse": "ended by the server: an authorization code of it was used twice",
      "refresh-reuse": "ended by the server: a refresh token of it was used twice",
    };
    const ended = grants.map(([way, g]) => {
      const row = store.ended(g.digest);
      if (!row) return fail(`the grant ended by ${way} has no entry on the list of ended grants under the digest its token named it by`);
      if (row.way !== way) fail(`the grant ended by ${way} is on the list as ended by ${row.way}`);
      // A sign-out is listed once the last token issued under it has lapsed, 600 s on; every other end at once.
      const wait = way === "sign-out" ? 600 : 0;
      if (row.listedFrom !== row.endedAt + wait) fail(`the grant ended by ${way} is listed from ${row.listedFrom - row.endedAt} s after its end, not ${wait}`);
      if (row.listedUntil !== row.listedFrom + 30 * 86_400) fail(`the grant ended by ${way} is listed for ${row.listedUntil - row.listedFrom} s, not 30 days`);
      const { before, after } = ends[way];
      if (row.endedAt < before || row.endedAt > after) fail(`the grant ended by ${way} is said to have ended ${row.endedAt < before ? `${before - row.endedAt} s before` : `${row.endedAt - after} s after`} the request that ended it`);
      const from = wait ? ` from ${new Date(row.listedFrom * 1000).toISOString()}` : "";
      // The server's line, whole from the grant's id on: `grant <id> of client "<client>" <the way's words>; …`.
      return { ...row, logged: `grant ${idOf(g.digest)} of client ${JSON.stringify(client_id)} ${SAID[way]}; listed as ended${from} (digest ${row.digest})` };
    });
    const listed = store.listed(all).sort().join();
    const want = [byOperator, byCode, byRefresh].map((g) => g.digest).sort().join();
    if (listed !== want) fail(`of the four ended grants the list answers ${listed.split(",").filter(Boolean).length} as listed${store.listed([bySignOut.digest]).length ? ", the signed-out one among them inside its 600 s" : ""}, not the three ended otherwise than by a sign-out`);
    // And the route says so: asked in the order operator, code, refresh, sign-out, with the sign-out's digest again first.
    const endedAsked = await askEnded(mcpSecret, [bySignOut.digest, ...all]);
    if (endedAsked.listed?.join() !== "false,true,true,true,false") fail(`asked of the four ended grants, the signed-out one first and last, the admin listener's route of ended grants answered ${endedAsked.status}${endedAsked.listed ? ` and said listed: ${endedAsked.listed.join()}, not the three ended otherwise than by a sign-out alone` : ", not each digest asked with a yes or no"}`);
    console.log(JSON.stringify({ client_id, ended }));
  } finally {
    store.close();
  }
} else if (process.argv.includes("--ended")) {
  const { ended } = JSON.parse(await Bun.stdin.text()) as { ended: { digest: string; way: string; endedAt: number; listedFrom: number; listedUntil: number; logged: string }[] };
  const mcpSecret = process.env.OB1_AUTH_SECRET_MCP ?? "";
  if (!mcpSecret) {
    console.error("--ended needs OB1_AUTH_SECRET_MCP in its environment");
    process.exit(2);
  }
  const store = sqliteAdapter(process.env.OB1_AUTH_DB?.trim() || DEFAULT_DB);
  try {
    // The list reads the clock itself: this side reads it before and after, and takes either second's answer.
    const asked = Math.floor(Date.now() / 1000);
    const listed = new Set(store.listed(ended.map((e) => e.digest)));
    const now = Math.floor(Date.now() / 1000);
    // The route the MCP server is to ask, asked of the same four after the restart, its clock read the same way.
    const route = await askEnded(mcpSecret, ended.map((e) => e.digest));
    const answered = Math.floor(Date.now() / 1000);
    const wrong: string[] = [];
    if (!route.listed) wrong.push(`the admin listener's route of ended grants answered ${route.status}, not each digest asked with a yes or no`);
    for (const [i, { logged: _, ...was }] of ended.entries()) {
      const row = store.ended(was.digest);
      if (JSON.stringify(row) !== JSON.stringify(was)) wrong.push(`the entry of the grant ended by ${was.way} is ${row ? "changed" : "gone"}`);
      const dueAt = (t: number) => t >= was.listedFrom && t < was.listedUntil;
      if (listed.has(was.digest) !== dueAt(asked) && listed.has(was.digest) !== dueAt(now)) wrong.push(`the grant ended by ${was.way} is ${dueAt(now) ? "not listed, though its time has come" : `listed ${was.listedFrom - now} s before its time`}`);
      if (route.listed && route.listed[i] !== dueAt(now) && route.listed[i] !== dueAt(answered)) wrong.push(`the route says the grant ended by ${was.way} is ${route.listed[i] ? `listed, ${was.listedFrom - answered} s before its time` : "not listed, though its time has come"}`);
    }
    if (ended.length !== 4 || wrong.length) {
      console.error(`the list of ended grants after the restart: ${wrong.join("; ") || `${ended.length} entries were handed in, not 4`}`);
      process.exit(1);
    }
    const pending = ended.filter((e) => now < e.listedFrom);
    console.log(`the list of ended grants: 4 entries as they were before the restart, ${listed.size} listed${pending.map((e) => `, the one ended by ${e.way} due in ${e.listedFrom - now} s`).join("")}; the admin listener's route says the same of each`);
  } finally {
    store.close();
  }
} else {
  console.error("usage: bun restart-check.ts --register | --read | --session-cookie | --tokens <scope> | --gui-refresh | --hold-grant | --refused | --admin | --admin-lockout | --end-grants | --ended");
  process.exit(2);
}
