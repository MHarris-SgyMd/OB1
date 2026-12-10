#!/usr/bin/env bun
/**
 * test-gmail.mjs — the Gmail reader gmail-smart-pull and email-history-import
 * share (SMD-4730), and its consent callback (SMD-3406), with no network: fetch
 * is stubbed, and the callback is a real listener on 127.0.0.1 and [::1].
 *
 * test-gmail-fixture.json holds synthetic Gmail messages and what each
 * recipe's own processEmail made of them on main before the reader was shared,
 * so cell 1 holds both recipes to that text byte for byte. One message,
 * "sent from my iphone", is re-recorded for SMD-4812's fix: cell 1 holds it to
 * the re-recording, and cell 9 holds the fix itself.
 *
 * Run: bun recipes/_shared/test-gmail.mjs
 */

import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createAssert } from "../../db/test-support.ts";
import {
  authorize, cleanMessageBody, gmailFetch, listenForAuthCode, listMessages, loadToken, refreshAccessToken, saveToken, stripQuotedReplies, stripSignature,
} from "./gmail.mjs";
import { processEmail as smartPullProcess } from "../gmail-smart-pull/scripts/pull-gmail.mjs";
import { processEmail as historyProcess } from "../email-history-import/pull-gmail.ts";

const { assert, skip, report } = createAssert();
const HERE = import.meta.dir;
const REPO = join(HERE, "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "test-gmail-"));
const CREDS = { client_id: "stub-id.apps.example", client_secret: "stub-secret" };

/** Run fn with fetch answering `reply(url, init)`; the requests it saw are returned with fn's result or error. */
async function withFetch(reply, fn) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return reply(String(url), init);
  };
  try {
    return { calls, value: await fn() };
  } catch (error) {
    return { calls, error };
  } finally {
    globalThis.fetch = real;
  }
}

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...headers } });
const html502 = () =>
  new Response("<html><body><h1>502 Bad Gateway</h1></body></html>", { status: 502, statusText: "Bad Gateway", headers: { "Content-Type": "text/html" } });

/** A GET over node:http (not fetch, which a cell may have stubbed): { status, body }, or { error } with its code. */
function httpGet(host, port, path) {
  return new Promise((resolve) => {
    const req = request({ host, port, path, method: "GET", agent: false }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", (err) => resolve({ error: err.code || err.message }));
    req.setTimeout(3000, () => req.destroy(Object.assign(new Error("no reply in 3 s"), { code: "TIMEOUT" })));
    req.end();
  });
}

/** The status code a raw HTTP request (any request target) gets, the connection's error, or "no reply" after three seconds. */
function rawStatus(host, port, text) {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); resolve("no reply"); }, 3000);
    sock.on("data", (d) => {
      buf += d;
      const m = buf.match(/^HTTP\/1\.[01] (\d{3})/);
      if (m) { clearTimeout(timer); sock.destroy(); resolve(Number(m[1])); }
    });
    sock.once("error", (err) => { clearTimeout(timer); resolve(err.code); });
    sock.once("connect", () => sock.write(text));
  });
}

/**
 * What a TCP connection to host:port gets: "connected", the error's code, or
 * "no answer" after two seconds (a firewall may drop a SYN to a port nothing
 * listens on there, rather than refuse it).
 */
function reach(host, port) {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const timer = setTimeout(() => { sock.destroy(); resolve("no answer"); }, 2000);
    sock.once("connect", () => { clearTimeout(timer); sock.destroy(); resolve("connected"); });
    sock.once("error", (err) => { clearTimeout(timer); resolve(err.code || "error"); });
  });
}

/**
 * A port nothing listens on just now, at 127.0.0.1 or [::1]: the module's own
 * listen at port 0, which picks again while [::1] is held, then closed.
 */
async function freePort() {
  const held = listenForAuthCode({ port: 0, state: "free-port-probe" });
  const port = await held.listening;
  held.close();
  return port;
}

/** The settled outcome if the promise settles within 50 ms, else "pending". */
async function settled(promise) {
  const PENDING = Symbol("pending");
  const got = await Promise.race([
    promise.then((v) => ({ value: v }), (e) => ({ error: e })),
    new Promise((r) => setTimeout(() => r(PENDING), 50)),
  ]);
  return got === PENDING ? "pending" : got;
}

/** The promise's outcome as { value } or { error }, or { timedOut: true } after ms, so a cell that never settles fails rather than hangs. */
function within(promise, ms = 5000) {
  return Promise.race([
    promise.then((value) => ({ value }), (error) => ({ error })),
    new Promise((r) => setTimeout(() => r({ timedOut: true }), ms)),
  ]);
}

const fixture = JSON.parse(readFileSync(join(HERE, "test-gmail-fixture.json"), "utf8"));

