/**
 * gmail.mjs — the Gmail reader recipes/gmail-smart-pull and
 * recipes/email-history-import share: the OAuth token and its consent flow,
 * the API calls, and the message-body pipeline. Each recipe kept a copy until
 * SMD-4730, and email-history-import's had drifted: it read a failed token
 * refresh as a JSON error, tried each API call once, and took the consent
 * callback on every address with no `state` (SMD-3406).
 *
 * Each recipe keeps its own policy: where its OAuth client comes from (the
 * environment, or a credentials.json), where its token lives, its date
 * window, and what it does with a cleaned message. No dependencies: Node's
 * built-ins only.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";
import { dirname } from "node:path";

export const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
// Read-only scope is all either recipe needs. Do not widen it.
export const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];
export const DEFAULT_CALLBACK_PORT = 3847;
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CONSENT_URL = "https://accounts.google.com/o/oauth2/v2/auth";

// ─── OAuth2 ─────────────────────────────────────────────────────────────────
//
// `creds` is `{ client_id, client_secret }`, read by the recipe: from the
// environment (gmail-smart-pull) or from a credentials.json, whose Desktop-app
// download nests them under `installed` (email-history-import).

/**
 * The cached token at tokenPath, or null when there is none or it doesn't
 * parse. A token file readable by others (email-history-import wrote its own
 * at the default mode until SMD-4730) is made owner-only as it is read.
 */