console.log("\n[1] both recipes make of each message exactly what their own copies made on main (the iPhone footer's message as SMD-4812 re-recorded it)");
{
  const labelMap = new Map([["Label_7", "Projects/Alpha"], ["SENT", "SENT"]]);
  let smartSame = 0;
  let historySame = 0;
  const differ = [];
  for (const { name, message, smartPull, historyImport } of fixture.messages) {
    if (JSON.stringify(smartPullProcess(message, labelMap)) === JSON.stringify(smartPull)) smartSame++;
    else differ.push(`smartPull: ${name}`);
    if (JSON.stringify(historyProcess(message) ?? null) === JSON.stringify(historyImport)) historySame++;
    else differ.push(`historyImport: ${name}`);
  }
  const n = fixture.messages.length;
  assert(n >= 30 && smartSame === n, `gmail-smart-pull: ${smartSame}/${n} messages identical${differ.length ? ` (differ: ${differ.join("; ")})` : ""}`);
  assert(historySame === n, `email-history-import: ${historySame}/${n} messages identical`);
  const reasons = new Set(fixture.messages.map((m) => m.smartPull.ok ? "ok" : m.smartPull.reason));
  assert(["ok", "empty_body", "auto_generated", "empty_after_strip", "too_short"].every((r) => reasons.has(r)), "the fixture reaches every outcome the cleaner has");
  const broken = fixture.messages.find((m) => m.name === "malformed utf-8 bytes");
  assert(broken.smartPull.ok && broken.smartPull.email.body.includes("�"), "malformed UTF-8 decodes to replacement characters, as both copies did");
  const viaShared = cleanMessageBody(broken.message);
  assert(viaShared.ok && viaShared.body === broken.historyImport.body, "the shared cleaner's body is the recipes' body");
}

console.log("\n[2] a token refresh checks the status before it parses the reply");
{
  const tokenPath = join(scratch, "refresh", "token.json");
  const stale = { access_token: "old", refresh_token: "keep-me", token_type: "Bearer", expiry_date: 1 };
  const bad = await withFetch(() => html502(), () => refreshAccessToken(CREDS, stale, tokenPath));
  assert(bad.error && /^Token refresh failed: HTTP 502 Bad Gateway — <html>/.test(bad.error.message), `a 502 with an HTML page is an HTTP-status error, not a JSON one (got: ${bad.error?.message})`);
  assert(!existsSync(tokenPath), "and no token is written");
  const form = new URLSearchParams(bad.calls[0]?.init.body);
  assert(bad.calls.length === 1 && bad.calls[0].url === "https://oauth2.googleapis.com/token" && form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "keep-me", "it posts the refresh token to Google's token endpoint");

  const revoked = await withFetch(() => json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400), () => refreshAccessToken(CREDS, stale, tokenPath));
  assert(revoked.error?.message === "Token refresh failed: invalid_grant — Token has been expired or revoked. (HTTP 400)", `a revoked refresh token, Google's 400 with JSON, gives its error and description (got: ${revoked.error?.message})`);
  const bare = await withFetch(() => json({ error: "invalid_client" }, 401), () => refreshAccessToken(CREDS, stale, tokenPath));
  assert(bare.error?.message === "Token refresh failed: invalid_client (HTTP 401)", "an error with no description gives its code");
  const envelope = await withFetch(() => json({ error: { code: 503, message: "The service is currently unavailable." } }, 503), () => refreshAccessToken(CREDS, stale, tokenPath));
  assert(/^Token refresh failed: HTTP 503 .* — \{"error":\{"code":503,/.test(envelope.error?.message ?? ""), `a JSON reply whose error is an object, not OAuth's string, gives the status and body (got: ${envelope.error?.message})`);
  const denied = await withFetch(() => json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), () => refreshAccessToken(CREDS, stale, tokenPath));
  assert(denied.error?.message === "Token refresh failed: invalid_grant — Token has been expired or revoked.", "a 200 carrying an OAuth error gives it too");

  // The default umask, so the owner-only row reads the save's own mode, not a
  // strict umask's (and before loadToken, which tightens a loose file).
  const umask = process.umask(0o022);
  const ok = await withFetch(() => json({ access_token: "fresh", expires_in: 3600, token_type: "Bearer" }), () => refreshAccessToken(CREDS, stale, tokenPath));
  const savedMode = statSync(tokenPath).mode & 0o777;
  const saved = loadToken(tokenPath);
  assert(ok.value?.access_token === "fresh" && saved?.refresh_token === "keep-me" && saved.expiry_date > Date.now(), "a refresh saves the new access token and keeps the refresh token");
  if (process.platform !== "win32") {
    assert(savedMode === 0o600, `the token file is owner-only (mode ${savedMode.toString(8)})`);
    writeFileSync(tokenPath, JSON.stringify(saved), { mode: 0o644 });
    chmodSync(tokenPath, 0o644);
    const reread = loadToken(tokenPath);
    assert(reread?.refresh_token === "keep-me" && (statSync(tokenPath).mode & 0o777) === 0o600, "a token file others can read, as email-history-import's own copy wrote it, is made owner-only when read");
    const planted = join(scratch, "planted");
    const tmpName = `${tokenPath}.${process.pid}.tmp`;
    symlinkSync(planted, tmpName);
    saveToken(tokenPath, { ...saved, access_token: "after-plant" });
    assert(!existsSync(planted) && !lstatSync(tokenPath).isSymbolicLink() && loadToken(tokenPath)?.access_token === "after-plant" && (statSync(tokenPath).mode & 0o777) === 0o600, "a symlink planted at the tmp file's name gets no token: the save makes its file afresh");
  } else {
    skip("the token file's mode", "Windows has no POSIX modes");
  }
  process.umask(umask);
  writeFileSync(tokenPath, "{not json");
  assert(loadToken(tokenPath) === null && loadToken(join(scratch, "absent.json")) === null, "a corrupt or missing token file reads as none");
}