export function loadToken(tokenPath) {
  if (!existsSync(tokenPath)) return null;
  if (process.platform !== "win32") {
    try {
      if (statSync(tokenPath).mode & 0o077) chmodSync(tokenPath, 0o600);
    } catch {
      // Not ours to change: read it anyway.
    }
  }
  try {
    return JSON.parse(readFileSync(tokenPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Write the token atomically, owner-only. A tmp file and a rename keep it from
 * ever being half-written under concurrent runs or a crash; 0o600 keeps other
 * local users from reading the refresh token on POSIX. The tmp file is made
 * afresh (`wx`, after removing any left at its name), so a file or symlink
 * planted there can't take the token. On Windows the mode is a best-effort
 * hint: put the token under a user-restricted directory there.
 */
export function saveToken(tokenPath, token) {
  mkdirSync(dirname(tokenPath), { recursive: true });
  const tmp = `${tokenPath}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify(token, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(tmp, tokenPath);
}

/** An OAuth error reply's words: `invalid_grant — Token has been expired or revoked.` */
const oauthError = (data) => (data.error_description ? `${data.error} — ${data.error_description}` : String(data.error));

/**
 * POST a form to Google's token endpoint. The status is checked before the
 * body is parsed as JSON: a proxy's HTML page or a 5xx is not JSON, and should
 * say its status rather than fail to parse. Google's own refusals (a revoked
 * refresh token is a 400 with `invalid_grant`) are JSON, and give their error.
 */
async function tokenRequest(what, form) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  if (!res.ok) {
    let body = "";
    try { body = await res.text(); } catch { /* ignore */ }
    let data = null;
    try { data = JSON.parse(body); } catch { /* not JSON: a proxy's page, say */ }
    // OAuth's error is a string; Google's API envelope, or a proxy's JSON
    // page, may carry an object there, and gives its status and body instead.
    if (typeof data?.error === "string") throw new Error(`${what} failed: ${oauthError(data)} (HTTP ${res.status})`);
    throw new Error(`${what} failed: HTTP ${res.status} ${res.statusText} — ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  if (data.error) throw new Error(`${what} failed: ${oauthError(data)}`);
  return data;
}

/** The token to save from the token endpoint's reply, with `refreshToken`. */
const tokenFrom = (data, refreshToken) => ({
  access_token: data.access_token,
  refresh_token: refreshToken,
  token_type: data.token_type,
  expiry_date: Date.now() + data.expires_in * 1000,
});

/** Trade the refresh token for a new access token, and save it at tokenPath. */
export async function refreshAccessToken(creds, token, tokenPath) {
  const data = await tokenRequest("Token refresh", {
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    refresh_token: token.refresh_token,
    grant_type: "refresh_token",
  });
  const updated = tokenFrom(data, token.refresh_token);
  saveToken(tokenPath, updated);
  return updated;
}

function openBrowser(url) {
  // No shell on any platform (SMD-1251). The old Windows form,
  // `cmd /c start "" <url>`, was a cmd.exe spawn, and cmd.exe read the OAuth
  // URL's `&` as a command separator — the browser opened a truncated URL.
  // rundll32's URL handler takes the URL as one argument and needs no shell.
  const cmd = process.platform === "win32" ? "rundll32" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    // A missing opener (a headless box without xdg-open) is reported on the
    // 'error' event, not thrown; with no listener it would kill the process
    // before the loopback callback server is listening. The URL is printed
    // first, so ignoring it IS the fallback.
    child.on("error", () => {});
    child.unref();
  } catch {
    // Fall back to the printed URL.
  }
}

const escapeHtml = (s) => String(s)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#39;");

function sameState(got, want) {
  if (typeof got !== "string") return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

// A listen failing with one of these means the host has no such address.
const NO_ADDRESS = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT"]);

/**
 * Whether this host has `address` to listen on. A node:net probe, because
 * Bun's node:http reports an address the host lacks as EADDRINUSE, the code a
 * held port gets, where node:net gives the kernel's EADDRNOTAVAIL (Bun 1.4.3).
 */
function hasAddress(address) {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", (err) => resolve(!NO_ADDRESS.has(err.code)));
    probe.listen(0, address, () => probe.close(() => resolve(true)));
  });
}

/**
 * Wait on both loopback addresses at `port` for Google's redirect, and answer
 * with its code.
 *
 * Loopback only: listening on every address would let a network peer reach
 * the callback while the consent page is open. Both loopbacks, because the
 * redirect URI names `localhost`, which a browser may try at [::1] first: a
 * process holding [::1] at the port alone would get the redirect, its code
 * and state with it. So the listen holds [::1] too, and fails if another
 * process holds it already. A host with no IPv6 loopback listens on
 * 127.0.0.1 alone.
 *
 * A request to `/callback` whose `state` is not the one the consent URL
 * carried, or that has neither a code nor an error, or that does not parse,
 * gets a 400 and the wait goes on. So a local process or a page that can
 * reach the port, but doesn't know the consent URL, can neither hand over its
 * own authorization code, binding the run to its account, nor end the wait
 * (SMD-3406). Google's redirect carries the state back, its `error` included.
 * The URL is not secret from this machine's other users: it is printed, and
 * it is the browser opener's argument, which Linux shows them in
 * /proc/<pid>/cmdline.
 *
 * Returns `{ listening, code, close }`: `listening` resolves to the bound port
 * (port 0 picks one), and `code` to the authorization code. Both reject on a
 * listen failure, and `code` on Google's error too. `loopback6` is for tests:
 * an address the host lacks stands in for a host with no IPv6 loopback.
 */
export function listenForAuthCode({ port, state, loopback6 = "::1" }) {
  const servers = [];
  let closed = false;
  const closeAll = () => {
    closed = true;
    for (const s of servers) s.close(() => {});
  };
  let resolveCode;
  let rejectCode;
  const code = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  // A failed listen rejects both; the caller awaits `listening` first, so
  // `code`'s rejection is marked handled here rather than left unhandled.
  code.catch(() => {});
  let ended = false;
  const waiting = (res) => {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Waiting for authorization.");
  };
  const handler = (req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch {
      waiting(res);
      return;
    }
    if (ended || url.pathname !== "/callback" || !sameState(url.searchParams.get("state"), state)) {
      waiting(res);
      return;
    }
    const err = url.searchParams.get("error");
    const authCode = url.searchParams.get("code");
    if (!err && !authCode) {
      waiting(res);
      return;
    }
    ended = true;
    setTimeout(closeAll, 200);
    if (err) {
      res.writeHead(400, { "Content-Type": "text/html" });
      res.end(`<html><body><h2>Authorization failed</h2><p>${escapeHtml(err)}</p></body></html>`);
      rejectCode(new Error(`OAuth error: ${err}`));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body><h2>Authorization complete</h2><p>You can close this tab and return to your terminal.</p></body></html>");
    resolveCode(authCode);
  };
  const bind = (host, p) => new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(p, host, () => {
      server.off("error", reject);
      server.on("error", rejectCode);
      servers.push(server);
      const bound = server.address().port;
      // close() called while this bind was pending: close it too.
      if (closed) server.close(() => {});
      resolve(bound);
    });
  });
  const listening = (async () => {
    // With no IPv6 loopback, `localhost` resolves to 127.0.0.1 alone, and
    // nothing can hold [::1]. Otherwise a failed bind there, a held port
    // included, fails the listen.
    const has6 = await hasAddress(loopback6);
    // Port 0 (tests) lets the kernel pick a port free on 127.0.0.1, which
    // another process may hold on [::1] alone: pick again, a few times.
    for (let attempt = 1; ; attempt++) {
      const bound = await bind("127.0.0.1", port);
      if (!has6) return bound;
      try {
        await bind(loopback6, bound);
        return bound;
      } catch (err) {
        for (const s of servers.splice(0)) s.close(() => {});
        if (port !== 0 || err.code !== "EADDRINUSE" || attempt === 5) {
          closed = true;
          throw err;
        }
      }
    }
  })();
  listening.catch(rejectCode);
  return { listening, code, close: closeAll };
}

/**
 * An access token: the cached one while it has a minute left, else a refresh
 * of it, else the consent flow in a browser. The redirect URI names
 * `localhost`, as both recipes always have, and the callback holds both
 * loopback addresses it may resolve to. `openUrl` is for tests: it is handed
 * the consent URL in place of a browser.
 */
export async function authorize(creds, { tokenPath, callbackPort = DEFAULT_CALLBACK_PORT, loginHint = "", openUrl = openBrowser }) {
  let token = loadToken(tokenPath);
  if (token) {
    if (Date.now() < token.expiry_date - 60_000) return token.access_token;
    console.log("Access token expired, refreshing...");
    token = await refreshAccessToken(creds, token, tokenPath);
    return token.access_token;
  }

  const redirectUri = `http://localhost:${callbackPort}/callback`;
  const state = randomBytes(16).toString("hex");
  const consentUrl = new URL(CONSENT_URL);
  consentUrl.searchParams.set("client_id", creds.client_id);
  consentUrl.searchParams.set("redirect_uri", redirectUri);
  consentUrl.searchParams.set("response_type", "code");
  consentUrl.searchParams.set("scope", GMAIL_SCOPES.join(" "));
  consentUrl.searchParams.set("access_type", "offline");
  consentUrl.searchParams.set("prompt", "consent");
  consentUrl.searchParams.set("state", state);
  if (loginHint) consentUrl.searchParams.set("login_hint", loginHint);

  const callback = listenForAuthCode({ port: callbackPort, state });
  await callback.listening;
  console.log("\nOpening browser for Gmail authorization...");
  console.log("If the browser doesn't open, visit:\n  " + consentUrl.toString() + "\n");
  openUrl(consentUrl.toString());
  const code = await callback.code;

  const data = await tokenRequest("Token exchange", {
    code,
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const newToken = tokenFrom(data, data.refresh_token);
  saveToken(tokenPath, newToken);
  console.log("\nAuthorization successful. Token saved to " + tokenPath + "\n");
  return newToken.access_token;
}

// ─── Gmail API ──────────────────────────────────────────────────────────────

// Retryable per Google's API guidance: 429 (rate limit) and 500/502/503/504.
// Any other 4xx is permanent.
const GMAIL_RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const GMAIL_MAX_RETRIES = 5;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
// Exponential from two seconds, capped at thirty, plus up to half a
// second of jitter.
const backoffMs = (attempt) => Math.min(2000 * 2 ** attempt, 30_000) + Math.floor(Math.random() * 500);

/**
 * GET a Gmail API path, retrying a network failure or a retryable status with
 * exponential backoff and jitter, or for as long as Retry-After asks (at most
 * a minute). An error carries at most 500 characters of the reply.
 * `opts.sleep` and `opts.maxRetries` are for tests.
 */
export async function gmailFetch(accessToken, path, { sleep = sleepMs, maxRetries = GMAIL_MAX_RETRIES } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res;
    try {
      res = await fetch(`${GMAIL_API}${path}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch (err) {
      // Network-level failure (DNS, socket, abort).
      lastErr = err;
      if (attempt === maxRetries) throw new Error(`Gmail API network error after ${attempt + 1} attempts: ${err.message}`);
      const backoff = backoffMs(attempt);
      console.warn(`   [gmail] network error on ${path}, retrying in ${backoff}ms (attempt ${attempt + 1}/${maxRetries})`);
      await sleep(backoff);
      continue;
    }
    if (res.ok) return res.json();
    if (!GMAIL_RETRY_STATUS.has(res.status) || attempt === maxRetries) {
      const body = await res.text().catch(() => "");
      throw new Error(`Gmail API error ${res.status}: ${body.slice(0, 500)}`);
    }
    const retryAfter = parseInt(res.headers.get("retry-after") || "0", 10);
    const backoff = retryAfter > 0
      ? Math.min(retryAfter * 1000, 60_000)
      : backoffMs(attempt);
    console.warn(`   [gmail] ${res.status} on ${path}, retrying in ${backoff}ms (attempt ${attempt + 1}/${maxRetries})`);
    await sleep(backoff);
  }
  throw lastErr || new Error("Gmail API: exhausted retries");
}

export async function listLabels(accessToken) {
  const data = await gmailFetch(accessToken, "/labels");
  return data.labels || [];
}

export async function listMessagesForLabel(accessToken, label, query, limit) {
  const messages = [];
  let pageToken;
  while (messages.length < limit) {
    const maxResults = Math.min(100, limit - messages.length);
    let path = `/messages?labelIds=${encodeURIComponent(label)}&maxResults=${maxResults}`;
    if (query) path += `&q=${encodeURIComponent(query)}`;
    if (pageToken) path += `&pageToken=${encodeURIComponent(pageToken)}`;
    const data = await gmailFetch(accessToken, path);
    if (!data.messages) break;
    messages.push(...data.messages);
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return messages.slice(0, limit);
}

/** Up to `limit` message refs across the labels, each message once, in label order. */
export async function listMessages(accessToken, labels, query, limit) {
  const seen = new Set();
  const all = [];
  for (const label of labels) {
    const msgs = await listMessagesForLabel(accessToken, label, query, limit);
    for (const m of msgs) {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        all.push(m);
      }
    }
  }
  return all.slice(0, limit);
}

export async function getMessage(accessToken, id) {
  return gmailFetch(accessToken, `/messages/${id}?format=full`);
}

export function getHeader(msg, name) {
  const headers = msg.payload?.headers || [];
  const h = headers.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h?.value || "";
}

// ─── Body to text ───────────────────────────────────────────────────────────

export function decodeBase64Url(data) {
  const base64 = data.replace(/-/g, "+").replace(/_/g, "/");
  const pad = base64.length % 4;
  const padded = pad ? base64 + "=".repeat(4 - pad) : base64;
  return Buffer.from(padded, "base64").toString("utf8");
}

/** Every text/plain part's text, and every text/html part's, each concatenated in tree order. */
export function extractTextFromParts(part) {
  let plain = "";
  let html = "";
  if (part.mimeType === "text/plain" && part.body?.data) {
    plain += decodeBase64Url(part.body.data);
  } else if (part.mimeType === "text/html" && part.body?.data) {
    html += decodeBase64Url(part.body.data);
  }
  if (part.parts) {
    for (const sub of part.parts) {
      const e = extractTextFromParts(sub);
      plain += e.plain;
      html += e.html;
    }
  }
  return { plain, html };
}

export function htmlToText(html) {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Whether lines[i] starts an "On … wrote:" attribution that a mail client
 * wrapped onto at most three more lines, trimmed and joined. Until SMD-4838 all
 * four were joined and had to end "wrote:", so the quote that follows an
 * attribution hid it. Two tests keep prose whole:
 * - the joined lines end with an address in angle brackets and "wrote:", as
 *   Gmail, Apple Mail, Yahoo and Outlook write them ("Robert Example
 *   <bob@example.org> wrote:", the wrap sometimes falling after the "<"), where
 *   prose mentions "@bob" or "ops@acme.example" bare, or an address mid-sentence;
 * - the "On" line doesn't end a sentence, as "On 3 June we ship." does above
 *   "<bob@example.org> wrote:": in "!", "?", or "." after a word of three
 *   letters or more. A client's wrap can fall after "a.m." or "Jr.", but not
 *   after a word that closes a sentence.
 */
function wrappedAttribution(lines, i) {
  let look = lines[i].trim();
  if (/(?:\p{L}{3,}\.|[!?])$/u.test(look)) return false;
  for (let j = i + 1; j < i + 4 && j < lines.length; j++) {
    const next = lines[j].trim();
    // A blank line, another "On …" line or a quote is no part of a wrap: the
    // line above it is the email's, such as "On 3 June we ship" over the
    // attribution itself.
    if (next === "" || /^(On\s|>)/i.test(next)) return false;
    look += next;
    // "@" stays out of the address's first part, which would otherwise
    // backtrack through every "@" of a long run: quadratic in its length.
    // Outlook's "<bob@example.org<mailto:bob@example.org>>" ends in two ">".
    if (/<[^<>\s@]+@[^<>\s]+>+\s*wrote:$/i.test(look)) return true;
  }
  return false;
}

/** Cut the text at the first sign of a quoted reply or a forward. */
export function stripQuotedReplies(text) {
  const lines = text.split("\n");
  const cleaned = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (/^On .+ wrote:$/i.test(t)) break;
    if (/^On .+/i.test(t) && !t.endsWith("wrote:") && wrappedAttribution(lines, i)) break;
    if (/^-{3,}\s*Original Message\s*-{3,}$/i.test(t)) break;
    if (/^_{3,}$/.test(t)) break;
    if (/^From:.*@/.test(t) && cleaned.length > 0) break;
    if (/^-{5,}\s*Forwarded message/i.test(t)) break;
    if (/^>/.test(t) && cleaned.length > 0) break;
    cleaned.push(lines[i]);
  }
  return cleaned.join("\n").trim();
}

/**
 * A closing phrase that makes a line a sign-off when it stands alone, in any
 * case: Regards; Best, Best regards, Best wishes; Thanks, and Thanks again,
 * all, everyone, team, guys, folks, much, so much, very much, a lot, in advance,
 * and regards, & regards, and best regards; Cheers; Sincerely, Sincerely yours.
 * Each starts with a word of the rule before SMD-4838, which took any line
 * starting with one ("Thanks to Bob we shipped…", "Cheerson is the vendor") and
 * dropped the lines after it. Without the `u` flag its case folds ASCII alone:
 * with it, "ſincerely" and a Kelvin-sign "thanKs" would match too.
 */
const SIGN_OFF_PHRASE =
  /^(?:regards|best(?:\s+(?:regards|wishes))?|thanks(?:\s+(?:again|all|everyone|team|guys|folks|much|so\s+much|very\s+much|a\s+lot|in\s+advance|(?:and|&)\s+(?:best\s+)?regards))?|cheers|sincerely(?:\s+yours)?)/i;

/**
 * Whether a trimmed line is a sign-off: SIGN_OFF_PHRASE, then punctuation,
 * symbols, emoji and their marks, or format characters at most ("Thanks!!",
 * "Thanks :)", "Thanks ❤️", "Thanks!" and a zero-width space).
 */
function isSignOff(line) {
  const phrase = SIGN_OFF_PHRASE.exec(line);
  return phrase !== null && /^[\p{P}\p{S}\p{M}\p{Cf}\s]*$/u.test(line.slice(phrase.index + phrase[0].length));
}

/**
 * Cut a `--` signature, and in the last seven lines a phone's footer or what
 * follows a sign-off. A line starting "Sent from my iPhone" or "Sent from my
 * iPad", in any case, ends the text and goes, the lines above it kept; a
 * sign-off line is kept and ends it. A sign-off is a line starting "Sent from"
 * (Outlook's "Sent from Outlook for iOS"), or one isSignOff takes.
 */
export function stripSignature(text) {
  const lines = text.split("\n");
  const cleaned = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === "--" || lines[i].trim() === "-- ") break;
    if (i > lines.length - 8) {
      // Before the sign-off rule, which would keep the footer as a "Sent from"
      // line. Until SMD-4812 this cut at the first of the last seven lines with
      // the footer anywhere below it, dropping up to six lines of the email.
      if (/^sent from my (iphone|ipad)/i.test(lines[i].trim())) break;
      if (isSignOff(lines[i].trim()) || /^sent from/i.test(lines[i].trim())) {
        cleaned.push(lines[i]);
        break;
      }
    }
    cleaned.push(lines[i]);
  }
  return cleaned.join("\n").trim();
}

export function wordCount(text) {
  return text.split(/\s+/).filter((w) => w.length > 0).length;
}

/** Mail a machine sent: an Auto-Submitted header, a no-reply sender, a receipt's subject, a styled newsletter. */
export function isAutoGenerated(msg, body) {
  const subject = getHeader(msg, "Subject").toLowerCase();
  const from = getHeader(msg, "From").toLowerCase();
  const autoHeader = getHeader(msg, "Auto-Submitted").toLowerCase();
  if (autoHeader && autoHeader !== "no") return true;
  if (subject === "unsubscribe") return true;
  if (/reacted via gmail/i.test(body)) return true;
  if (/this message was automatically generated/i.test(body)) return true;

  const noiseFromPatterns = [
    "no-reply", "noreply", "no.reply", "automated@", "donotreply",
    "notifications@", "mailer-daemon", "postmaster@",
  ];
  if (noiseFromPatterns.some((p) => from.includes(p))) return true;

  const noiseSubjectPatterns = [
    /\b(receipt|invoice|payment|autopay|billing)\b/i,
    /\byour (order|booking|reservation|subscription)\b/i,
    /\bconfirmation #/i,
    /\bbooking #/i,
    /\bpassword reset\b/i,
    /\bverify your (email|account)\b/i,
    /\bpayment (is )?due\b/i,
    /\bpayment failed\b/i,
    /\brequests? \$[\d,.]+/i,
  ];
  if (noiseSubjectPatterns.some((p) => p.test(subject))) return true;

  const cssBlocks = (body.match(/{[^}]*}/g) || []).length;
  if (cssBlocks > 10) return true;

  return false;
}

/**
 * A message's text, cleaned: the plain parts (else the HTML as text), machine
 * mail refused, then quoted replies and the signature cut. Returns
 * `{ ok: true, body, wordCount }`, or `{ ok: false, reason }` with `reason`
 * one of empty_body, auto_generated, empty_after_strip and too_short (fewer
 * than ten words; `wordCount` given too).
 */
export function cleanMessageBody(msg) {
  const { plain, html } = extractTextFromParts(msg.payload);
  let body = plain || htmlToText(html);
  if (!body.trim()) return { ok: false, reason: "empty_body" };
  if (isAutoGenerated(msg, body)) return { ok: false, reason: "auto_generated" };
  body = stripQuotedReplies(body);
  body = stripSignature(body);
  if (!body.trim()) return { ok: false, reason: "empty_after_strip" };
  const wc = wordCount(body);
  if (wc < 10) return { ok: false, reason: "too_short", wordCount: wc };
  return { ok: true, body, wordCount: wc };
}