console.log("\n[3] the consent callback: loopback only, and only the request carrying the state ends the wait (SMD-3406)");
{
  const state = "a".repeat(32);
  const cb = listenForAuthCode({ port: 0, state });
  const port = await cb.listening;
  // The control: a listener on every address, which the same probe reaches
  // at this machine's own non-loopback address. Without it, "no connection"
  // could be the network's doing rather than the bind's.
  const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal);
  const control = createServer();
  await new Promise((r) => control.listen(0, "0.0.0.0", r));
  const controlReached = lan ? await reach(lan.address, control.address().port) : null;
  control.close();
  if (controlReached === "connected") {
    const got = await reach(lan.address, port);
    assert(got !== "connected", `a connection to this machine's ${lan.address} gets none (${got}), where a listener on every address took one`);
  } else {
    skip("a connection to a non-loopback address gets none", lan ? `the control listener on every address was not reached there either (${controlReached})` : "this machine has no non-loopback IPv4 address");
  }
  const noState = await httpGet("127.0.0.1", port, "/callback?code=attacker-code");
  const wrongState = await httpGet("127.0.0.1", port, `/callback?code=attacker-code&state=${"b".repeat(32)}`);
  const shortState = await httpGet("127.0.0.1", port, "/callback?code=attacker-code&state=a");
  const errorNoState = await httpGet("127.0.0.1", port, "/callback?error=access_denied");
  const wrongPath = await httpGet("127.0.0.1", port, `/elsewhere?code=attacker-code&state=${state}`);
  const noCode = await httpGet("127.0.0.1", port, `/callback?state=${state}`);
  assert([noState, wrongState, shortState, errorNoState, wrongPath].every((r) => r.status === 400), "a code with no state, a wrong or short one, an error without it, or another path: each a 400");
  assert(noCode.status === 400, "so is the right state with neither a code nor an error");
  const malformed = await rawStatus("127.0.0.1", port, "GET http://a:99999/ HTTP/1.1\r\nHost: x\r\n\r\n");
  assert(malformed === 400, `a request target that does not parse gets a 400 too (got ${malformed})`);
  // Past the 200 ms a completed callback waits before it closes, so a refusal
  // that closed the listener or ended the wait late would show here.
  await new Promise((r) => setTimeout(r, 500));
  assert(await settled(cb.code) === "pending" && await reach("127.0.0.1", port) === "connected", "none of them ends the wait, and the callback still listens");
  const right = await httpGet("127.0.0.1", port, `/callback?code=real-code&state=${state}`);
  const got = await settled(cb.code);
  assert(right.status === 200 && got.value === "real-code", "the redirect with the right state completes with its code");

  // [::1]: the redirect names localhost, which a browser may try at [::1]
  // first, so the callback holds it too, under the same rule, and a process
  // already holding it there makes the listen fail rather than wait.
  // Whether this machine has an IPv6 loopback at all: a probe listener of the
  // suite's own, so a callback that never bound [::1] can't pass for a host
  // without one.
  const probe6 = createServer();
  const has6 = await new Promise((r) => { probe6.once("error", (e) => r(e.code)); probe6.listen(0, "::1", () => r("bound")); });
  await new Promise((r) => probe6.close(() => r()));
  const cb6 = listenForAuthCode({ port: 0, state });
  const port6 = await cb6.listening;
  if (has6 !== "bound") {
    skip("the callback answers at [::1] too", `this machine has no IPv6 loopback (${has6})`);
    cb6.close();
  } else {
    const v6Refused = await httpGet("::1", port6, "/callback?code=attacker-code");
    const v6Right = await httpGet("::1", port6, `/callback?code=v6-code&state=${state}`);
    const got6 = await settled(cb6.code);
    assert(v6Refused.status === 400 && v6Right.status === 200 && got6.value === "v6-code", "at [::1] the callback answers too: no state is a 400, the right state completes");
    await new Promise((r) => setTimeout(r, 400));
    const after = [await reach("127.0.0.1", port6), await reach("::1", port6)];
    assert(after.every((a) => a !== "connected"), `once it completes, both listeners close (127.0.0.1: ${after[0]}, [::1]: ${after[1]})`);
    const squatPort = await freePort();
    const squatter = createServer();
    const squatted = await new Promise((r) => { squatter.once("error", (e) => r(e.code)); squatter.listen(squatPort, "::1", () => r("bound")); });
    const taken = listenForAuthCode({ port: squatPort, state });
    const failed = await taken.listening.then(() => null, (e) => e);
    squatter.close();
    assert(squatted === "bound" && failed?.code === "EADDRINUSE" && await reach("127.0.0.1", squatPort) !== "connected", "with [::1] at the port held by another process, the listen fails, and frees 127.0.0.1 again");
  }

  // A host with no IPv6 loopback: `::2`, an address no host holds, stands in
  // for [::1]. Bun's node:http reports a missing address as EADDRINUSE, like a
  // held port, so the module asks node:net first; here it must listen on
  // 127.0.0.1 alone rather than fail.
  const no6 = listenForAuthCode({ port: 0, state, loopback6: "::2" });
  const no6Port = (await within(no6.listening)).value;
  const no6Done = no6Port ? await httpGet("127.0.0.1", no6Port, `/callback?code=v4-code&state=${state}`) : null;
  const no6Got = await settled(no6.code);
  assert(no6Port && no6Done?.status === 200 && no6Got.value === "v4-code", "with no IPv6 loopback, the callback listens on 127.0.0.1 alone and completes there");

  const cb2 = listenForAuthCode({ port: 0, state });
  const port2 = await cb2.listening;
  const denied = await httpGet("127.0.0.1", port2, `/callback?error=access_denied&state=${state}`);
  const got2 = await settled(cb2.code);
  assert(denied.status === 400 && got2.error?.message === "OAuth error: access_denied", "Google's error, with the state, ends the wait with that error");

  const holder = listenForAuthCode({ port: 0, state });
  const heldPort = await holder.listening;
  const clash = listenForAuthCode({ port: heldPort, state });
  const clashed = await clash.listening.then(() => null, (e) => e);
  assert(clashed?.code === "EADDRINUSE", "a port already held fails the listen");
  holder.close();
}

console.log("\n[4] authorize: the cached token, its refresh, and the consent flow end to end");
{
  const dir = join(scratch, "authorize");
  mkdirSync(dir);
  const tokenPath = join(dir, "token.json");
  saveToken(tokenPath, { access_token: "cached", refresh_token: "r", token_type: "Bearer", expiry_date: Date.now() + 3_600_000 });
  const cached = await withFetch(() => { throw new Error("no request expected"); }, () => authorize(CREDS, { tokenPath }));
  assert(cached.value === "cached" && cached.calls.length === 0, "a token with more than a minute left is used as it is");

  saveToken(tokenPath, { access_token: "old", refresh_token: "r", token_type: "Bearer", expiry_date: Date.now() + 30_000 });
  const refreshed = await withFetch(() => json({ access_token: "renewed", expires_in: 3600, token_type: "Bearer" }), () => authorize(CREDS, { tokenPath }));
  assert(refreshed.value === "renewed" && loadToken(tokenPath).access_token === "renewed", "one with less is refreshed, and the refresh saved");

  /** Start the consent flow against `reply`; resolves to { consentUrl, flow, failed } once the URL is handed out, `failed` saying why when it isn't. */
  const startConsent = async (reply, callbackPort, extra = {}) => {
    let opened;
    const urlHandedOut = new Promise((r) => { opened = r; });
    const flow = withFetch(reply, () => authorize(CREDS, { tokenPath, callbackPort, openUrl: (u) => opened(new URL(u)), ...extra }));
    const got = await within(Promise.race([urlHandedOut, flow.then(() => { throw new Error("the flow ended before handing out a URL"); })]));
    return { consentUrl: got.value, flow, failed: got.error?.message ?? (got.timedOut ? "no consent URL in 5 s" : null) };
  };

  rmSync(tokenPath);
  const callbackPort = await freePort();
  const first = await startConsent(() => json({ access_token: "first", refresh_token: "granted", expires_in: 3600, token_type: "Bearer" }), callbackPort, { loginHint: "someone@example.com" });
  const consentUrl = first.consentUrl ?? new URL("http://consent.invalid/");
  const state = consentUrl.searchParams.get("state");
  assert(!first.failed && /^[0-9a-f]{32}$/.test(state ?? ""), `the consent URL carries a random state${first.failed ? ` (${first.failed})` : ""}`);
  // The redirect Google is told: localhost, this port, /callback. Compared by
  // its parts — it is a string handed to Google, not a URL this suite dials.
  const isRedirect = (s) => {
    try { const u = new URL(s); return u.protocol === "http:" && u.hostname === "localhost" && u.port === String(callbackPort) && u.pathname === "/callback" && !u.search; } catch { return false; }
  };
  assert(isRedirect(consentUrl.searchParams.get("redirect_uri")) && consentUrl.searchParams.get("scope") === "https://www.googleapis.com/auth/gmail.readonly" && consentUrl.searchParams.get("login_hint") === "someone@example.com", "and the localhost redirect, the read-only scope and the login hint");
  const forged = await httpGet("127.0.0.1", callbackPort, "/callback?code=forged");
  const done = await httpGet("127.0.0.1", callbackPort, `/callback?code=granted-code&state=${state}`);
  const result = (await within(first.flow)).value ?? { calls: [] };
  const exchange = new URLSearchParams(result.calls[0]?.init.body);
  assert(forged.status === 400 && done.status === 200 && result.value === "first", "a forged callback is refused, and the real one completes the flow");
  assert(result.calls.length === 1 && exchange.get("code") === "granted-code" && exchange.get("grant_type") === "authorization_code" && isRedirect(exchange.get("redirect_uri")), "only the real code is exchanged");
  assert(loadToken(tokenPath)?.refresh_token === "granted", "and the new token is saved");

  rmSync(tokenPath, { force: true });
  const port502 = await freePort();
  const second = await startConsent(() => html502(), port502);
  await httpGet("127.0.0.1", port502, `/callback?code=c&state=${second.consentUrl?.searchParams.get("state")}`);
  const failed = (await within(second.flow)).value;
  assert(/^Token exchange failed: HTTP 502 Bad Gateway/.test(failed?.error?.message ?? "") && !existsSync(tokenPath), "a 502 on the code exchange is an HTTP-status error, and nothing is saved");
}

console.log("\n[5] gmailFetch retries what Google says to retry, and only that");
{
  const noSleep = () => { const waits = []; return { waits, sleep: async (ms) => { waits.push(ms); } }; };
  const replies = (list) => { let i = 0; return () => { const r = list[i++]; if (r instanceof Error) throw r; return r; }; };
  {
    const s = noSleep();
    const r = await withFetch(replies([json({}, 503), json({}, 429, { "Retry-After": "7" }), json({ ok: 1 })]), () => gmailFetch("tok", "/labels", { sleep: s.sleep }));
    assert(r.value?.ok === 1 && r.calls.length === 3, "a 503 then a 429 then a 200: three tries, and the 200's body");
    assert(s.waits.length === 2 && s.waits[0] >= 2000 && s.waits[0] < 2500 && s.waits[1] === 7000, `backoff with jitter first, then Retry-After's seconds (waited ${s.waits.join(", ")})`);
    assert(r.calls[0].url === "https://gmail.googleapis.com/gmail/v1/users/me/labels" && r.calls[0].init.headers.Authorization === "Bearer tok", "the first try sends the bearer token to the Gmail API");
  }
  {
    const s = noSleep();
    const r = await withFetch(replies([json({}, 429, { "Retry-After": "600" }), json({ ok: 1 })]), () => gmailFetch("tok", "/x", { sleep: s.sleep }));
    assert(r.value?.ok === 1 && s.waits[0] === 60_000, "a Retry-After past a minute waits a minute");
  }
  {
    const s = noSleep();
    const r = await withFetch(replies([new Response("x".repeat(2000), { status: 404 })]), () => gmailFetch("tok", "/messages/gone", { sleep: s.sleep }));
    assert(r.calls.length === 1 && s.waits.length === 0 && r.error?.message === `Gmail API error 404: ${"x".repeat(500)}`, "a 404 is not retried, and its error carries 500 characters of the reply");
  }
  {
    const s = noSleep();
    const r = await withFetch(replies([new TypeError("socket hang up"), json({ ok: 1 })]), () => gmailFetch("tok", "/x", { sleep: s.sleep }));
    assert(r.value?.ok === 1 && s.waits.length === 1, "a network failure is retried");
  }
  {
    const s = noSleep();
    const r = await withFetch(() => json({}, 500), () => gmailFetch("tok", "/x", { sleep: s.sleep, maxRetries: 2 }));
    assert(r.calls.length === 3 && r.error?.message.startsWith("Gmail API error 500"), "retries run out: the last status is the error");
    const n = await withFetch(() => { throw new TypeError("ECONNRESET"); }, () => gmailFetch("tok", "/x", { sleep: s.sleep, maxRetries: 1 }));
    assert(n.error?.message === "Gmail API network error after 2 attempts: ECONNRESET", "and a network failure says how many attempts it made");
  }
}

console.log("\n[6] listing pages through each label, and counts each message once");
{
  const byLabel = { SENT: ["m1", "m2", "m3"], "My Label": ["m3", "m4"] };
  const r = await withFetch((url) => {
    const u = new URL(url);
    const ids = byLabel[u.searchParams.get("labelIds")];
    const start = Number(u.searchParams.get("pageToken") || 0);
    const page = ids.slice(start, start + 2);
    return json({ messages: page.map((id) => ({ id, threadId: "t" })), ...(start + 2 < ids.length ? { nextPageToken: String(start + 2) } : {}) });
  }, () => listMessages("tok", ["SENT", "My Label"], "after:2026/01/01", 10));
  assert(JSON.stringify(r.value?.map((m) => m.id)) === JSON.stringify(["m1", "m2", "m3", "m4"]), "m3, in both labels, is listed once");
  assert(r.calls.length === 3 && r.calls.some((c) => c.url.includes("labelIds=My%20Label")) && r.calls.some((c) => c.url.includes("&pageToken=2")) && r.calls[0].url.includes("&q=after%3A2026%2F01%2F01"), "label, query and page token are encoded into the path");
  const across = await withFetch((url) => {
    const ids = byLabel[new URL(url).searchParams.get("labelIds")];
    return json({ messages: ids.map((id) => ({ id, threadId: "t" })) });
  }, () => listMessages("tok", ["SENT", "My Label"], "", 3));
  assert(JSON.stringify(across.value?.map((m) => m.id)) === JSON.stringify(["m1", "m2", "m3"]), "the limit holds across labels, not per label");
  const capped = await withFetch(() => json({ messages: byLabel.SENT.map((id) => ({ id })) }), () => listMessages("tok", ["SENT"], "", 2));
  assert(capped.value?.length === 2 && capped.calls[0].url.includes("maxResults=2"), "the limit caps the request and the result");
}

console.log("\n[7] email-history-import reads either credentials.json shape, and still runs as the entry script");
{
  // A copy of the recipe beside a copy of gmail.mjs, so its credentials.json
  // and token.json (read from the script's own folder) stay out of the checkout.
  const tree = join(scratch, "tree");
  mkdirSync(join(tree, "_shared"), { recursive: true });
  mkdirSync(join(tree, "email-history-import"));
  copyFileSync(join(HERE, "gmail.mjs"), join(tree, "_shared", "gmail.mjs"));
  const script = join(tree, "email-history-import", "pull-gmail.ts");
  copyFileSync(join(REPO, "recipes", "email-history-import", "pull-gmail.ts"), script);
  const preload = join(tree, "stub.mjs");
  writeFileSync(preload, `globalThis.fetch = async (u) => {
  if (String(u).endsWith("/labels")) return new Response(JSON.stringify({ labels: [{ id: "Label_7", name: "Projects/Alpha", type: "user" }] }));
  throw new Error("unexpected " + u);
};\n`);
  writeFileSync(join(tree, "email-history-import", "token.json"), JSON.stringify({ access_token: "a", refresh_token: "r", token_type: "Bearer", expiry_date: Date.now() + 3_600_000 }));
  const run = () => {
    const p = Bun.spawnSync(["bun", "--preload", preload, script, "--list-labels"], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
  };
  const credsFile = join(tree, "email-history-import", "credentials.json");
  writeFileSync(credsFile, JSON.stringify({ installed: { ...CREDS, redirect_uris: ["http://localhost"] } }));
  const installed = run();
  writeFileSync(credsFile, JSON.stringify(CREDS));
  const topLevel = run();
  writeFileSync(credsFile, JSON.stringify({ web: CREDS }));
  const neither = run();
  writeFileSync(credsFile, "null");
  const nullFile = run();
  rmSync(credsFile);
  const missing = run();
  assert(installed.code === 0 && installed.out.includes("Projects/Alpha"), "a Desktop-app download (the client under `installed`) lists the labels");
  assert(topLevel.code === 0 && topLevel.out.includes("Projects/Alpha"), "so does a file with the client at its top level");
  assert(neither.code === 1 && neither.out.includes("has no client_id and client_secret") && nullFile.code === 1 && nullFile.out.includes("has no client_id and client_secret"), "a file with neither, or holding `null`, says so, rather than sending an empty client id or crashing");
  assert(missing.code === 1 && missing.out.includes("No credentials.json found"), "with no file, the script runs and gives its setup steps (importing it, above, ran nothing)");
}

console.log("\n[8] one copy: the Gmail reader is defined once under recipes/");
{
  // htmlToText is left out: google-activity-import has its own, a different
  // function for a different source.
  const names = ["stripQuotedReplies", "stripSignature", "isAutoGenerated", "extractTextFromParts", "decodeBase64Url", "gmailFetch", "refreshAccessToken", "listMessagesForLabel"];
  const found = Object.fromEntries(names.map((n) => [n, []]));
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); continue; }
      if (!/\.(m?[jt]s)$/.test(e.name)) continue;
      const text = readFileSync(p, "utf8");
      for (const n of names) if (new RegExp(`function ${n}\\b`).test(text)) found[n].push(p.slice(REPO.length + 1));
    }
  };
  walk(join(REPO, "recipes"));
  const extra = names.filter((n) => found[n].length !== 1 || found[n][0] !== "recipes/_shared/gmail.mjs");
  assert(extra.length === 0, `each is defined in recipes/_shared/gmail.mjs alone${extra.length ? ` (not: ${extra.map((n) => `${n} in ${found[n].join(", ")}`).join("; ")})` : ""}`);
}

console.log("\n[9] a phone's footer ends the email at its own line, and the lines above it stay (SMD-4812)");
{
  /** A one-part text/plain message with this body. */
  const plainMessage = (text) => ({
    id: "m-footer", threadId: "t-footer", labelIds: ["SENT"], internalDate: "1767225600000",
    payload: {
      mimeType: "text/plain",
      headers: [{ name: "From", value: "Alice Example <alice@example.com>" }, { name: "Subject", value: "Thursday" }],
      body: { data: Buffer.from(text).toString("base64url") },
    },
  });
  const short = "Can we move the review to Thursday afternoon instead?";
  const shortCleaned = cleanMessageBody(plainMessage(`${short}\n\nSent from my iPhone\n`));
  assert(stripSignature(`${short}\n\nSent from my iPhone\n`) === short, "a one-line email above the footer keeps its line");
  assert(!shortCleaned.ok && shortCleaned.reason === "too_short" && shortCleaned.wordCount === 9, `with nine words it is then too short, not empty after the cut (got ${JSON.stringify(shortCleaned)})`);
  const ten = "Can we move the quarterly review to Thursday afternoon instead?";
  const tenCleaned = cleanMessageBody(plainMessage(`${ten}\n\nSent from my iPhone`));
  assert(tenCleaned.ok && tenCleaned.body === ten && tenCleaned.wordCount === 10, "with ten words it is kept, its footer gone");

  const twelve = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the email.`).join("\n");
  const footers = ["Sent from my iPhone", "Sent from my iPad", "SENT FROM MY IPHONE", "  sent from my iPad  ", "Sent from my iPhone 15 Pro"];
  const kept = footers.filter((f) => stripSignature(`${twelve}\n\n${f}\n`) === twelve);
  assert(kept.length === footers.length, `twelve lines above the footer all stay, the footer gone, for ${footers.map((f) => JSON.stringify(f)).join(", ")} (kept ${kept.length})`);
  assert(stripSignature(`${twelve}\n\nSent from my iPhone\nGet the app: example.com/app`) === twelve, "what follows the footer goes with it");

  const midLine = `${twelve}\nI sent from my iPhone the photos you asked for.`;
  assert(stripSignature(midLine) === midLine, "a line that mentions the phone but doesn't start with the footer cuts nothing");
  assert(stripSignature(`${twelve}\n\nThanks,\nAlice`) === `${twelve}\n\nThanks,` && stripSignature(`${twelve}\nSent from Outlook for iOS\nmore`) === `${twelve}\nSent from Outlook for iOS`, "sign-off lines, another \"Sent from\" among them, are still kept and end the email");
  assert(stripSignature(`${twelve}\n-- \nAlice`) === twelve, "and a -- signature is still cut");
}

console.log("\n[10] a sign-off is a whole line, and a wrapped attribution is cut with its quote (SMD-4838)");
{
  const fiveLines = (x) => ["Hi team,", "Quick update on the launch.", x, "The rollback plan is in the doc.", "Next review is Friday."].join("\n");
  const sentences = ["Thanks to Bob we shipped the release on time.", "Best of all, the rollback plan works.", "Cheerson is the vendor we picked.", "Regardless of the delay, the demo is Friday.", "Thanks, Alice", "The rollback plan works, thanks!",
    `${String.fromCharCode(0x17f)}incerely,`, `than${String.fromCharCode(0x212a)}s,`, "Thank you,", "Kind regards,"];
  const cut = sentences.filter((x) => stripSignature(fiveLines(x)) !== fiveLines(x));
  assert(cut.length === 0, `a sentence that starts or ends with a closing word, one spelled with a look-alike letter, or a closing the old rule never took, cuts nothing (cut: ${cut.map((x) => JSON.stringify(x)).join(", ") || "none"})`);
  const signOffs = ["Thanks,", "Thanks!", "Best regards,", "Cheers", "Sincerely,", "Sent from Outlook for iOS", "THANKS AGAIN!", "  best wishes  ", "Thanks so much.", "Regards", "Best",
    "Thanks in advance,", "Thanks and regards,", "Thanks & Regards,", "Sincerely yours,", "Thanks :)", "Thanks!!", "Best  regards", "Thanks\tall,", `Thanks!${String.fromCharCode(0x200b)}`, "Thanks…", "Regards ,", `Thanks ${String.fromCodePoint(0x1f64f)}`,
    "Thanks everyone,", "Thanks very much,", "Thanks a lot!", "Thanks and best regards,", "Thanks so  much", "Thanks team,", "Thanks guys!", "Thanks folks", "Thanks much,", `Thanks ${String.fromCodePoint(0x2764, 0xfe0f)}`, `Thanks ${String.fromCodePoint(0x1f44d, 0x1f3fd)}`, "sent from Outlook for iOS"];
  const ended = signOffs.filter((x) => stripSignature(`Hi team,\nThe demo is Friday.\n${x}\nAlice\nAcme Corp`) === `Hi team,\nThe demo is Friday.\n${x}`.trimEnd());
  assert(ended.length === signOffs.length, `a sign-off line is kept and ends the email, for ${signOffs.map((x) => JSON.stringify(x)).join(", ")} (ended ${ended.length})`);

  const body = "We agreed to move the review to Thursday.";
  const wrapped = (eol) => [body, "", "On Tue, Jan 6, 2026 at 11:15 AM Robert Example", "<bob@example.org> wrote:", "> quoted"].join(eol);
  assert(stripQuotedReplies(wrapped("\n")) === body && stripQuotedReplies(wrapped("\r\n")) === body, "an attribution wrapped onto two lines goes with the quote below it, with LF or CRLF line ends");
  assert(stripQuotedReplies([body, "ON TUE, JAN 6, 2026 AT 11:15 AM ROBERT", "EXAMPLE", "<BOB@EXAMPLE.ORG>", "WROTE:", "> quoted"].join("\n")) === body, "one wrapped onto four lines, in capitals, goes too");
  const forms = [
    ["On Tuesday, Robert Example", "<bob@x.org> wrote:"],
    ["On Tue, Jan 6, 2026 at 11:15 AM Robert Example", "<bob@example.org<mailto:bob@example.org>> wrote:"],
    ["On Tue, Jan 6, 2026 at 11:15 AM", "Onboarding Team <onboarding@example.org> wrote:"],
    ["On Tue, Jan 6, 2026 at 11:15 a.m.", "Robert Example <bob@example.org> wrote:"],
    ["On Tue, Jan 6, 2026 at 11:15 AM Robert Example Jr.", "<bob@example.org> wrote:"],
    ["On Tue, Jan 6, 2026 at 11:15 AM Robert Example", `<bob@example.org>${String.fromCharCode(0xa0)}wrote:`],
  ];
  const formsCut = forms.filter((f) => stripQuotedReplies([body, ...f, "> quoted"].join("\n")) === body);
  assert(formsCut.length === forms.length, `so do one with no date digit, Outlook's "<…<mailto:…>>", one whose second line starts "Onboarding", ones wrapped after "a.m." or "Jr.", and one with a no-break space before "wrote:" (cut ${formsCut.length} of ${forms.length})`);
  const split = (eol) => [body, "On Tue, Jan 6, 2026 at 11:15 AM Robert Example <", "bob@example.org> wrote:", "> quoted"].join(eol);
  assert(stripQuotedReplies(split("\n")) === body && stripQuotedReplies(split("\r\n")) === body, "so does one wrapped just after the \"<\" of its address, with LF or CRLF");
  const five = [body, "On Tue, Jan 6, 2026", "at 11:15 AM", "Robert", "Example", "<bob@example.org> wrote:"].join("\n");
  assert(stripQuotedReplies(five) === five, "five lines are not taken for one attribution");
  const gap = [body, "On Tue, Jan 6, 2026 at 11:15 AM Robert Example", "", "<bob@example.org> wrote:"].join("\n");
  assert(stripQuotedReplies(gap) === gap, "nor is a blank line part of an attribution");
  const proses = [
    ["On 6 Jan I'll send the deck, as", "Bob wrote:"],
    ["On 6 Jan @bob flagged the timeout bug, and", "here is what he wrote:"],
    ["On 6 Jan I emailed ops@acme.example about the outage", "They replied with the root cause, and", "Dave wrote:"],
    ["On 6 Jan we found x < y for ops@acme.example > 2 times, and", "Bob wrote:"],
    ["On 6 Jan we found x < y for ops@acme.example >", "wrote:"],
    ["On 12/6, Bob <bob@x.org> forwarded the thread and", "here is what he wrote:"],
    ["On 6 Jan, Bob <bob@x.org> said he", "wrote: the plan, and we ship Monday."],
    ["On 6 Jan, see the thread where", "<@bob> wrote:"],
    ["On 6 Jan, see the thread where", "<bob@> wrote:"],
    ["On 6 Jan, see the thread where", "bob@example.org> wrote:"],
  ].map((p) => [body, ...p].join("\n"));
  const proseCut = proses.filter((p) => stripQuotedReplies(`${p}\n> We need it by noon.`) !== p);
  assert(proseCut.length === 0, `a line starting "On" stays unless it and the lines below it, joined, end with an address in angle brackets and "wrote:": no address, an @handle, a bare address, a "<" and ">" around words, an address mid-sentence, "wrote:" mid-line, "<@bob>", "<bob@>" or an address with no "<" cut nothing (cut ${proseCut.length} of ${proses.length})`);
  const onSentences = ["On 3 June we ship.", "On 3 June we met Bob.", "On Thursday then!", "On Friday?"];
  const sentenceCut = onSentences.flatMap((x) => [[x, "\n"], [x, "\r\n"], [`${x} `, "\n"]]).filter(([x, eol]) => {
    const text = [body, x, "Robert Example <bob@example.org> wrote:"].join(eol);
    return stripQuotedReplies(`${text}${eol}> quoted`) !== text;
  });
  assert(sentenceCut.length === 0, `an "On" line that ends a sentence starts no attribution: "On 3 June we ship." over "Robert Example <bob@example.org> wrote:" stays, with LF, CRLF or a trailing space (cut ${sentenceCut.length} of ${onSentences.length * 3})`);
  const above = (on) => ["On 3 June we ship", `${on} Tue, Jan 6, 2026 at 11:15 AM Robert Example <bob@example.org> wrote:`, "> quoted"];
  const aboveQuote = (indent) => ["On 3 June we ship", `${indent}> Robert Example <bob@example.org> wrote:`];
  const aboveKept = [above("On"), above("on"), aboveQuote(""), aboveQuote("  ")].filter((x) => stripQuotedReplies([body, ...x].join("\n")) === `${body}\nOn 3 June we ship`);
  assert(aboveKept.length === 4, `a line starting "On" just above an attribution, in either case, or a quote, indented or not, stays: the span ends at an "On" or ">" line (kept ${aboveKept.length} of 4)`);
  const last = [body, "On 6 Jan, Bob <bob@x.org>"].join("\n");
  assert(stripQuotedReplies(last) === last, "an \"On\" line at the end of the text starts no attribution");
  const run = `On 6 Jan <${"@".repeat(200000)}\nwrote:`;
  const t0 = performance.now();
  stripQuotedReplies(run);
  const ms = performance.now() - t0;
  assert(ms < 1000, `a 200,000-character run of "@" after a "<" is read in under a second (${ms.toFixed(1)} ms; quadratic took seconds)`);
}

rmSync(scratch, { recursive: true, force: true });
report();
