#!/usr/bin/env bun
/**
 * smoke.ts — drive the operator GUI against a running brain the way a browser
 * would (SMD-2280). CI's full-stack job runs it through the stack's proxy:
 *
 *   bun smoke.ts --url http://127.0.0.1:8010/dashboard --key <write> --read-key <read> --capture-key <capture>
 *
 * Each key may come from the environment instead (OB1_SMOKE_KEY,
 * OB1_SMOKE_READ_KEY, OB1_SMOKE_CAPTURE_KEY), off the process list.
 *
 * With one cookie jar, it asserts:
 *   - signed out, every page and the sign-out redirect to /signin, and
 *     /health answers; the pages' CSP, framing and Referrer-Policy headers;
 *   - a wrong key and a capture-only key are refused at /signin and set no
 *     cookie; a cookie the server never issued is no session; a sign-in
 *     posted from another origin or with Origin null is refused;
 *   - the write key signs in: a cookie scoped to /dashboard, httpOnly,
 *     SameSite=Lax, a day, Secure only on https; and the overview, the
 *     status page and a thought's page render from the REST core, naming
 *     what the core answers on its own (the total, the version, a thought's
 *     text — required with --require-thought); the thought links are not
 *     preloaded; a wrong key from the signed-in tab is refused in words;
 *   - no page, header, navigation data (__data.json) or script module holds
 *     the key;
 *   - sign-out ends the session on the server, and so does a second sign-in
 *     over it; one key's 21st sign-in ends its own oldest session, not
 *     another key's;
 *   - on their own, before any request: browse's trail walked 26 pages over
 *     synthetic cursors (Previous to the 20th page back, then First page), and
 *     a list's first line cut beside an emoji keeping it whole;
 *   - browse (PR 2a) walks every thought a page of one at a time, newest and
 *     oldest first, each once, the one order the other's reverse; Previous
 *     and First page go back; a filter keeps its rows; a metadata key
 *     (SMD-5527) lists the thoughts holding it, each page by Next keeping it,
 *     and one the core refuses is a 400 in words whose way back drops it; a
 *     cursor the core refuses is a 400 in words; its data is each thought's
 *     id, first line, time, flag, type and trust alone;
 *   - search (PR 2a) finds the driven thought by meaning and by exact text,
 *     pages the exact-text matches, and sends each hit's fields alone;
 *   - the change feed (PR 2b) lists the driven thought's capture, walks every
 *     change a page of one at a time from a start, each once, and refuses a
 *     start it cannot read in words; the workers, proposals and query-log
 *     pages render, the query log holding the smoke's own search where
 *     query_log is on; each list's data its shown fields alone;
 *   - the settled parts page (SMD-4446 PR 3d-1) lists the parts, each alone
 *     with one thought holding its statement and one showing it and each
 *     quote in its thought's text, holds no form but its filter and, for the
 *     write key, each part's own decision form, which names its part and the
 *     status its row shows (SMD-4446 PR 3d-2), says before
 *     its quote, and before the part's reason, that the ingested thought CI
 *     pairs them on is outside text, says why the part CI set stale waits,
 *     and no other, and once what the pass does with such a part, names the
 *     whole-thought proposal CI recorded on their pair and links to its row
 *     under its own status, says an empty status is empty, walks to a second
 *     page by Next at a page of one, whose First page link is the first
 *     page's address (the link is read, not followed), answers a cursor the
 *     core refuses in words with the same list's first page a link away, and
 *     sends the page's, each part's, each side's and each quote's fields alone;
 *   - the approvals page (SMD-5658 PR 2b) lists the open approvals or says
 *     there are none, with the form that opens a ticket, in the nav; a ticket
 *     the brain holds no copy of is said so, with nothing to approve; a read
 *     key is offered no form there and has its approve refused, 403; and with
 *     --writes an approve on that ticket reaches the brain and is refused in
 *     the page's words, no decider or no copy, so nothing is approved;
 *   - the read key signs in as a read key, browses, searches and reads the six
 *     operator views, and a thought the brain does not hold is a 404;
 *   - the example plugin's Notes page (PR 3): with `--notes on`, the write and
 *     read keys' navs name it, it lists the newest thoughts and a thought's
 *     notes, the write key pins one of 2,000 characters sent with CRLF breaks
 *     (an empty note, one of 2,001, a NUL and a thought not held refused in
 *     words; an address naming no id says so), the read key sees it with no
 *     pin form and its pin is refused; with `--notes off`, no nav names it and its page
 *     and pin are the GUI's 404 (pinning to a held thought only once the page
 *     is); unset, a Notes page the nav names is read but not pinned to.
 *     `--notes-only` runs that arm alone.
 *   - the write verbs (SMD-3322), with `--writes`: a thought captured on the
 *     capture page (named in the write key's nav alone; an empty text refused;
 *     the thought's page saying it was captured, its source `dashboard`, and
 *     a second capture of its text saying it was merged into, as is a text
 *     another source captured, relabelled `dashboard`) is edited and
 *     deleted on its own pages — the edit posted as the page's multipart form does, a
 *     160 kB text of it saved, refused in words when its text is empty, its
 *     time altered, or stale (keeping that stale time in the form); the delete
 *     confirmed, the list saying so once from its flash cookie and never from
 *     a link, the thought then a 404 — and a read key is offered neither (no
 *     links, no Capture; the pages' 403; its posts refused). A body past 64 kB is refused
 *     anywhere but an edit's or a capture's post, a sign-in's signed out among them, and a
 *     thought whose text would post past the edit page's 1,000,000 bytes (its
 *     line breaks sent as CRLF) is offered no form. It prints the thought's
 *     id, for CI to read its audit rows. On the workers page (PR 3) the write
 *     key retries a pool's failed rows and releases its stale leases, each by
 *     its pool's own form, and a read key is offered neither and refused both:
 *     CI plants a failed row and a stale lease for it. On the proposals page (PR 4) the
 *     write key rejects the proposal CI plants, accepts it — refused as edited since
 *     judged, which CI marks it, the top of the page pointing to its row, then through "Accept anyway", the row's
 *     own form's button, under a note changed after the refusal (SMD-5414) — and rejects it again, so no pointer stays,
 *     each by its row's own form, the page saying what each did and who decided;
 *     a read key is offered no form and refused. On the settled parts page (SMD-4446
 *     PR 3d-2) the write key decides the two parts CI plants, known by their judge's
 *     key, and no part of a brain's own: it rejects the pending one; posts the form
 *     that reject was made from again, as an accept, refused as no longer what the
 *     page showed, beside the row and, from the pending list the part has left, at
 *     the top with the status it is in now a link away; edits the older thought of the stale one on that thought's edit
 *     page, so its accept is refused as judged at a text that has changed, then
 *     accepts it through "Accept anyway", the row's own form's button, under a note
 *     changed after the refusal, and rejects it again, so no accepted part
 *     stays; each by its row's own form, the page saying what each did, in its
 *     library's own sentences, and who decided; a read key is offered no form and
 *     refused. A part's decision writes no thought. Each run leaves eight changes in the
 *     feed (its thoughts' captures, the edit, the deletes, the accept's pointer and
 *     the reject's clearing of it, and the edit of the stale part's older thought), so a second run
 *     on one brain pushes the driven thought's capture further down: run it on
 *     a fresh brain, as CI does.
 *
 * Exit 0 when every assertion holds, 1 otherwise. Read-only against the
 * brain, but for the click-through each thought page's `fetch` logs, with
 * `--notes on` alone the notes the arm pins to the example plugin's table, and
 * with `--writes` alone the one thought that arm captures, edits and deletes,
 * the proposal and the two settled parts CI plants, which it decides, and one
 * sentence added to the older thought of the planted stale part.
 */

import { listInput, pageLinks, readBrowse, TRAIL_MAX } from "./src/lib/browse.ts";
import { firstLine } from "./src/lib/format.ts";
import { partDone, partRefusal, partReread } from "./src/lib/part-decision.ts";
import { PART_INGESTED, PART_VERDICT_WORDS, PART_WAITS, PART_WAITS_KEY, partsIntro, partsPage, readParts, reasonSaid } from "./src/lib/parts.ts";

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const BASE = flag("url")?.replace(/\/$/, "");
// Each key from its flag, or from the environment CI's step exports, so a key need not ride a command line the process list shows.
const WRITE_KEY = flag("key") ?? (process.env.OB1_SMOKE_KEY || undefined);
const READ_KEY = flag("read-key") ?? (process.env.OB1_SMOKE_READ_KEY || undefined);
const CAPTURE_KEY = flag("capture-key") ?? (process.env.OB1_SMOKE_CAPTURE_KEY || undefined);
/** Fail, not skip, when the overview lists no thought: CI captures one first, so its thought page is always driven. */
const REQUIRE_THOUGHT = args.includes("--require-thought");
/** Fail unless the thought driven is an ingested one: CI's capture is, so the notice arm cannot pass on a thought without one. */
const REQUIRE_INGESTED = args.includes("--require-ingested");
/** Fail, not skip, when the brain holds fewer than three thoughts: CI captures three, so browse walks three pages and search pages past its first. */
const REQUIRE_PAGES = args.includes("--require-pages");
/**
 * CI's flag. Fail unless the proposals, settled parts and workers pages render rows, not their empty words; and of the
 * settled parts, hold exactly what CI plants: two parts and no other, every quote in place, their newer thought the
 * ingested capture, one set stale, one whole-thought proposal on their pair, and none rejected. A brain that holds
 * settled parts of its own fails it (review pass 3 of SMD-4446 PR 3d-1: this said the first half alone). CI plants
 * two proposals, the second on the parts' pair, and one pool.
 */
const REQUIRE_ROWS = args.includes("--require-rows");
/** The example plugin's Notes page (PR 3): `on` requires it in the nav and drives it, `off` requires it absent and its route a 404; unset, the nav decides which. */
const NOTES = flag("notes");
/** The Notes arm alone, after the pure checks: CI's plugin step, whose stack the full smoke has already driven. */
const NOTES_ONLY = args.includes("--notes-only");
/** The write verbs' arm (SMD-3322): captures one thought of its own over /mcp, then edits and deletes it through the GUI. Off unless asked, so the smoke writes nothing to a brain it is pointed at. */
const WRITES = args.includes("--writes");
if (!BASE || !WRITE_KEY || (NOTES !== undefined && NOTES !== "on" && NOTES !== "off")) {
  console.error("usage: bun smoke.ts --url <origin>/dashboard --key <write-key> (or OB1_SMOKE_KEY) [--read-key <read-key>] [--capture-key <capture-key>] [--require-thought] [--require-ingested] [--require-pages] [--require-rows] [--notes on|off] [--notes-only] [--writes]");
  process.exit(2);
}
const ORIGIN = new URL(BASE).origin;
/** The session cookie: its name carries the origin's port when the origin names one (listener.ts sessionCookieName, SMD-3352), written out here, not imported, so a GUI that drops it fails this smoke. */
const COOKIE = new URL(BASE).port ? `ob1_dashboard_session_${new URL(BASE).port}` : "ob1_dashboard_session";
/** The delete's flash cookie, named after the session cookie (writes.ts deletedCookie): written out here, as COOKIE is. */
const FLASH = `${COOKIE}_deleted`;

let pass = 0;
let fail = 0;
const ok = (msg: string) => { console.log(`  ✓  ${msg}`); pass++; };
const bad = (msg: string) => { console.log(`  ✗  ${msg}`); fail++; };
const assert = (cond: boolean, msg: string) => (cond ? ok(msg) : bad(msg));

// One cookie: the session, or nothing; and the last Set-Cookie line for it, attributes included.
let cookie = "";
let lastSetCookie = "";
const takeCookie = (r: Response) => {
  for (const c of r.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(";");
    const eq = pair.indexOf("=");
    if (pair.slice(0, eq) === COOKIE) {
      const value = pair.slice(eq + 1);
      cookie = value ? `${COOKIE}=${value}` : "";
      lastSetCookie = c;
    }
  }
};
const headers = (extra: Record<string, string> = {}) => (cookie ? { cookie, ...extra } : extra);
const get = async (path: string) => {
  const r = await fetch(`${BASE}${path}`, { redirect: "manual", headers: headers() });
  takeCookie(r);
  return { status: r.status, location: r.headers.get("location") ?? "", html: await r.text(), headers: r.headers };
};
/** The cookie's attributes: scoped to the GUI, httpOnly, Lax, and Secure exactly where the origin is https. */
const https = ORIGIN.startsWith("https:");
const attributesHold = (line: string) =>
  /;\s*Path=\/dashboard(;|$)/i.test(line) && /HttpOnly/i.test(line) && /SameSite=Lax/i.test(line) && /;\s*Secure/i.test(line) === https;
const redacted = (line: string) => line.replace(/=[^;]*/, "=…");

// As a browser submits the form: HTML wanted (without `accept: text/html`,
// SvelteKit answers an action as JSON for a fetch), same-origin (the GUI's
// origin check reads `origin`, hooks.server.ts).
const FORM = { "content-type": "application/x-www-form-urlencoded", accept: "text/html", origin: ORIGIN };
const signIn = async (key: string) => {
  const r = await fetch(`${BASE}/signin`, { method: "POST", redirect: "manual", headers: headers(FORM), body: new URLSearchParams({ key }).toString() });
  takeCookie(r);
  return { status: r.status, location: r.headers.get("location") ?? "", html: await r.text() };
};
const signOut = async () => {
  const r = await fetch(`${BASE}/signout`, { method: "POST", redirect: "manual", headers: headers({ origin: ORIGIN }) });
  takeCookie(r);
  return r;
};
/**
 * The keys of a page's listed items — the root field `field` of its __data.json, an array of objects — sorted and
 * joined, the same for every item, or what differs. SvelteKit's data is devalue's flat array: the node's root object
 * maps each key to an index, so object keys are the payload's structure and a thought's text is only ever a string
 * element.
 */
function listKeys(json: string, field: string): string {
  try {
    const doc = JSON.parse(json) as { nodes?: ({ data?: unknown[] } | null)[] };
    for (const node of doc.nodes ?? []) {
      const data = node?.data;
      const root = data?.[0] as Record<string, number> | undefined;
      if (!data || !root || typeof root !== "object" || !(field in root)) continue;
      const items = (data[root[field]] as number[]).map((i) => Object.keys(data[i] as object).sort().join(","));
      const kinds = [...new Set(items)];
      return items.length === 0 ? "no items listed" : kinds.length === 1 ? kinds[0] : `items differ: ${kinds.join(" | ")}`;
    }
    return `no ${field} in the data`;
  } catch (err) {
    return `unreadable: ${err instanceof Error ? err.message : String(err)}`;
  }
}
/**
 * The shape of a page's own data, read from its __data.json as listKeys reads it: the keys of the node whose root
 * holds the list `field`; of each object in the list `inner` of each item of `field`; and of the object `deeper` of
 * each of those. Each as one sorted, joined set of keys, or what differs.
 */
function shapeOf(json: string, field: string, inner: string, deeper: string): { root: string; inner: string; deeper: string } {
  const none = (why: string) => ({ root: why, inner: why, deeper: why });
  try {
    const doc = JSON.parse(json) as { nodes?: ({ data?: unknown[] } | null)[] };
    for (const node of doc.nodes ?? []) {
      const data = node?.data;
      const root = data?.[0] as Record<string, number> | undefined;
      if (!data || !root || typeof root !== "object" || !(field in root)) continue;
      const keys = (o: unknown) => (o !== null && typeof o === "object" ? Object.keys(o).sort().join(",") : `not an object: ${String(o)}`);
      const one = (kinds: string[]) => { const u = [...new Set(kinds)]; return kinds.length === 0 ? "no items listed" : u.length === 1 ? u[0] : `items differ: ${u.join(" | ")}`; };
      const items = (data[root[field]] as number[]).map((i) => data[i] as Record<string, number>);
      const inners = items.flatMap((item) => (data[item[inner]] as number[]).map((i) => data[i] as Record<string, number>));
      return { root: keys(root), inner: one(inners.map(keys)), deeper: one(inners.map((o) => keys(data[o[deeper]]))) };
    }
    return none(`no ${field} in the data`);
  } catch (err) {
    return none(`unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
}
const toSignin = (r: { status: number; location: string }) => r.status === 303 && r.location === "/dashboard/signin";
/** A ticket key no board-sync copies on CI's brain or a scratch one: the approvals page's rows read and post against it. */
const NO_COPY_TICKET = "SMD-999999999";
/** Every page the GUI renders, by its path under the base. */
const PAGES = ["/", "/status", "/thoughts", "/search", "/changes", "/proposals", "/parts", "/approvals", "/workers", "/query-log", "/thoughts/00000000-0000-0000-0000-000000000000"];

/** The thought ids a list page links to, in its order, within the element marked `testid`. */
const listedIds = (html: string, testid: string) => {
  const at = html.indexOf(`data-testid="${testid}"`);
  if (at < 0) return [];
  const end = html.indexOf("</ul>", at);
  return [...html.slice(at, end < 0 ? undefined : end).matchAll(/href="\/dashboard\/thoughts\/([0-9a-f-]{36})"/g)].map((m) => m[1]);
};
/**
 * A link's address under the base, by its testid, as the page wrote it (attributes unescaped); "" when there is none.
 * It takes the base off the front, and get() puts it back, so a link the page wrote outside the base is followed all
 * the same. Each list's load holds its links under the base offline instead (SMD-4710): test-approvals-page.ts for
 * browse, search, the change feed and the proposals page, test-parts-page.ts for the settled parts page and its link
 * to a proposal.
 */
const linkOf = (html: string, testid: string) => {
  const m = new RegExp(`<a href="([^"]+)"[^>]*data-testid="${testid}"`).exec(html);
  return m ? m[1].replaceAll("&amp;", "&").replace(/^\/dashboard/, "") : "";
};
/**
 * The error page's way back, read whole: its address with the GUI's base, by the address and then its mark (the link's
 * class stands before its href, so linkOf does not read it), attributes unescaped; "" when there is none. SMD-4650:
 * test-parts-page.ts reads the rendered page the same way, offline.
 */
const wayBack = (html: string) => /href="([^"]*)" data-testid="restart"/.exec(html)?.[1].replaceAll("&amp;", "&") ?? "";
/** Whether `key` is in any of `pages` — its text or a header — or in any script module they load, followed import by import. */
async function keyIn(pages: { html: string; headers: Headers }[], key: string) {
  const queue = pages.flatMap((p) => [...p.html.matchAll(/["'](\/dashboard\/_app\/[^"']+\.js)["']/g)].map((m) => m[1]));
  const scripts = new Set<string>();
  let leaked = pages.some((p) => p.html.includes(key) || [...p.headers.values()].some((v) => v.includes(key)));
  while (queue.length) {
    const s = queue.pop()!;
    if (scripts.has(s)) continue;
    scripts.add(s);
    const text = await (await fetch(`${ORIGIN}${s}`)).text();
    if (text.includes(key)) leaked = true;
    // A chunk names the others it imports relative to itself: "./x.js", "../chunks/y.js".
    for (const m of text.matchAll(/["'](\.{1,2}\/[^"']+\.js)["']/g)) queue.push(new URL(m[1], `${ORIGIN}${s}`).pathname);
  }
  return { leaked, scripts };
}

/** Every page of a browse from `start`, by its Next links: each page's ids, and its address. At most 60 pages. */
async function walkBrowse(start: string) {
  const pages: { path: string; ids: string[]; html: string }[] = [];
  let path = start;
  while (path && pages.length < 60) {
    const r = await get(path);
    if (r.status !== 200) break;
    pages.push({ path, ids: listedIds(r.html, "browse"), html: r.html });
    path = linkOf(r.html, "next");
  }
  return pages;
}

console.log(`▸ dashboard ${BASE}`);

// Browse's trail, on its own (src/lib/browse.ts imports nothing): 26 pages walked by Next over synthetic cursors, then
// back by Previous. No brain of CI's holds 22 pages of thoughts, so this is where the trail's cut is made and spent
// (review pass 2: nothing held the half that makes it).
{
  const at = (address: string) => readBrowse(new URL(address, "http://x").searchParams);
  let q = at("/t?limit=1");
  const page = (qq: ReturnType<typeof readBrowse>) => (qq.after === undefined ? 1 : Number(qq.after.slice(1)) + 1);
  for (let n = 1; n < 26; n++) q = at(pageLinks("/t", q, `c${n}`).next!);
  const landed: number[] = [];
  let links = pageLinks("/t", q, null);
  while (links.previous && landed.length < 30) {
    q = at(links.previous);
    landed.push(page(q));
    links = pageLinks("/t", q, null);
  }
  const want = Array.from({ length: TRAIL_MAX }, (_, i) => 25 - i);
  assert(landed.join() === want.join() && links.previous === null && links.first !== null && at(links.first).after === undefined,
    `browse's trail: from page 26, Previous steps back to page ${want[want.length - 1]} one page at a time, then gives way to First page (${landed.join(",")})`);
  const onward = at(pageLinks("/t", q, "c99").next!);
  assert(onward.cut && !at(links.first!).cut, "…Next from a cut page stays cut, and First page is not");
  // An address holding more cursors than are kept is cut too, though it carries no mark (a hand-made one: review pass 2).
  const handMade = at(`/t?limit=1&after=c30&back=${Array.from({ length: TRAIL_MAX + 1 }, (_, i) => `c${i + 1}`).join(".")}`);
  assert(handMade.cut && handMade.trail.length === TRAIL_MAX, `…and an address with ${TRAIL_MAX + 1} cursors behind it is cut, keeping ${TRAIL_MAX}`);
}
// A metadata key rides the address as the other filters do (SMD-5527): read from it, sent to list_thoughts, kept by
// Next, Previous and First page, dropped by Clear filters; and sent as given, trimmed, so the core's rule decides it.
{
  const at = (address: string) => readBrowse(new URL(address, "http://x").searchParams);
  const sent = (address: string) => listInput(at(address)) as Record<string, unknown>;
  const first = at("/t?has_metadata=gmail&limit=1");
  const next = pageLinks("/t", first, "c1").next ?? "";
  const links = pageLinks("/t", at(next), "c2");
  assert(sent("/t?has_metadata=gmail&limit=1").has_metadata === "gmail" && next === "/t?has_metadata=gmail&limit=1&after=c1" && sent(next).has_metadata === "gmail" && sent(next).after === "c1"
      && links.next === "/t?has_metadata=gmail&limit=1&after=c2&back=c1" && links.previous === "/t?has_metadata=gmail&limit=1" && links.clear === "/t?limit=1",
    `browse by a metadata key sends it to list_thoughts, and its next page keeps it, as do that page's Next and Previous; Clear filters drops it (${next} → ${links.next})`);
  const refusedKeys = ["a b", "k".repeat(65), "é", "gm\0ail"];
  assert(refusedKeys.every((k) => sent(`/t?has_metadata=${encodeURIComponent(k)}`).has_metadata === k) && sent("/t?has_metadata=%20gmail%20").has_metadata === "gmail" && !("has_metadata" in sent("/t?has_metadata=%20")),
    "…a key the core refuses (a space, 65 characters, not ASCII, a NUL) is sent as given, for its refusal; a key is trimmed, and white space alone is no key");
}
// A list's first line cut at its length never splits a surrogate pair (review pass 2: half an emoji was U+FFFD).
{
  const cutAt = [158, 159, 160].map((n) => firstLine(`${"a".repeat(n)}\u{1F600}\u{1F600}tail`));
  assert(cutAt.every((l) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(l) && l.endsWith("…")), "a list's first line, cut beside an emoji, holds no half of one");
}

// The example plugin's Notes page (PR 3): in the nav of a key the registry lists the plugin to, its route under
// /plugins/example/notes rendered from the plugin's own operations — the newest thoughts, a thought's notes, and a
// write key's pin — and with the plugin off, no nav entry and a 404 (SMD-2310's deferred Verify item).
const NOTES_PATH = "/plugins/example/notes";
const NO_THOUGHT = "00000000-0000-4000-8000-000000000000";
const navOf = (html: string) => /<nav[^>]*aria-label="Views"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
const namesNotes = (html: string) => new RegExp(`<a[^>]*href="/dashboard${NOTES_PATH}"[^>]*>Notes</a`).test(navOf(html));
const pin = async (thought: string, note: string) => {
  const r = await fetch(`${BASE}${NOTES_PATH}?thought=${thought}&/pin`, { method: "POST", redirect: "manual", headers: headers(FORM), body: new URLSearchParams({ thought_id: thought, note }).toString() });
  return { status: r.status, location: r.headers.get("location") ?? "", html: await r.text(), headers: r.headers };
};
/** The pin form as the page renders it: its action, unescaped, and its hidden fields — what a browser posts (review pass 4: the smoke built its own post, so a broken form passed). */
const pinFormOf = (html: string) => {
  const form = /<form[^>]*data-testid="pin"[^>]*>[\s\S]*?<\/form>/.exec(html)?.[0] ?? "";
  const action = (/action="([^"]*)"/.exec(form)?.[1] ?? "").replaceAll("&amp;", "&");
  const fields = Object.fromEntries([...form.matchAll(/<input[^>]*type="hidden"[^>]*>/g)].map((m) => [/name="([^"]*)"/.exec(m[0])?.[1] ?? "", /value="([^"]*)"/.exec(m[0])?.[1] ?? ""]));
  return { action, fields };
};
const notesListed = (html: string) => [...(/data-testid="notes"[\s\S]*?<\/ol>/.exec(html)?.[0] ?? "").matchAll(/<li[\s\S]*?<\/li>/g)].map((m) => m[0]);
/** The GUI's own 404 — the gate's, words SvelteKit's error page gives a page it has no route for — never the core's refusal in words. */
const guiNotFound = (r: { status: number; html: string }) => r.status === 404 && r.html.includes('data-testid="error">No page at this address.<');
/** A refusal as the page shows it, beside the form or above it — not the words in the page's hydration data (review pass 1). */
const shownRefusal = (html: string, words: string) => new RegExp(`data-testid="pin-error"[^>]*>[^<]*${words}`).test(html);
async function notesArm() {
  const out = await get(NOTES_PATH);
  assert(toSignin(out), `signed out, the Notes page redirects to /signin (${out.status} → ${out.location})`);
  const signedIn = await signIn(WRITE_KEY!);
  const home = await get("/");
  assert(signedIn.status === 303 && home.status === 200, `the write key signs in for the Notes arm (${signedIn.status}, ${home.status})`);
  // The page of grants is a stack configured with the authorization server's (SMD-3307 PR 3; review pass 1): here, no nav names it and its page is a 404.
  const grants = await get("/grants");
  assert(!navOf(home.html).includes('href="/dashboard/grants"') && grants.status === 404, `with no authorization server, the write key's nav has no page of grants, and its address is a 404 (${grants.status})`);
  // The root layout reads the address, so SvelteKit runs it again at every navigation and the nav follows the registry (review pass 2; pass 4: only a browser run held it).
  const rootData = await get("/__data.json");
  let rereads = false;
  try { rereads = (JSON.parse(rootData.html) as { nodes?: ({ uses?: { url?: number } } | null)[] }).nodes?.[0]?.uses?.url === 1; } catch { /* asserted below */ }
  assert(rereads, `the root layout's data says it reads the address, so it runs again at every navigation (${rootData.status})`);
  const on = NOTES === undefined ? namesNotes(home.html) : NOTES === "on";
  // Only --notes on writes: unset, a plugin found on is read, never pinned to (review pass 1: a plain run wrote a note).
  const writes = NOTES === "on";
  if (NOTES === undefined) console.log(`  ·  no --notes: the nav ${on ? "names" : "does not name"} Notes, so the plugin is taken as ${on ? "on, and read without pinning" : "off"}`);
  if (!on) {
    const page = await get(NOTES_PATH);
    assert(!namesNotes(home.html) && guiNotFound(page), `the example plugin off: the write key's nav has no Notes, and its page is the GUI's own 404 (${page.status})`);
    // The pin to a real thought, so the gate alone can answer 404 (on a thought the brain does not hold the core's own
    // refusal is one too: review pass 1) — and only under --notes off and once the page is a 404, so no run that took
    // the plugin for off by a nav it could not read writes (review pass 2).
    if (NOTES === "off" && guiNotFound(page)) {
      const held = /href="\/dashboard\/thoughts\/([0-9a-f-]{36})"/.exec(home.html)?.[1] ?? NO_THOUGHT;
      const posted = await pin(held, "never pinned");
      assert(guiNotFound(posted), `…and its pin, on a thought the brain holds, is the GUI's 404 too (${posted.status})`);
      // The gate before anything the post says (review pass 5: a malformed post was answered 400 first), and the page's
      // data a 404 too — SvelteKit's error node, the request itself 200.
      const malformed = await pin("not-an-id", "");
      // As a script's own post asks (x-sveltekit-action): the action's answer alone, no load after it to 404 the page.
      const asJson = await fetch(`${BASE}${NOTES_PATH}?/pin`, { method: "POST", redirect: "manual", headers: headers({ ...FORM, accept: "application/json", "x-sveltekit-action": "true" }), body: new URLSearchParams({ thought_id: "not-an-id", note: "" }).toString() });
      const asJsonBody = await asJson.text();
      const offData = await get(`${NOTES_PATH}/__data.json`);
      let dataStatus = 0;
      try { dataStatus = ((JSON.parse(offData.html) as { nodes?: ({ type?: string; status?: number } | null)[] }).nodes ?? []).find((n) => n?.type === "error")?.status ?? 0; } catch { /* asserted below */ }
      assert(guiNotFound(malformed) && asJson.status === 404 && /"type":"error"/.test(asJsonBody) && dataStatus === 404, `…a malformed pin is the GUI's 404 as well, a script's own post of it the action's 404 error, and the page's data an error of 404 (${malformed.status}, ${asJson.status} ${asJsonBody.slice(0, 60)}, ${dataStatus})`);
    }
    await signOut();
    if (READ_KEY) {
      const r = await signIn(READ_KEY);
      const [h, p] = [await get("/"), await get(NOTES_PATH)];
      assert(r.status === 303 && h.status === 200 && !namesNotes(h.html) && guiNotFound(p), `…nor the read key's, its page the GUI's 404 (${r.status}, ${p.status})`);
      await signOut();
    }
    return;
  }
  const who = /data-testid="who">([^<·]+)·/.exec(home.html)?.[1].trim() ?? "";
  assert(namesNotes(home.html), "the example plugin on: the write key's nav names Notes");
  const page = await get(NOTES_PATH);
  const recent = [...(/data-testid="recent"[\s\S]*?<\/ul>/.exec(page.html)?.[0] ?? "").matchAll(/notes\?thought=([0-9a-f-]{36})"/g)].map((m) => m[1]);
  assert(page.status === 200 && page.html.includes('data-testid="plugin"') && recent.length > 0, `…its page renders the plugin's newest thoughts through example_recent (${page.status}, ${recent.length} listed)`);
  const thought = recent[0] ?? NO_THOUGHT;
  const before = await get(`${NOTES_PATH}?thought=${thought}`);
  assert(before.status === 200 && before.html.includes('data-testid="pin"'), `…a thought's notes, with a pin form for the write key (${before.status})`);
  const upper = await get(`${NOTES_PATH}?thought=${thought.toUpperCase()}`);
  assert(upper.status === 200 && pinFormOf(upper.html).fields.thought_id === thought, `…an id in capitals reads as the same thought, written back in lower case (${upper.status})`);
  const badId = await get(`${NOTES_PATH}?thought=not-an-id`);
  assert(badId.status === 200 && badId.html.includes('data-testid="bad-id"'), `…and an address naming no thought id says so (${badId.status})`);
  const data = await get(`${NOTES_PATH}/__data.json?thought=${thought}`);
  assert(listKeys(data.html, "recent") === "at,id,type", `…its data lists each thought by its shown fields alone (${listKeys(data.html, "recent")})`);
  const { leaked } = await keyIn([page, before, data], WRITE_KEY!);
  assert(!leaked, "…and neither the page, its data nor its scripts hold the key");
  if (!writes) {
    console.log("  ·  no --notes on: the pin arms skipped");
    await signOut();
    return;
  }
  // The note as a browser's textarea sends it: line breaks as CRLF, 2,000 characters once read as LF and trimmed, so the
  // break's two characters and the spaces around it are counted as the field and add_note count them (review pass 1).
  const stamp = String(Date.now());
  const lines = [`Pinned by the GUI smoke <b>${stamp}</b> & kept as typed.`, "x".repeat(600), "y".repeat(600)];
  lines.push("z".repeat(2000 - lines.join("\n").length - 1));
  const note = lines.join("\n");
  // Posted as the page's own form, its hidden thought id and its action as rendered.
  const form = pinFormOf(before.html);
  assert(form.fields.thought_id === thought && form.action.startsWith(`/dashboard${NOTES_PATH}?thought=${thought}&/pin`), `…its pin form carries the thought and posts to its own action (${form.action})`);
  const posted = await fetch(`${ORIGIN}${form.action}`, { method: "POST", redirect: "manual", headers: headers(FORM), body: new URLSearchParams({ ...form.fields, note: `  ${lines.join("\r\n")}  ` }).toString() });
  const pinned = { status: posted.status, location: posted.headers.get("location") ?? "", html: "", headers: posted.headers };
  await posted.text();
  assert(pinned.status === 303 && pinned.location === `/dashboard${NOTES_PATH}?thought=${thought}#pin`, `…the write key pins a note of 2,000 characters sent with CRLF breaks and spaces around it: 303 back to the thought's notes (${pinned.status} → ${pinned.location})`);
  const after = await get(`${NOTES_PATH}?thought=${thought}`);
  const escaped = note.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
  const mine = notesListed(after.html).filter((li) => li.includes(`>${escaped}<`));
  // The key's name as the by-line starts, not anywhere in the item: a short name is in many a class (review pass 2).
  assert(notesListed(after.html).length === notesListed(before.html).length + 1 && mine.length === 1 && who !== "" && mine[0].includes(`>${who} · `), `…and the thought's notes list it once — trimmed, its breaks LF, escaped — by the key's name (${notesListed(before.html).length} → ${notesListed(after.html).length})`);
  // The data after the pin, so a brain with no note before still holds the notes' shape (review pass 2: CI's never did).
  const withNote = await get(`${NOTES_PATH}/__data.json?thought=${thought}`);
  assert(listKeys(withNote.html, "notes") === "at,by,id,note", `…its data lists each note by its shown fields alone (${listKeys(withNote.html, "notes")})`);
  const long = "w".repeat(2001);
  const [empty, tooLong, nul, nowhere] = [await pin(thought, "   "), await pin(thought, ` ${long} `), await pin(thought, "a\u0000b"), await pin(NO_THOUGHT, "a note on nothing")];
  assert(empty.status === 400 && shownRefusal(empty.html, "Write the note first"), `…an empty note is refused beside the form (${empty.status})`);
  assert(tooLong.status === 400 && shownRefusal(tooLong.html, "A note is at most 2,000 characters; this one is 2,001") && new RegExp(`<textarea[^>]*>\\s?${long}\\s?</textarea>`).test(tooLong.html), `…a note of 2,001 once trimmed is refused beside the form, the note kept in it (${tooLong.status})`);
  assert(nul.status === 400 && shownRefusal(nul.html, "A note cannot hold a NUL"), `…a note holding a NUL is refused in words, not the core's 500 (${nul.status})`);
  assert(nowhere.status === 404 && nowhere.html.includes("holds no thought with that id"), `…a note on a thought the brain does not hold is refused in words (${nowhere.status})`);
  const unchanged = notesListed((await get(`${NOTES_PATH}?thought=${thought}`)).html).length;
  assert(unchanged === notesListed(after.html).length, `…none of them pinned (${unchanged})`);
  // The write's answers too: the pin's redirect, the refusals' pages, the notes after it and their data (review pass 5).
  assert(!(await keyIn([pinned, after, withNote, empty, tooLong, nul, nowhere], WRITE_KEY!)).leaked, "…and no answer of the pin's, its refusals' or the notes after it holds the key");
  await signOut();
  if (READ_KEY) {
    const r = await signIn(READ_KEY);
    const [h, p] = [await get("/"), await get(`${NOTES_PATH}?thought=${thought}`)];
    assert(r.status === 303 && namesNotes(h.html) && p.status === 200 && notesListed(p.html).some((li) => li.includes(`>${escaped}<`)) && !p.html.includes('data-testid="pin"'), `the read key's nav names Notes, and its page lists the note with no pin form (${r.status}, ${p.status})`);
    const refused = await pin(thought, "a read key's note");
    const again = await get(`${NOTES_PATH}?thought=${thought}`);
    assert(refused.status === 403 && shownRefusal(refused.html, "This key cannot pin notes") && notesListed(again.html).length === notesListed(p.html).length, `…and its pin is refused, said on the page, with nothing pinned (${refused.status})`);
    assert(!(await keyIn([h, p, refused, again], READ_KEY)).leaked, "…and none of the read key's pages or answers holds its key");
    await signOut();
  }
}
const finish = () => {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
};
if (NOTES_ONLY) {
  await notesArm();
  finish();
}

// Signed out.
{
  for (const p of PAGES) {
    const r = await get(p);
    assert(toSignin(r), `signed out, ${p} redirects to /signin (${r.status} → ${r.location})`);
  }
  const out = await signOut();
  assert(out.status === 303 && out.headers.get("location") === "/dashboard/signin", `signed out, sign-out redirects to /signin (${out.status})`);
  const health = await get("/health");
  assert(health.status === 200 && health.html.trim() === "ok", `/health answers ok signed out (${health.status})`);
  const signin = await get("/signin");
  assert(signin.status === 200 && signin.html.includes('name="key"'), `/signin offers key sign-in (${signin.status})`);
  assert(/content-security-policy/i.test([...signin.headers.keys()].join(" ")) && signin.headers.get("x-frame-options") === "DENY", "…with a Content-Security-Policy, and no framing");
  // same-origin, never no-referrer: under no-referrer a browser posts a plain form with `Origin: null`, which
  // the GUI's origin check refuses, and sign-out — a form with no script — failed in every browser (review pass 1).
  // This smoke sets Origin itself, so it holds the header that decides what a browser sends.
  assert(signin.headers.get("referrer-policy") === "same-origin", `…and Referrer-Policy same-origin, so a browser's form post carries its origin (${signin.headers.get("referrer-policy")})`);
  const nullOrigin = await fetch(`${BASE}/signin`, { method: "POST", redirect: "manual", headers: { ...FORM, origin: "null" }, body: new URLSearchParams({ key: WRITE_KEY }).toString() });
  assert(nullOrigin.status === 403, `…since a form posted with Origin null is refused (${nullOrigin.status})`);
}

// Keys the brain must not take.
{
  const wrong = await signIn("not-a-key");
  assert(wrong.status === 401 && cookie === "", `a wrong key is refused at /signin with 401 and no cookie (${wrong.status})`);
  assert(wrong.html.includes("The brain refused that access key"), "…and the page says the brain refused it");
  if (CAPTURE_KEY) {
    const cap = await signIn(CAPTURE_KEY);
    assert(cap.status === 403 && cookie === "", `a capture-only key is refused at /signin with 403 and no cookie (${cap.status})`);
    assert(cap.html.includes("This key cannot read"), "…and the page says why");
  } else {
    console.log("  ·  no --capture-key: the capture-key arm skipped");
  }
  // A cookie the server never issued: random, and the key itself as the value.
  for (const [value, what] of [["A".repeat(43), "a random value"], [WRITE_KEY, "the write key itself"]] as const) {
    cookie = `${COOKIE}=${value}`;
    const r = await get("/");
    assert(toSignin(r) && /Max-Age=0/i.test(lastSetCookie) && attributesHold(lastSetCookie), `a cookie holding ${what} is no session: / redirects to /signin and the cookie is dropped with the session's attributes (${r.status}; ${redacted(lastSetCookie)})`);
    cookie = "";
  }
  const cross = await fetch(`${BASE}/signin`, { method: "POST", redirect: "manual", headers: { ...FORM, origin: "https://elsewhere.example" }, body: new URLSearchParams({ key: WRITE_KEY }).toString() });
  takeCookie(cross);
  assert(cross.status === 403 && cookie === "", `a sign-in posted from another origin is refused, with no cookie (${cross.status})`);
}

// The write key.
let thoughtId = "";
let thoughtText = "";
let thoughtPage = "";
let searchWord = "";
{
  const r = await signIn(WRITE_KEY);
  assert(r.status === 303 && r.location === "/dashboard/", `the write key signs in: 303 to /dashboard/ (${r.status} → ${r.location})`);
  assert(cookie !== "" && attributesHold(lastSetCookie) && /Max-Age=86400/.test(lastSetCookie), `…its cookie scoped to /dashboard, HttpOnly, SameSite=Lax, a day, Secure ${https ? "on https" : "not on plain HTTP"} (${redacted(lastSetCookie)})`);
  assert(!cookie.includes(WRITE_KEY) && !lastSetCookie.includes(WRITE_KEY), "…and it does not hold the key");
  const sessionCookie = cookie;

  const home = await get("/");
  assert(home.status === 200 && home.html.includes('data-testid="who"') && home.html.includes("write key"), `the overview renders for the write key and names its scope (${home.status})`);
  const total = /data-testid="total">([\d,.\s]+)</.exec(home.html)?.[1];
  assert(total !== undefined, `…with the brain's total from the REST core (${total ?? "none"})`);
  assert(home.headers.get("cache-control") === "no-store" && home.headers.get("referrer-policy") === "same-origin", "…no-store, so no copy is kept, and Referrer-Policy same-origin");
  thoughtId = /href="\/dashboard\/thoughts\/([0-9a-f-]{36})"/.exec(home.html)?.[1] ?? "";
  // The thought links are not preloaded on hover: each open is a `fetch`, which the core logs as a click-through (review pass 1).
  if (thoughtId) assert(/data-testid="recent"[^>]*data-sveltekit-preload-data="off"/.test(home.html), "…its thought links not preloaded on hover (each open is a logged fetch)");

  const status = await get("/status");
  const version = /data-testid="version">([^<]+)</.exec(status.html)?.[1];
  assert(status.status === 200 && /^\d+\.\d+\.\d+/.test(version ?? ""), `the status page renders the server's version (${status.status}: ${version ?? "none"})`);
  assert(/data-testid="migrations">\s*\d+ applied/.test(status.html), "…and the ledger's highest migration, in brain_info's words");

  if (thoughtId) {
    const t = await get(`/thoughts/${thoughtId}`);
    thoughtPage = t.html;
    assert(t.status === 200 && t.html.includes('data-testid="text"') && t.html.includes(thoughtId), `a thought's page renders its text and id (${t.status})`);
    // Its text, for search to find it by (PR 2a): the page's, unescaped, and its longest word for the exact-text search.
    thoughtText = (/data-testid="text">([^<]*)</.exec(t.html)?.[1] ?? "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&").trim();
    searchWord = thoughtText.split(/[^A-Za-z0-9]+/).sort((x, y) => y.length - x.length)[0] ?? "";
    // Rendered on the server alone, so its text rides once (review pass 4: twice, with the hydration data).
    assert(!t.html.includes("<script"), "…with no script, so its text is in the page once");
    // The ingested notice exactly where the thought's trust is ingested, before its text (SMD-1724; CI's capture is one).
    const ingested = /<dt[^>]*>trust<\/dt>\s*<dd[^>]*>ingested</.test(t.html);
    const notice = t.html.indexOf('data-testid="notice"');
    assert(ingested === (notice >= 0) && (notice < 0 || notice < t.html.indexOf('data-testid="text"')), `…and the ingested notice ${ingested ? "before its text" : "absent"}, its trust ${ingested ? "ingested" : "otherwise"}`);
    if (REQUIRE_INGESTED) assert(ingested, "…an ingested thought, as --require-ingested asks, so the notice arm is driven");
  } else if (REQUIRE_THOUGHT) {
    bad("the overview lists no thought, and --require-thought asks for one: the thought page went undriven");
  } else {
    console.log("  ·  the brain holds no thought: the thought page's arm skipped");
  }

  // Browse (PR 2a): every thought a page of one at a time, by the pages' own Next links, in each order.
  const count = Number((total ?? "0").replace(/[^\d]/g, ""));
  if (REQUIRE_PAGES && count < 3) bad(`the brain holds ${count} thought(s), and --require-pages asks for three: browse, the cut trail and search went undriven past their first pages`);
  const browse = await get("/thoughts");
  assert(browse.status === 200 && browse.html.includes('data-testid="filters"') && (count === 0 || listedIds(browse.html, "browse").length > 0), `browse renders its filters and lists thoughts from the REST core (${browse.status})`);
  assert(count === 0 || /data-testid="browse"[^>]*data-sveltekit-preload-data="off"/.test(browse.html), "…its thought links not preloaded on hover");
  if (count > 0 && count <= 50) {
    const newest = await walkBrowse("/thoughts?limit=1");
    const oldest = await walkBrowse("/thoughts?limit=1&sort=oldest");
    const ids = newest.flatMap((p) => p.ids);
    const back = oldest.flatMap((p) => p.ids);
    assert(newest.every((p) => p.ids.length === 1) && ids.length === count && new Set(ids).size === count, `browse newest first, a page of one: ${newest.length} pages, each thought once, the overview's ${count} in all (${ids.length} listed, ${new Set(ids).size} distinct)`);
    assert(back.join() === [...ids].reverse().join(), `…and oldest first, the same thoughts in reverse (${back.length})`);
    if (newest.length >= 2) {
      // Previous from the second page is the first, which First page would repeat, so it is not offered there.
      const second = newest[1].html;
      const prev = await get(linkOf(second, "previous"));
      assert(listedIds(prev.html, "browse")[0] === ids[0] && linkOf(second, "first") === "", `…Previous from the second page is the first page (${listedIds(prev.html, "browse")[0] === ids[0]}), with no separate First page link`);
    }
    if (newest.length >= 3) {
      const third = newest[2].html;
      const [prev, first] = [await get(linkOf(third, "previous")), await get(linkOf(third, "first"))];
      assert(listedIds(prev.html, "browse")[0] === ids[1] && listedIds(first.html, "browse")[0] === ids[0], "…from the third, Previous is the second page and First page the first");
    }
    if (newest.length >= 2) {
      // A trail cut at its 20 cursors, spent: the page before is lost, so there is no Previous, only First page (review pass 1)
      // — on the walk's last page, where nothing else would carry the pager (review pass 3: CI's brain, it was hidden).
      // Its own trail stripped, so the cut is spent there: only the page's cursor and the mark (review pass 3).
      const last = new URL(newest[newest.length - 1].path, "http://x");
      last.searchParams.delete("back");
      last.searchParams.set("cut", "1");
      const spent = await get(`${last.pathname}${last.search}`);
      assert(linkOf(spent.html, "previous") === "" && linkOf(spent.html, "first") === "/thoughts?limit=1", `…on a cut trail spent, no Previous, and First page the way back (${linkOf(spent.html, "previous") || "none"}, ${linkOf(spent.html, "first")})`);
    }
    // A filter keeps its rows: trust at least ingested lists the thoughts that carry a trust word, each showing it, and
    // leaves out those with none (a capture through an unclassified key records none: CI's untrusted capture).
    const trusted = await get("/thoughts?min_trust=ingested&limit=100");
    const metas = [...trusted.html.matchAll(/<div class="text-xs text-text-muted[^"]*">([^<]*)<\/div>/g)].map((m) => m[1].trim());
    const drivenTrusted = /<dt[^>]*>trust<\/dt>\s*<dd[^>]*>(?:operator|agent|ingested)</.test(thoughtPage);
    assert(trusted.status === 200 && metas.every((m) => / · (?:operator|agent|ingested)(?: ·|$)/.test(m)) && listedIds(trusted.html, "browse").includes(thoughtId) === drivenTrusted && (REQUIRE_PAGES ? metas.length < count : true),
      `browse at trust ingested and above lists ${metas.length} of ${count}, each with its trust, the driven thought ${drivenTrusted ? "among them" : "(no trust) left out"}`);
    // SMD-5527: a metadata key lists the thoughts whose metadata holds it, whatever its value, a page of one at a time by
    // the pages' own Next links, each keeping the key in its address and its field. Every thought with a trust word holds
    // `trust`, and the driven thought does exactly where its page shows a trust row (fetch gives the metadata as stored).
    const holdsTrust = /<dt[^>]*>trust<\/dt>/.test(thoughtPage);
    const byKey = await walkBrowse("/thoughts?has_metadata=trust&limit=1");
    const keyed = byKey.flatMap((p) => p.ids);
    const keyKept = (p: { path: string; html: string }) =>
      new URL(p.path, "http://x").searchParams.get("has_metadata") === "trust" && /name="has_metadata" value="trust"/.test(p.html) && linkOf(p.html, "clear") === "/thoughts?limit=1";
    assert(byKey.length > 0 && byKey.every((p) => p.ids.length <= 1 && keyKept(p)) && new Set(keyed).size === keyed.length && keyed.every((k) => ids.includes(k))
        && listedIds(trusted.html, "browse").every((k) => keyed.includes(k)) && keyed.includes(thoughtId) === holdsTrust,
      `browse by the metadata key trust walks ${byKey.length} page(s) of one by Next, each keeping the key in its address and its field, listing ${keyed.length} of the ${count} thoughts once each: every one with a trust word, the driven thought ${holdsTrust ? "among them" : "(no trust key) left out"}`);
  } else if (count > 50) {
    if (REQUIRE_PAGES) bad(`the brain holds ${count} thoughts, past the 50 the walk reads, and --require-pages asks for the walk`);
    else console.log(`  ·  the brain holds ${count} thoughts: browse's walk of every page skipped`);
  }
  // A cursor the core refuses is a 400 in the GUI's words, with the way back to the first page — never a fault.
  const refused = await get("/thoughts?after=AAAAAAAAAAAA");
  assert(refused.status === 400 && refused.html.includes("not one the brain reads") && refused.html.includes('data-testid="restart"'), `a browse cursor the core refuses is a 400 in words, offering the first page (${refused.status})`);
  // …and the way back keeps the list's filters and size, the cursor dropped (SMD-4650: it was the bare path, so a
  // filtered list came back unfiltered at the default size).
  const refusedFiltered = await get("/thoughts?topic=x&limit=50&after=AAAAAAAAAAAA");
  assert(refusedFiltered.status === 400 && wayBack(refusedFiltered.html) === "/dashboard/thoughts?topic=x&limit=50",
    `…from a filtered list, the first page of the same filters and size (${refusedFiltered.status}, ${wayBack(refusedFiltered.html) || "no link"})`);
  // A metadata key no thought holds lists none, the key kept in its field; one the core refuses (a space, 65 characters,
  // not ASCII, a NUL) is the core's 400 in words, its way back the first page of the other filters without it (SMD-5527).
  // The NUL is sent as given, as the others are: the schema's rule refuses it before any query, so it is a 400, never
  // the 500 a NUL in a text filter would meet (SMD-2534), and a key with one dropped would list another key's thoughts.
  const unheld = await get("/thoughts?has_metadata=smd-5527.held-by-none");
  assert(unheld.status === 200 && listedIds(unheld.html, "browse").length === 0 && unheld.html.includes("No thought matches these filters.")
      && /name="has_metadata" value="smd-5527.held-by-none"/.test(unheld.html) && linkOf(unheld.html, "clear") === "/thoughts",
    `browse by a metadata key no thought holds lists none, the key in its field and Clear filters offered (${unheld.status}, ${listedIds(unheld.html, "browse").length} listed)`);
  const badKeys: { status: number; html: string }[] = [];
  for (const k of ["a%20b", "k".repeat(65), "%C3%A9", "gm%00ail"]) badKeys.push(await get(`/thoughts?topic=x&has_metadata=${k}&limit=50`));
  assert(badKeys.every((r) => r.status === 400 && r.html.includes("That metadata key is not one the brain takes") && wayBack(r.html) === "/dashboard/thoughts?topic=x&limit=50"),
    `…and by one the core refuses is a 400 in words, the way back keeping the other filters without the key (${badKeys.map((r) => `${r.status} ${wayBack(r.html) || "no link"}`).join(", ")})`);
  // NUL, which no Postgres text holds, never reaches the core from a text filter or a query: dropped, not a 500 (review
  // pass 1). A metadata key is the one filter that sends it, for the schema's refusal, held above (SMD-5527).
  const [nulFilter, nulQuery] = [await get("/thoughts?type=%00"), await get("/search?q=a%00b&mode=text")];
  assert(nulFilter.status === 200 && nulQuery.status === 200, `a NUL in a browse filter or a search query is dropped, not the core's 500 (${nulFilter.status}, ${nulQuery.status})`);
  // Clear filters keeps the order and the size, and drops the filters alone (review pass 1).
  const kept = await get("/thoughts?type=nothing-holds-this&sort=oldest&limit=7");
  assert(linkOf(kept.html, "clear") === "/thoughts?sort=oldest&limit=7", `Clear filters keeps the order and the page size (${linkOf(kept.html, "clear")})`);

  // Search (PR 2a): the driven thought found by a word of its own, by exact text and by meaning.
  const search = await get("/search");
  assert(search.status === 200 && search.html.includes('data-testid="search-form"') && !search.html.includes('data-testid="hits"'), `search renders its form, and with no query reads nothing (${search.status})`);
  if (thoughtText) {
    const text = await get(`/search?q=${encodeURIComponent(searchWord)}&mode=text`);
    assert(text.status === 200 && listedIds(text.html, "hits").includes(thoughtId) && /data-testid="total">\d/.test(text.html), `search by exact text for "${searchWord}" finds the driven thought, and says how many hold it (${text.status})`);
    const meaning = await get(`/search?q=${encodeURIComponent(thoughtText.slice(0, 200))}`);
    assert(meaning.status === 200 && listedIds(meaning.html, "hits").includes(thoughtId), `search by meaning for the thought's own words finds it (${meaning.status}${meaning.html.includes('data-testid="vectorless"') ? ", without a vector" : ""})`);
    assert(/data-testid="hits"[^>]*data-sveltekit-preload-data="off"/.test(text.html), "…its hit links not preloaded on hover");
    // By exact text the query goes as given, its spaces kept: the word and three spaces is not the word (review pass 1;
    // the keyword search is untrimmed by design, migration 012).
    const spaced = await get(`/search?q=${encodeURIComponent(`${searchWord}   `)}&mode=text`);
    assert(spaced.status === 200 && !listedIds(spaced.html, "hits").includes(thoughtId) && spaced.html.includes(`value="${searchWord}   "`), `search by exact text sends the query untrimmed: "${searchWord}" and three spaces does not find the thought, and the field keeps them`);
  }
  if (count >= 2) {
    // A letter nearly every thought holds, a match a page: Next moves on, Previous comes back.
    const one = await get("/search?q=e&mode=text&limit=1");
    const next = linkOf(one.html, "next");
    const two = next ? await get(next) : undefined;
    const prev = two ? await get(linkOf(two.html, "previous")) : undefined;
    const [a, b] = [listedIds(one.html, "hits")[0], two ? listedIds(two.html, "hits")[0] : undefined];
    assert(Boolean(a && b && a !== b && prev && listedIds(prev.html, "hits")[0] === a), `search by exact text pages a match at a time: Next is another, Previous the first again (${Boolean(next)})`);
  }

  // The change feed (PR 2b): the driven thought's capture among the most recent, then every change from a start a page
  // of one at a time by the page's own Next, each once; a start the core cannot read is a 400 in words.
  const changes = await get("/changes");
  const changeIds = (html: string) => [...html.matchAll(/data-change="([0-9a-f-]{36})"/g)].map((m) => m[1]);
  assert(changes.status === 200 && (!thoughtId || listedIds(changes.html, "changes").includes(thoughtId)) && /captured by/.test(changes.html), `the change feed lists the most recent changes, the driven thought's capture among them (${changes.status}, ${changeIds(changes.html).length})`);
  if (REQUIRE_PAGES || count > 1) {
    const walked: string[] = [];
    let path = "/changes?since=2000-01-01&limit=1";
    let pages = 0;
    let lastStatus = 200;
    while (path && pages < 60) {
      const r = await get(path);
      lastStatus = r.status;
      if (r.status !== 200) break;
      walked.push(...changeIds(r.html));
      pages++;
      path = linkOf(r.html, "next");
    }
    const recent = changeIds(changes.html);
    // Ended at its last page — no Next — and not at a page that failed (review pass 1: a big brain's walk hid one).
    assert(pages >= 2 && lastStatus === 200 && path === "" && new Set(walked).size === walked.length && (recent.length >= 50 || walked.join() === recent.join()), `…from a start, a change at a time by Next: ${pages} pages, each change once${recent.length < 50 ? ", the same changes as the most recent" : ""} (${walked.length})`);
  }
  const badSince = await get("/changes?since=not-a-time");
  assert(badSince.status === 400 && badSince.html.includes("not a time the brain reads") && badSince.html.includes('data-testid="restart"'), `a start the change feed cannot read is a 400 in words, the newest changes a link away (${badSince.status})`);
  // …and the way back keeps the feed's filters and size, the start dropped (SMD-4650).
  const badSinceFiltered = await get("/changes?since=not-a-time&agent=k&action=delete&limit=10");
  assert(badSinceFiltered.status === 400 && wayBack(badSinceFiltered.html) === "/dashboard/changes?agent=k&action=delete&limit=10",
    `…from a filtered feed, the newest changes of the same filters and size (${badSinceFiltered.status}, ${wayBack(badSinceFiltered.html) || "no link"})`);
  // Next carries the page's cursor as `after`, never in `since`, which the form shows: a new filter starts again (review pass 1).
  const firstNext = linkOf((await get("/changes?since=2000-01-01&limit=1")).html, "next");
  // …and keeps the typed start beside it, so the form still shows it and a new filter after Next starts from it (review pass 2).
  assert(/[?&]after=[0-9a-f-]{36}/.test(firstNext) && !/[?&]since=[0-9a-f]{8}-/.test(firstNext) && /[?&]since=2000-01-01(&|$)/.test(firstNext), `…Next carries the cursor as after, not in since, and keeps the typed start (${firstNext.replace(/[0-9a-f-]{36}/, "<cursor>")})`);
  // A filter that matches nothing says so, and does not read as an empty brain (review pass 1).
  const none = await get("/changes?agent=no-key-has-this-name-pr2b");
  assert(none.status === 200 && none.html.includes("No change matches these filters"), `a change-feed filter matching nothing says so (${none.status})`);
  // A query-log start the core once took and Postgres did not is now the core's refusal, in words: not a 500 (review pass 1).
  const looseSince = await get("/query-log?since=1");
  assert(looseSince.status === 400 && looseSince.html.includes("not a time the brain reads"), `a query-log start of "1" is a 400 in words, not the store's 500 (${looseSince.status})`);
  // …with the most recent searches a link away, at the size asked for, the start dropped (SMD-4650).
  const looseSinceSized = await get("/query-log?since=1&limit=7");
  assert(looseSinceSized.status === 400 && wayBack(looseSinceSized.html) === "/dashboard/query-log?limit=7",
    `…from a page of another size, the most recent searches at that size (${looseSinceSized.status}, ${wayBack(looseSinceSized.html) || "no link"})`);
  const deletes = await get("/changes?action=delete");
  assert(deletes.status === 200 && !/captured by/.test(deletes.html), `…and the kinds filter keeps its kind: deletions alone list no capture (${deletes.status})`);

  // The worker queue, the proposals and the query log (PR 2b): each renders from the core, its rows or its empty words.
  const workers = await get("/workers");
  const pools = workers.html.includes('data-testid="pools"');
  assert(workers.status === 200 && (pools || (!REQUIRE_ROWS && workers.html.includes('data-testid="empty"'))), `the worker queue renders its pools${REQUIRE_ROWS ? " (--require-rows: CI queued one)" : " or says none is queued"} (${workers.status}, ${pools ? "rows" : "empty"})`);
  const proposals = await get("/proposals?status=all&limit=5");
  const proposed = proposals.html.includes('data-testid="proposals"');
  assert(proposals.status === 200 && (proposed || (!REQUIRE_ROWS && proposals.html.includes('data-testid="empty"'))), `the proposals render${REQUIRE_ROWS ? " (--require-rows: CI recorded two, one of them on the settled parts' pair)" : ", or say there are none"} (${proposals.status}, ${proposed ? "rows" : "empty"})`);
  assert(/data-testid="proposals"[^>]*data-sveltekit-preload-data="off"/.test(proposals.html) || proposals.html.includes('data-testid="empty"'), "…their thought links not preloaded on hover");
  // The settled parts (SMD-4446 PR 3d-1): the listing's rows, or its empty words. A row shows each thought of its pair
  // with the quote the part takes from it in that thought's text and, for this key, a write key, the part's own
  // decision form (PR 3d-2: until then the page listed and offered no decision). Each part is
  // read alone (review pass 1: the page as a whole held "one holds, one shows" for markup that said one word twice).
  // What the markup prints for each state a part can be in is dashboard/test-parts-page.ts's to hold, offline; here
  // the page is driven on a real stack, for the two parts CI plants.
  const parts = await get("/parts?status=all&limit=5");
  // An element is read by its tag, with its test id. A thought's text, a judge's reason or a reviewer's note can say
  // this page's labels or quote its marks, and none of them can hold a "<", which the page escapes (review pass 2:
  // labels and marks counted over a part's whole item failed a correct page whose reason said "shows it").
  // Review pass 7: so is every mark of this page. Three reads asked whether a mark stands anywhere in the document:
  // the empty words', the list's with its preload attribute, and the count's. A reason that quotes one satisfied
  // each, on a page with no such element.
  const marked = (html: string, id: string) => [...html.matchAll(new RegExp(`<[a-z]+ [^<>]*data-testid="${id}"[^<>]*>`, "g"))].length;
  /** What the element with this test id says: its text, without the tags inside it. */
  const saidBy = (html: string, id: string) => (new RegExp(`<[a-z]+ [^<>]*data-testid="${id}"[^<>]*>([\\s\\S]*?)</(?:div|p)>`).exec(html)?.[1] ?? "").replace(/<[^<>]+>/g, "").replace(/\s+/g, " ").trim();
  /** Each part's own markup, by its id: from its item's start to the next part's, or the list's end, without the comments Svelte leaves between a text and a value. */
  const partBlocks = (html: string) => {
    const at = [...html.matchAll(/<li[^>]*id="part-([0-9a-f-]{36})"/g)];
    return at.map((m, i) => ({ id: m[1], html: html.slice(m.index ?? 0, i + 1 < at.length ? (at[i + 1].index ?? html.length) : html.indexOf("</ol>", m.index ?? 0)).replace(/<!--[\s\S]*?-->/g, "") }));
  };
  const partIds = (html: string) => partBlocks(html).map((b) => b.id);
  const listed = partBlocks(parts.html);
  const partsListed = marked(parts.html, "parts") === 1;
  const quotesIn = [...parts.html.matchAll(/<div data-testid="quote" data-state="in">/g)].length;
  assert(parts.status === 200 && (partsListed || (!REQUIRE_ROWS && marked(parts.html, "empty") === 1)) && navOf(home.html).includes('href="/dashboard/parts"'),
    `the settled parts render${REQUIRE_ROWS ? " (--require-rows: CI recorded two)" : ", or say there are none"}, and the nav names their page (${parts.status}, ${partsListed ? `${listed.length} rows` : "empty"})`);
  assert(partsListed ? /<ol [^<>]*data-testid="parts"[^<>]*data-sveltekit-preload-data="off"/.test(parts.html) : marked(parts.html, "empty") === 1, "…their thought links not preloaded on hover");
  // Each side by its own first line: its label, and whether it holds the statement or shows it, which its tag says too.
  const sidesIn = (html: string) => [...html.matchAll(/<div [^<>]*data-testid="side" data-holds="(true|false)"[^<>]*>\s*<div [^<>]*>([^<]*)<\/div>/g)].map((m) => ({ holds: m[1] === "true", head: m[2] }));
  const eachPart = listed.every((b) => { const sides = sidesIn(b.html); return sides.length === 2 && marked(b.html, "side") === 2 && sides.filter((x) => x.holds).length === 1
    && sides[0].head.startsWith("older (A) · ") && sides[1].head.startsWith("newer (B) · ") && sides.every((x) => x.head.endsWith(x.holds ? " · holds the statement" : " · shows it")) && marked(b.html, "quote") === 2; });
  // The page's own forms: what stands in the layout's <main>, where a page is rendered (the header's sign-out form is
  // the layout's). Review pass 7: "no decision's form" asked for no POST form that holds a field named `id`, so a
  // decision posted by a field of another name, or by a button's formaction inside the filter's own form, passed
  // it. The page held one form, the filter's, a GET, and no element of it named an action of its own.
  // SMD-4446 PR 3d-2: the page decides a part, and this key is a write key. The page's forms are the filter's and
  // one POST for each part the key may decide, inside that part's own item. The form names its part and the status
  // the row shows, a decided part's with the time of that decision, and each of its buttons names an action of the
  // page's own, accept or reject, with the page's place in it. No other form, and no action named outside those
  // buttons. And the page says above its list what a decision does, in its library's sentence for such a session.
  const mainOf = (html: string) => /<main\b[^<>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? "";
  const formsOf = (html: string) => [...mainOf(html).matchAll(/<form\b[^<>]*>/g)].map((m) => m[0]);
  const reviewOf = (block: string) => /<form method="POST" [^<>]*data-testid="review"[^<>]*>[\s\S]*?<\/form>/.exec(block)?.[0] ?? "";
  const actionsOf = (form: string) => [...form.matchAll(/<button type="submit" formaction="([^"]*)"/g)].map((m) => m[1].replaceAll("&amp;", "&"));
  const reviews = listed.map((b) => ({ id: b.id, form: reviewOf(b.html) })).filter((r) => r.form !== "");
  const DECIDED_WAS = ["accepted", "rejected"];
  const formsHold = formsOf(parts.html).length === 1 + reviews.length && /^<form method="GET" [^<>]*data-testid="filters"/.test(formsOf(parts.html)[0])
    && [...mainOf(parts.html).matchAll(/<[a-z]+ [^<>]*\bformaction=/gi)].length === reviews.reduce((n, r) => n + actionsOf(r.form).length, 0)
    && reviews.every((r) => hidden(r.form, "id") === r.id && ["pending", "stale", ...DECIDED_WAS].includes(hidden(r.form, "was") ?? "") && (hidden(r.form, "was_at") !== undefined) === DECIDED_WAS.includes(hidden(r.form, "was") ?? "")
      && actionsOf(r.form).length >= 1 && actionsOf(r.form).every((a) => a === "?/accept&status=all&limit=5" || a === "?/reject&status=all&limit=5"))
    && saidBy(parts.html.replace(/<!--[\s\S]*?-->/g, ""), "intro") === partsIntro(true);
  assert(formsHold && (!partsListed || (listed.length > 0 && eachPart && (!REQUIRE_ROWS || (listed.length === 2 && quotesIn === 4 && reviews.length === 2)))),
    `…each part with the two thoughts of its pair, the older first, one holding the statement and one showing it, each said on its own side's first line, each with its quote${REQUIRE_ROWS ? ", every quote of the two planted parts found in its thought's text" : ""}; and no form on the page but its filter, a GET, and each part's own decision form, a POST that names its part and the status its row shows, its buttons posting to the page's own actions at the page's place; the page saying above its list what a decision does (${listed.length} parts, ${quotesIn} quotes in place, ${formsOf(parts.html).length} form(s), ${reviews.length} of them a part's)`);
  if (REQUIRE_ROWS) {
    // What CI plants beside the two parts (review pass 1: one state of the page was ever rendered): the second part
    // set stale, so its row alone says why it waits; and a whole-thought proposal on their pair, which each row names
    // by its id, with a link to the proposals page, where that proposal's row is.
    const waiting = listed.filter((b) => marked(b.html, "waits") === 1);
    const wholeIds = listed.map((b) => /<span [^<>]*data-testid="whole-id">([0-9a-f-]{36})</.exec(b.html)?.[1] ?? "");
    const wholeLinks = listed.map((b) => linkOf(b.html, "whole-link"));
    const target = wholeLinks[0] ? await get(wholeLinks[0].replace(/#.*$/, "")) : null;
    // What the pass does with a part that waits is said once, above the list, and the part says why it waits and no
    // more (review pass 2: the sentence stood under every waiting part, as the listing's reply printed it until its
    // own second review).
    // Review pass 4: the sentences are the page's library's own, read from it and held whole. This row typed the key's
    // first and last words, a third copy: the listing reworded the sentence (PR 3a-1's fourth pass), the page
    // followed, and the row failed in CI's stack job with every offline suite green. test-server [40] holds the
    // library's sentences to the listing's, and the page's own test what the markup prints. So too why a part waits,
    // here, and the notice for outside text, below.
    const asText = (s: string) => s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
    const waitsKey = asText(saidBy(parts.html.replace(/<!--[\s\S]*?-->/g, ""), "waits-key"));
    // Review pass 7: and which part carries the wait. The row asked that one of the two does, so with the wait
    // printed under the pending part it passed. CI sets stale the part its newer thought holds (the workflow's
    // `holder = 'newer'`), and each side says in its tag whether it holds the statement.
    const newerHolds = (b: { html: string }) => sidesIn(b.html)[1]?.holds === true;
    assert(waiting.length === 1 && newerHolds(waiting[0]) && listed.filter(newerHolds).length === 1 && asText(saidBy(waiting[0].html, "waits")) === `Waits: ${PART_WAITS.stale}.` && marked(parts.html, "moved") === 0 && marked(parts.html, "decided-by") === 0
        && marked(parts.html, "waits-key") === 1 && waitsKey === PART_WAITS_KEY
        && parts.html.search(/<p [^<>]*data-testid="waits-key"/) < parts.html.search(/<ol [^<>]*data-testid="parts"/),
      `…the part CI set stale, the one its newer thought holds, says why it waits, the pending one does not, and neither is said decided or moved; what the pass does with a part that waits is said once, above the list (${waiting.length} waiting, ${marked(parts.html, "waits-key")} key)`);
    // PR 3d-2: each planted part's form carries the status its row shows, the stale one's stale and the other's
    // pending, neither a time, since neither is decided; and each offers both decisions.
    const wasOf = (b: { html: string }) => `${hidden(reviewOf(b.html), "was")}${hidden(reviewOf(b.html), "was_at") === undefined ? "" : " at a time"}: ${actionsOf(reviewOf(b.html)).map((a) => a.slice(2, 8)).join("+")}`;
    assert(waiting.length === 1 && wasOf(waiting[0]) === "stale: accept+reject" && listed.filter((b) => b !== waiting[0]).map(wasOf).join() === "pending: accept+reject",
      `…and each planted part's form says what the page showed of it, the stale one stale and the other pending, with no time of a decision, and offers an accept and a reject (${listed.map(wasOf).join(" | ")})`);
    // The link asks for the proposal's own status (review pass 2: for every status, whose 200 most confident hold it
    // less often). Review pass 7: the verdict's words are the library's own, read from it, as the three sentences
    // above are since pass 4 (this row typed the first of the three verdicts', and the empty page's row its words).
    const WHOLE_SAID = `pending (${PART_VERDICT_WORDS.newer_supersedes_older})`;
    assert(wholeIds[0] !== "" && wholeIds.every((w) => w === wholeIds[0]) && wholeLinks.every((l) => l === `/proposals?status=pending&limit=200#proposal-${wholeIds[0]}`)
        && target !== null && target.status === 200 && target.html.includes(`id="proposal-${wholeIds[0]}"`)
        && listed.every((b) => saidBy(b.html, "whole") === `This pair also holds a whole-thought proposal, ${WHOLE_SAID}: proposal ${wholeIds[0]}. The proposals page lists the 200 most confident pending proposals, and has this one if it is among them.`),
      `…each names the whole-thought proposal on its pair by its id, with its status and verdict, and its link opens the proposals page at that status, where that proposal's row is (${wholeIds[0] || "no id"}, ${target?.status ?? "no link"})`);
    // The newer thought of the planted pair is CI's ingested capture: each part says so on that side, before its
    // quote, in the notice every listing gives outside text, marked as a note, and not on the older side. No thought
    // supersedes either.
    // Review pass 7: and its reason's line says so before the reason, above both sides, in the library's words for a
    // pair whose newer thought is outside text. The reason is printed before the sides and may repeat that
    // thought's words, so it stood above the side's own notice.
    const sidesOf = (html: string) => html.split(/<div [^<>]*data-testid="side"/).slice(1);
    const REASON_SAID = reasonSaid([{ label: "older", ingested: false }, { label: "newer", ingested: true }]);
    assert(listed.every((b) => { const [older, newer] = sidesOf(b.html); return older !== undefined && newer !== undefined && marked(older, "ingested") === 0 && marked(newer, "ingested") === 1
        && asText(saidBy(newer, "ingested")) === PART_INGESTED && /<div [^<>]*role="note"[^<>]*data-testid="ingested"/.test(newer)
        && newer.search(/<div [^<>]*data-testid="ingested"/) < newer.search(/<div data-testid="quote"/)
        && marked(b.html, "reason") === 1 && asText(saidBy(b.html, "reason")).startsWith(`${REASON_SAID}: `) && b.html.search(/<div [^<>]*data-testid="reason"/) < b.html.search(/<div [^<>]*data-testid="side"/); })
        && marked(parts.html, "superseded-by") === 0,
      `…each says its newer thought, CI's ingested capture, is outside text before it shows that thought's quote and, on its reason's line, before the reason; says it of no older one; and names no superseding thought where none supersedes (${marked(parts.html, "ingested")} notices)`);
    // No rejected part is planted: the empty page's words, the library's own.
    const none = await get("/parts?status=rejected");
    const EMPTY = partsPage({ status: "rejected", parts: [], cursor: null, remaining: 0, pastCursor: false }, readParts(new URLSearchParams("status=rejected")), "/dashboard/parts").empty;
    assert(none.status === 200 && marked(none.html, "empty") === 1 && EMPTY !== null && asText(saidBy(none.html, "empty")) === EMPTY && marked(none.html, "parts") === 0, `…and a status that lists none says so (${none.status}: ${EMPTY})`);
  }
  // The approvals page (SMD-5658 PR 2b): the open approvals or the empty words, the form that opens a ticket, and the
  // nav naming the page; a ticket the brain holds no copy of said in the page's words, with nothing to approve. What it
  // prints for a ticket with a copy, and its actions, are dashboard/test-approvals-page.ts's to hold, offline: CI's
  // brain holds no board copy.
  const approvalsList = await get("/approvals");
  const approvalsListed = marked(approvalsList.html, "approvals") === 1;
  assert(approvalsList.status === 200 && (approvalsListed || marked(approvalsList.html, "empty") === 1) && marked(approvalsList.html, "ticket-form") === 1
      && navOf(home.html).includes('href="/dashboard/approvals"'),
    `the approvals render, or say there are none, with the form that opens a ticket, and the nav names their page (${approvalsList.status}, ${approvalsListed ? "rows" : "empty"})`);
  const noCopy = await get(`/approvals?ticket=${NO_COPY_TICKET}`);
  assert(noCopy.status === 200 && saidBy(noCopy.html, "copy-problem").startsWith("The brain holds no copy of this ticket") && marked(noCopy.html, "approve") === 0 && marked(noCopy.html, "copy-title") === 0,
    `…a ticket the brain holds no copy of is said so in the page's words, with nothing to approve (${noCopy.status})`);
  // A page of one, then Next: another part, by the core's cursor; the first page offers no First page, the second does
  // and it is the first page's address.
  const partOne = await get("/parts?status=all&limit=1");
  const partNext = linkOf(partOne.html, "next");
  if (REQUIRE_ROWS && !partNext) bad("the settled parts page of one offers Next (--require-rows: CI recorded two parts)");
  if (partNext) {
    const partTwo = await get(partNext);
    assert(partTwo.status === 200 && partIds(partOne.html).length === 1 && partIds(partTwo.html).length === 1 && partIds(partTwo.html)[0] !== partIds(partOne.html)[0]
        && /[?&]after=[A-Za-z0-9_-]+/.test(partNext) && marked(partOne.html, "remaining") === 1 && linkOf(partOne.html, "first") === "" && linkOf(partTwo.html, "first") === "/parts?status=all&limit=1"
        && (!REQUIRE_ROWS || (linkOf(partTwo.html, "next") === "" && marked(partTwo.html, "remaining") === 0)),
      `…a page of one, then Next: another part, by the core's cursor, the first page saying how many follow and offering no First page; the second offers it, at the first page's address${REQUIRE_ROWS ? ", and no Next past the two, nor a count" : ""} (${partTwo.status}, ${partNext.replace(/after=[^&]+/, "after=…")})`);
  }
  // A cursor of another shape starts the list again; one of the core's shape that is none of its cursors is the core's
  // refusal: a 400 in words, the same list's first page a link away, its status and size kept (review pass 1: the words
  // named a way back the page did not offer; review pass 2: the link was the bare path, the pending list at 25).
  const strayCursor = await get("/parts?status=all&limit=1&after=not%20a%20cursor");
  const madeUpCursor = await get("/parts?status=all&limit=1&after=bm90LWEtY3Vyc29y");
  assert(strayCursor.status === 200 && partIds(strayCursor.html).join() === partIds(partOne.html).join()
      && madeUpCursor.status === 400 && madeUpCursor.html.includes("not one the brain reads") && /href="\/dashboard\/parts\?status=all&amp;limit=1" data-testid="restart"/.test(madeUpCursor.html),
    `…an address whose cursor is of another shape lists from the start, and one the core does not read as its own is a 400 in words, offering the first page of the list that was asked for (${strayCursor.status}, ${madeUpCursor.status})`);
  // The proposals page's pages (SMD-3303), against the real core and the GUI's real reader (rest.ts readOrRefused): a
  // page of one, then Next to the end, each proposal once in the listing's order (the list at 200, read whole), the
  // first page saying how many follow and offering no First page, each later page offering it, the last no Next.
  const proposalIds = (html: string) => [...html.matchAll(/<li [^>]*id="proposal-([0-9a-f-]{36})"/g)].map((m) => m[1]);
  const followCount = (html: string) => /data-testid="remaining"[^>]*>([^<]*)</.exec(html)?.[1].trim() ?? "";
  const PROPOSALS_ONE = "/proposals?status=all&limit=1";
  const proposalPages: { path: string; status: number; ids: string[]; html: string }[] = [];
  for (let path = PROPOSALS_ONE; path && proposalPages.length < 50; ) {
    const r = await get(path);
    proposalPages.push({ path, status: r.status, ids: proposalIds(r.html), html: r.html });
    path = r.status === 200 ? linkOf(r.html, "next") : "";
  }
  const proposalsWhole = await get("/proposals?status=all&limit=200");
  const proposalWalk = proposalPages.flatMap((p) => p.ids);
  const lastProposalPage = proposalPages[proposalPages.length - 1];
  if (REQUIRE_ROWS && proposalPages.length < 2) bad("the proposals page of one offers Next (--require-rows: CI recorded two proposals)");
  // A brain of more than 50 proposals (CI's holds two) is walked no further than 50 pages: the walk's row is skipped.
  const walkedToEnd = lastProposalPage?.status === 200 && linkOf(lastProposalPage.html, "next") === "";
  if (proposalPages.length > 1 && !walkedToEnd) console.log(`  ·  the proposals page walked ${proposalPages.length} pages of one and more follow: the walk to the end skipped`);
  if (proposalPages.length > 1 && walkedToEnd) {
    const follow = proposalWalk.length - 1;
    assert(proposalPages.every((p) => p.status === 200 && p.ids.length === 1) && new Set(proposalWalk).size === proposalWalk.length
        && linkOf(proposalsWhole.html, "next") === "" && proposalWalk.join() === proposalIds(proposalsWhole.html).join()
        && proposalPages.slice(1).every((p) => /^\/proposals\?status=all&limit=1&after=[A-Za-z0-9_-]+$/.test(p.path) && linkOf(p.html, "first") === PROPOSALS_ONE)
        && linkOf(proposalPages[0].html, "first") === "" && followCount(proposalPages[0].html) === `${follow} more follow${follow === 1 ? "s" : ""}`
        && linkOf(lastProposalPage.html, "next") === "" && followCount(lastProposalPage.html) === "",
      `the proposals page of one, then Next to the end: ${proposalPages.length} pages by the core's cursor, each proposal once in the listing's order, the first saying how many follow and offering no First page, each later one offering it, the last with no Next (${proposalPages.map((p) => p.status).join(",")}; ${followCount(proposalPages[0].html) || "no count"})`);
  }
  if (proposalPages.length > 1 && proposalPages[1].status === 200) {
    // The status changed in that address, its cursor kept, is the core's REFUSED_CURSOR, said on the page with the first
    // page of the filters the address asks for: a 200, not the error page.
    const changedStatus = await get(proposalPages[1].path.replace("status=all", "status=pending"));
    assert(changedStatus.status === 200 && saidBy(changedStatus.html, "cursor-refused").startsWith("That page link’s place was made in another list (Status “all”")
        && linkOf(changedStatus.html, "first") === "/proposals?limit=1" && proposalIds(changedStatus.html).length === 0 && linkOf(changedStatus.html, "next") === "",
      `…the status changed in a page's address with its cursor kept is the core's refusal, said on the page with the first page of the asked-for list, not the error page (${changedStatus.status}, ${linkOf(changedStatus.html, "first") || "no link"})`);
  }
  // A cursor of another shape lists from the start; one of the core's shape that is none of its cursors is its refusal,
  // said on the page (200) with the same list's first page, its status and size kept.
  const strayProposalCursor = await get(`${PROPOSALS_ONE}&after=not%20a%20cursor`);
  const madeUpProposalCursor = await get(`${PROPOSALS_ONE}&after=bm90LWEtY3Vyc29y`);
  assert(strayProposalCursor.status === 200 && proposalIds(strayProposalCursor.html).join() === (proposalPages[0]?.ids ?? []).join()
      && madeUpProposalCursor.status === 200 && saidBy(madeUpProposalCursor.html, "cursor-refused").startsWith("That page link’s place is not one the brain reads")
      && linkOf(madeUpProposalCursor.html, "first") === PROPOSALS_ONE && proposalIds(madeUpProposalCursor.html).length === 0,
    `…a proposals address whose cursor is of another shape lists from the start, and one the core does not read is its refusal said on the page, with the first page of the list asked for (${strayProposalCursor.status}, ${madeUpProposalCursor.status}, ${linkOf(madeUpProposalCursor.html, "first") || "no link"})`);
  const queryLog = await get("/query-log");
  const logged = searchWord !== "" && queryLog.html.includes(`“${searchWord}”`);
  assert(queryLog.status === 200 && (!REQUIRE_PAGES || logged), `the query log renders${REQUIRE_PAGES ? ", the smoke's own exact-text search in it (CI's stack logs searches)" : ""} (${queryLog.status}${logged ? ", logged" : ""})`);
  // Whose searches the page shows (SMD-5056): the key's own, or every key's to the operator's.
  assert(/data-testid="whose">(Only this key's own searches show here|Every key's searches show here)/.test(queryLog.html), "…saying whose searches it shows: the key's own, or every key's to the operator's");

  // A wrong key posted from a tab still signed in is refused in words, and the session it came from stands (review pass 2).
  const held = cookie;
  const stray = await signIn("not-a-key");
  cookie = held;
  const still = await get("/status");
  assert(stray.status === 401 && stray.html.includes("The brain refused that access key") && still.status === 200, `a wrong key posted while signed in says it was refused (${stray.status}) and the session stands (${still.status})`);

  // The key reaches no page, no header, no script the pages load — the
  // entries SvelteKit imports inline, and every module they import in turn —
  // and none of the data a client-side navigation fetches (__data.json).
  const pages = [home, status, await get("/__data.json"), await get("/status/__data.json"), await get("/thoughts/__data.json"), browse,
    await get(searchWord ? `/search/__data.json?q=${encodeURIComponent(searchWord)}&mode=text` : "/search/__data.json"), search,
    await get("/changes/__data.json"), changes, workers, proposals, queryLog, await get("/parts/__data.json?status=all&limit=5"), parts];
  const { leaked, scripts } = await keyIn(pages, WRITE_KEY);
  assert([2, 3, 4, 6, 8].every((i) => pages[i].status === 200), `the pages' navigation data answers for the session (${[2, 3, 4, 6, 8].map((i) => pages[i].status).join(", ")})`);
  // The overview sends each thought's first line, not its content: ten large thoughts made it 18.8 MB (review pass 4).
  // Held by the data's structure — each listed thought's keys — not by a word, which a thought's own text can hold
  // (review pass 6: a first line reading `content:` failed a search for the word).
  assert(listKeys(pages[2].html, "recent") === "created_at,id,line,superseded,valid", `the overview's data lists each thought as its id, first line, time, flag and window's words alone (${listKeys(pages[2].html, "recent")})`);
  // Browse's and search's the same way (PR 2a): the fields each list shows, never a thought's content.
  assert(listKeys(pages[4].html, "thoughts") === "created_at,id,line,superseded,trust,type,valid", `browse's data lists each thought as its id, first line, time, flag, window's words, type and trust alone (${listKeys(pages[4].html, "thoughts")})`);
  // The change feed's the same way (PR 2b): the core's fields for each change, its text one line.
  assert(listKeys(pages[8].html, "changes") === "action,at,changed,derivation,id,metadataKeys,metadataMore,present,supersedesAfter,supersedesBefore,text,thoughtId,who", `the change feed's data lists each change by its shown fields alone (${listKeys(pages[8].html, "changes")})`);
  assert(searchWord === "" || listKeys(pages[6].html, "hits") === "created_at,exact,id,line,moved,occurrences,score,superseded,trust,valid", `search's data lists each hit by its fields alone (${searchWord === "" ? "no word to search" : listKeys(pages[6].html, "hits")})`);
  // The settled parts' the same way (SMD-4446 PR 3d-1): the page's own fields, each part's, each side's and each
  // quote's, and no other (review pass 1: the sides were never opened). Of a thought's text they hold what the page
  // prints: the part's quote with the context the listing gives, and the thought's first words, a hundred characters
  // at most, so a thought that short rides whole there (review pass 6: this said no thought's text rides whole in
  // any of them).
  const partsShape = shapeOf(pages[13].html, "parts", "sides", "quote");
  assert(pages[13].status === 200 && partsShape.root === "canReview,done,empty,first,here,next,parts,q,remaining"
      && (!partsListed
        ? listKeys(pages[13].html, "parts") === "no items listed"
        : listKeys(pages[13].html, "parts") === "decidedBy,group,id,judgeKey,judgedAt,movedSince,reason,reviewNote,reviewedAt,sides,status,waits,whole,word"
          && partsShape.inner === "begins,created_at,edited,holds,id,ingested,label,quote,supersededBy,supersededByOther" && partsShape.deeper === "lead,said,state,trail,words"),
    `the settled parts' data is the page's nine fields (its six, and whether the session may decide, what its decision did and the page's own place), each part's shown fields, each side's and each quote's alone (${pages[13].status}; ${partsShape.root}; ${listKeys(pages[13].html, "parts")}; ${partsShape.inner}; ${partsShape.deeper})`);
  assert(!leaked && scripts.size > 2, `no page, header, navigation data or script (${scripts.size} modules) holds the key`);

  const out = await signOut();
  assert(out.status === 303 && cookie === "" && /Max-Age=0/i.test(lastSetCookie) && attributesHold(lastSetCookie), `sign-out is a POST that clears the cookie with the session's attributes (${out.status})`);
  cookie = sessionCookie;
  const again = await get("/");
  assert(toSignin(again), `…and ends the session on the server: the old cookie presented again is no session (${again.status} → ${again.location})`);
  cookie = "";

  // A sign-in over a live session replaces it: the first id is no session once the second is issued (review pass 1).
  await signIn(WRITE_KEY);
  const first = cookie;
  await signIn(WRITE_KEY);
  const second = cookie;
  cookie = first;
  const stale = await get("/");
  cookie = second;
  const fresh = await get("/");
  assert(first !== second && toSignin(stale) && fresh.status === 200, `a second sign-in ends the first session on the server (first ${stale.status}, second ${fresh.status})`);
  await signOut();
  cookie = "";

  // One key holds 20 sessions at most: 21 sign-ins with it end its first, keep its second, and leave another key's
  // session alone (session.ts MAX_PER_KEY; review pass 2: nothing held it).
  let other = "";
  if (READ_KEY) {
    await signIn(READ_KEY);
    other = cookie;
    cookie = "";
  }
  const ids: string[] = [];
  for (let i = 0; i < 21; i++) {
    await signIn(WRITE_KEY);
    ids.push(cookie);
    cookie = "";
  }
  const statusOf = async (c: string) => { cookie = c; const r = await get("/"); cookie = ""; return r.status; };
  const [oldest, next, newest] = [await statusOf(ids[0]), await statusOf(ids[1]), await statusOf(ids[20])];
  const others = other ? await statusOf(other) : 200;
  assert(oldest === 303 && next === 200 && newest === 200 && others === 200, `21 sign-ins with one key end its oldest session alone, not another key's (oldest ${oldest}, second ${next}, newest ${newest}, other key's ${other ? others : "not tried"})`);
  for (const c of [...ids.slice(1), other].filter(Boolean)) { cookie = c; await signOut(); }
  cookie = "";
}

// The read key.
if (READ_KEY) {
  const r = await signIn(READ_KEY);
  assert(r.status === 303 && cookie !== "", `the read key signs in (${r.status})`);
  const home = await get("/");
  assert(home.status === 200 && home.html.includes("read key"), `the overview renders for the read key and names its scope (${home.status})`);
  const [browse, search] = [await get("/thoughts"), await get(`/search?q=${encodeURIComponent(searchWord || "e")}&mode=text`)];
  assert(browse.status === 200 && search.status === 200, `…browses and searches by exact text (${browse.status}, ${search.status})`);
  const views = await Promise.all(["/changes", "/workers", "/proposals", "/parts", "/approvals", "/query-log"].map(async (v) => (await get(v)).status));
  assert(views.every((st) => st === 200), `…and reads the change feed, the workers, the proposals, the settled parts, the approvals and the query log (${views.join(", ")})`);
  // The approvals page (SMD-5658 PR 2b) offers a read key no form, and refuses its post before the brain is asked.
  const readerTicket = await get(`/approvals?ticket=${NO_COPY_TICKET}`);
  const readerApprove = await post(`/approvals?/approve&ticket=${NO_COPY_TICKET}`, { ticket: NO_COPY_TICKET, title_sha256: "0".repeat(64), description_sha256: "0".repeat(64) });
  assert(readerTicket.status === 200 && !readerTicket.html.includes('data-testid="approve"') && !readerTicket.html.includes('data-testid="withdraw"') && readerTicket.html.includes('data-testid="read-only"')
      && readerApprove.status === 403 && readerApprove.html.includes("This session cannot approve a ticket for the agent runner"),
    `…is offered no approve or withdraw form on a ticket's page, and its approve is refused, 403 in words (${readerTicket.status}, ${readerApprove.status})`);
  const missing = await get("/thoughts/00000000-0000-0000-0000-000000000000");
  assert(missing.status === 404, `a thought the brain does not hold is a 404 (${missing.status})`);
  const out = await signOut();
  assert(out.status === 303 && cookie === "", "…and signs out");
} else {
  console.log("  ·  no --read-key: the read-key arm skipped");
}

await writesArm();
await notesArm();
finish();

/** A hidden field's value in a page's form, unescaped as a browser would post it. */
function hidden(html: string, name: string): string | undefined {
  const v = new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`).exec(html)?.[1] ?? new RegExp(`<input[^>]*value="([^"]*)"[^>]*name="${name}"`).exec(html)?.[1];
  return v?.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/** The pools a page's forms of one kind act on (the workers page's `retry` and `release`), as their hidden fields carry them. */
function poolsIn(html: string, testid: string): string[] {
  return [...html.matchAll(new RegExp(`<form[^>]*data-testid="${testid}"[^>]*>[\\s\\S]*?<\\/form>`, "g"))].map((m) => hidden(m[0], "work_type") ?? "");
}

/** The proposals a page's decision forms name (the proposals page's `review`), as their hidden `id` fields carry them (PR 4). */
function proposalsIn(html: string, testid: string): string[] {
  return [...html.matchAll(new RegExp(`<form[^>]*data-testid="${testid}"[^>]*>[\\s\\S]*?<\\/form>`, "g"))].map((m) => hidden(m[0], "id") ?? "");
}

/**
 * A form post as a browser makes it, to a page's own action — url-encoded, or multipart as the edit page's form
 * posts (`multipart`) — its status, where it sends, its page, and the flash cookie it set, if any.
 */
async function post(path: string, fields: Record<string, string>, multipart = false) {
  const body = multipart ? Object.entries(fields).reduce((f, [k, v]) => (f.append(k, v), f), new FormData()) : new URLSearchParams(fields).toString();
  const { "content-type": _, ...noType } = FORM;
  const r = await fetch(`${BASE}${path}`, { method: "POST", redirect: "manual", headers: headers(multipart ? noType : FORM), body });
  takeCookie(r);
  const setCookies = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);
  const flash = setCookies.find((c) => c.startsWith(`${FLASH}=`)) ?? "";
  return { status: r.status, location: r.headers.get("location") ?? "", html: await r.text(), flash, setCookies };
}

/**
 * The write verbs (SMD-3322). The thought is the arm's own, captured over the proxy's /mcp under the write key
 * (as CI's step captures its thoughts), so the thoughts the other arms read stay as they were.
 */
async function writesArm() {
  if (!WRITES) {
    console.log("  ·  no --writes: the write verbs' arm skipped");
    return;
  }

  // The approvals page (SMD-5658 PR 2b): an approve posted to a ticket the brain holds no copy of reaches the brain under
  // the write key and comes back refused in the page's words: the key no decider (a key not of operator kind), or no
  // copy (an operator key). Nothing is approved either way, so the arm writes nothing to the brain here.
  {
    await signIn(WRITE_KEY!);
    const approved = await post(`/approvals?/approve&ticket=${NO_COPY_TICKET}`, { ticket: NO_COPY_TICKET, title_sha256: "0".repeat(64), description_sha256: "0".repeat(64), policy: "", reasons: "" });
    const error = (/<p [^<>]*data-testid="error"[^<>]*>([^<]*)</.exec(approved.html)?.[1] ?? "").replaceAll("&#39;", "'").replaceAll("&amp;", "&");
    assert((approved.status === 403 && error.startsWith("This session’s key is of ") && error.includes("is not a decider")) || (approved.status === 422 && error.startsWith("The brain holds no copy of this ticket")),
      `an approve from the approvals page reaches the brain under the write key and is refused in the page's words, no decider or no copy, and nothing is approved (${approved.status}: ${error.slice(0, 80)})`);
    await signOut();
    cookie = "";
  }
  const marker = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  // Only an edit's or a capture's post may carry more than 64 kB (hooks.server.ts, review pass 2): signed out, a sign-in's is refused.
  const bigSignin = await post("/signin", { key: "k".repeat(70_000) });
  assert(bigSignin.status === 413 && cookie === "", `signed out, a sign-in past 64 kB is refused before it is read (${bigSignin.status})`);
  // …and one sent chunked, declaring no length, which could otherwise be read to the 1 MB limit (review pass 3).
  const chunkBody = new TextEncoder().encode(new URLSearchParams({ key: "k".repeat(70_000) }).toString());
  const chunked = await fetch(`${BASE}/signin`, { method: "POST", redirect: "manual", headers: FORM, body: new ReadableStream({ start(c) { c.enqueue(chunkBody); c.close(); } }) });
  assert(chunked.status === 411 && !(chunked.headers.getSetCookie?.() ?? []).length && chunked.headers.get("x-frame-options") === "DENY", `…and so is a sign-in that declares no length (sent chunked), with the pages' headers (${chunked.status})`);

  await signIn(WRITE_KEY!);
  // The capture page (PR 2), named in the write key's nav, captures the arm's thought under the GUI's own source.
  const home = await get("/");
  const capturePage = await get("/capture");
  assert(home.html.includes('href="/dashboard/capture"') && capturePage.status === 200 && /<form[^>]*action="\?\/capture"[^>]*enctype="multipart\/form-data"[^>]*data-testid="capture-form"/.test(capturePage.html), `the write key's nav names Capture, and its page posts its form as multipart (${capturePage.status})`);
  const blank = await post("/capture?/capture", { content: " \r\n " }, true);
  assert(blank.status === 400 && /data-testid="capture-error"[^>]*>[^<]*Write the thought first/.test(blank.html), `an empty capture is refused in words (${blank.status})`);
  // Past 64 kB, so the hook's allowance for the capture page's post is held too (review pass 1).
  const content = `The operator GUI smoke captures, edits and deletes this thought (SMD-3322, ${marker}).\n${"w".repeat(70_000)}`;
  const captured = await post("/capture?/capture", { content }, true);
  const id = /^\/dashboard\/thoughts\/([0-9a-f-]{36})$/.exec(captured.location)?.[1];
  if (captured.status !== 303 || !id) return bad(`the write key's capture: 303 to the new thought's page (${captured.status} → ${captured.location})`);
  console.log(`  ·  the write arm's thought: ${id}`);
  const capturedFlash = captured.setCookies.find((c) => c.startsWith(`${COOKIE}_captured=`)) ?? "";
  // Tagged with the session that captured (SMD-5420): 16 hex digits, then the thought's id.
  assert(new RegExp(`^${COOKIE}_captured=[0-9a-f]{16}\\.${id}\\.new(\\.novector)?$`).test(capturedFlash), `the write key's capture: 303 to the new thought's page, with a flash cookie tagged with its session naming it new (${capturedFlash.replace(/=.*/, "=…")})`);
  const withCaptured = async (flash: string) => {
    const r = await fetch(`${BASE}/thoughts/${id}`, { redirect: "manual", headers: { cookie: `${cookie}; ${flash}` } });
    return { status: r.status, html: await r.text(), cleared: (r.headers.getSetCookie?.() ?? []).some((c) => c.startsWith(`${COOKIE}_captured=;`) && /Max-Age=0/i.test(c) && attributesHold(c)) };
  };
  const shown = await withCaptured(capturedFlash);
  assert(shown.status === 200 && /data-testid="captured"[^>]*>(?:\s|<!--[^>]*-->)*Captured\./.test(shown.html) && shown.cleared, "…whose page says it was captured, and clears the cookie as it does");
  assert(/<dt[^>]*>source<\/dt>\s*<dd[^>]*>dashboard</.test(shown.html), "…its source recorded as dashboard, the GUI's own label, not mcp");
  const again = await post("/capture?/capture", { content }, true);
  const againFlash = again.setCookies.find((c) => c.startsWith(`${COOKIE}_captured=`)) ?? "";
  const againShown = await withCaptured(againFlash);
  assert(again.status === 303 && again.location === `/dashboard/thoughts/${id}` && /data-testid="captured"[^>]*>(?:\s|<!--[^>]*-->)*That text was already a thought, so the capture merged into it/.test(againShown.html), `capturing the same text again leads to that thought, its page saying it already was one and the capture merged into it (${again.status})`);
  // A thought another source captured: the page's capture of its text relabels it dashboard, and the notice says so (review pass 1).
  const elsewhere = `A thought the operator GUI smoke captures elsewhere first (SMD-3322, ${marker}).`;
  const mcpReply = await fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": WRITE_KEY! },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "capture_thought", arguments: { content: elsewhere, source: "gui-smoke" } } }),
  });
  const otherId = /id ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(await mcpReply.text())?.[1];
  if (!otherId) bad(`the write arm's capture under another source gave no thought id (${mcpReply.status})`);
  else {
    const merged = await post("/capture?/capture", { content: elsewhere }, true);
    // A capture that went elsewhere made a thought of its own: deleted too, so a failure leaves none behind.
    const strayId = /^\/dashboard\/thoughts\/([0-9a-f-]{36})$/.exec(merged.location)?.[1];
    if (strayId && strayId !== otherId) await post(`/thoughts/${strayId}/delete?/delete`, {});
    const mergedFlash = merged.setCookies.find((c) => c.startsWith(`${COOKIE}_captured=`)) ?? "";
    const r = await fetch(`${BASE}/thoughts/${otherId}`, { redirect: "manual", headers: { cookie: `${cookie}; ${mergedFlash}` } });
    const html = await r.text();
    assert(merged.location === `/dashboard/thoughts/${otherId}` && /its source is now dashboard/.test(html) && /<dt[^>]*>source<\/dt>\s*<dd[^>]*>dashboard</.test(html), `capturing on the page a text another source captured leads to that thought, relabelled dashboard, its page saying so (${merged.status})`);
    const gone = await post(`/thoughts/${otherId}/delete?/delete`, {});
    assert(gone.status === 303, `…and is deleted (${gone.status})`);
  }

  const bigDelete = await post(`/thoughts/${id}/delete?/delete`, { pad: "p".repeat(70_000) });
  assert(bigDelete.status === 413 && (await get(`/thoughts/${id}`)).status === 200, `signed in, a post past 64 kB to any page but an edit is refused, the thought kept (${bigDelete.status})`);
  const page = await get(`/thoughts/${id}`);
  assert(page.status === 200 && page.html.includes(`href="/dashboard/thoughts/${id}/edit"`) && page.html.includes(`href="/dashboard/thoughts/${id}/delete"`), `a thought's page offers the write key Edit and Delete (${page.status})`);

  const edit = await get(`/thoughts/${id}/edit`);
  const since = hidden(edit.html, "if_unchanged_since") ?? "";
  assert(edit.status === 200 && edit.html.includes('data-testid="edit-form"') && edit.html.includes(marker) && since !== "", `its edit page holds the text and the time it was read (${edit.status}, ${since || "no time"})`);
  assert(/<form[^>]*action="\?\/save"[^>]*enctype="multipart\/form-data"[^>]*data-testid="edit-form"/.test(edit.html), "…its form posting to its own save action as multipart, so its text is not percent-encoded");
  // A browser drops one line break straight after <textarea>: the page puts one there, so a text starting with a break keeps it.
  assert(/<textarea[^>]*>\n/.test(edit.html), "…its field opening with the line break a browser drops, so the text's own first character survives");

  const empty = await post(`/thoughts/${id}/edit?/save`, { content: "  \r\n ", if_unchanged_since: since }, true);
  assert(empty.status === 400 && /data-testid="edit-error"[^>]*>[^<]*cannot be left empty/.test(empty.html), `an empty text is refused in words (${empty.status})`);
  const altered = await post(`/thoughts/${id}/edit?/save`, { content: "never saved", if_unchanged_since: "notatime" }, true);
  assert(altered.status === 400 && /data-testid="edit-error"[^>]*>[^<]*lost the time its thought was read/.test(altered.html), `…and so is a form whose time was altered to none, before the core sees it (${altered.status})`);
  const zoneless = await post(`/thoughts/${id}/edit?/save`, { content: "never saved", if_unchanged_since: since.replace(/(?:Z|[+-]\d{2}(?::?\d{2})?)$/i, "") }, true);
  assert(zoneless.status === 400 && /data-testid="edit-error"[^>]*>[^<]*lost the time its thought was read/.test(zoneless.html), `…and a time with its zone cut off, which the core refuses too (SMD-2534), in the page's words (${zoneless.status})`);

  // Past the 64 kB the GUI took before (review pass 1): 160 kB of text, two bytes a character, posted as the form posts it.
  const wide = "é".repeat(80_000);
  const text = `The operator GUI smoke edited this thought (SMD-3322, ${marker}).\r\nIts second line.\r\n${wide}`;
  const saved = await post(`/thoughts/${id}/edit?/save`, { content: text, if_unchanged_since: since }, true);
  assert(saved.status === 303 && saved.location === `/dashboard/thoughts/${id}`, `the write key saves an edit of 160 kB: 303 back to the thought (${saved.status} → ${saved.location})`);
  const after = await get(`/thoughts/${id}`);
  assert(after.status === 200 && after.html.includes(`edited this thought (SMD-3322, ${marker}).\nIts second line.\n${wide}`), "…which shows the new text whole, each CRLF break saved as one line break");

  // The time first read is stale now: the second save is refused, and the form keeps that time, not the one the
  // page reads afresh after the refusal, so saving again cannot overwrite the change it was just told of.
  const stale = await post(`/thoughts/${id}/edit?/save`, { content: `${text} Again.`, if_unchanged_since: since }, true);
  assert(stale.status >= 400 && /data-testid="edit-error"[^>]*>[^<]*changed after this page read it/.test(stale.html), `an edit from a stale read is refused in words (${stale.status})`);
  assert(hidden(stale.html, "if_unchanged_since") === since && stale.html.includes(" Again."), "…its form keeping the stale time it posted and the text typed");
  const kept = await get(`/thoughts/${id}`);
  assert(kept.status === 200 && kept.html.includes(`${wide}<`) && !kept.html.includes(" Again."), "…and the thought keeps the saved edit");

  if (READ_KEY) {
    const held = cookie;
    cookie = "";
    await signIn(READ_KEY);
    const asRead = await get(`/thoughts/${id}`);
    assert(asRead.status === 200 && !asRead.html.includes('data-testid="edit-link"') && !asRead.html.includes('data-testid="delete-link"') && !asRead.html.includes('href="/dashboard/capture"'), `the read key's thought page offers no Edit and no Delete, and its nav no Capture (${asRead.status})`);
    const [readCapturePage, readCapture] = [await get("/capture"), await post("/capture?/capture", { content: "never captured" }, true)];
    assert(readCapturePage.status === 403 && readCapture.status === 403, `…its capture page is a 403, and its capture refused (${readCapturePage.status}, ${readCapture.status})`);
    // The workers page (PR 3): read, but no pool's form, and a post the form would make refused.
    const readWorkers = await get("/workers");
    const plantedPool = /<th scope="row"[^>]*>\s*([^<\s][^<]*?)\s*(?:<|$)/.exec(readWorkers.html)?.[1] ?? "x";
    const [readRetry, readRelease] = [await post("/workers?/retry", { work_type: plantedPool }), await post("/workers?/release", { work_type: plantedPool })];
    assert(readWorkers.status === 200 && poolsIn(readWorkers.html, "retry").length === 0 && poolsIn(readWorkers.html, "release").length === 0 && readRetry.status === 403 && readRelease.status === 403,
      `…its workers page offers no Retry and no Release, and its posts to them are refused (${readWorkers.status}, ${readRetry.status}, ${readRelease.status})`);
    // The proposals page (PR 4): read, its proposals listed, but no decision's form, and a reject the form would post refused.
    const readProposals = await get("/proposals?status=all&limit=200");
    const listedId = /Proposal <span class="font-mono">([0-9a-f-]{36})</.exec(readProposals.html)?.[1] ?? "00000000-0000-4000-8000-000000000000";
    const readReject = await post("/proposals?/reject", { id: listedId });
    assert(readProposals.status === 200 && readProposals.html.includes('data-testid="proposals"') && proposalsIn(readProposals.html, "review").length === 0 && readReject.status === 403,
      `…its proposals page lists them but offers no decision, and its reject is refused (${readProposals.status}, ${readReject.status})`);
    // The settled parts page (SMD-4446 PR 3d-2): read, its parts listed, the page saying this session decides none
    // and who may; no form in the page but its filter, a GET, and no action named; and a reject a form would post
    // refused. PR 3d-2's review pass 1: the row asked for no form marked as a decision's, which a POST form under
    // another mark passed; it asks what the read rows asked of this page before any session was offered a decision.
    const readPartsPage = await get("/parts?status=all&limit=200");
    const listedPart = /<li[^<>]*id="part-([0-9a-f-]{36})"/.exec(readPartsPage.html)?.[1] ?? "00000000-0000-4000-8000-000000000000";
    const readPartReject = await post("/parts?/reject&status=all&limit=200", { id: listedPart, was: "pending" });
    const readIntro = (/<p [^<>]*data-testid="intro"[^<>]*>([\s\S]*?)<\/p>/.exec(readPartsPage.html)?.[1] ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim();
    const readMain = /<main\b[^<>]*>([\s\S]*)<\/main>/.exec(readPartsPage.html)?.[1] ?? "";
    const readForms = [...readMain.matchAll(/<form\b[^<>]*>/g)].map((m) => m[0]);
    assert(readPartsPage.status === 200 && readForms.length === 1 && /^<form method="GET" [^<>]*data-testid="filters"/.test(readForms[0]) && !/<[a-z]+ [^<>]*\bformaction=/i.test(readMain)
        && /<li[^<>]*id="part-[0-9a-f-]{36}"/.test(readMain) && readIntro === partsIntro(false) && readPartReject.status === 403,
      `…its settled parts page lists them, says this session decides none and who may, holds no form but its filter, a GET, and names no action, and its reject is refused (${readPartsPage.status}, ${readForms.length} form(s), ${readPartReject.status})`);
    const [editPage, deletePage] = [await get(`/thoughts/${id}/edit`), await get(`/thoughts/${id}/delete`)];
    assert(editPage.status === 403 && deletePage.status === 403, `…and its edit and delete pages are 403s (${editPage.status}, ${deletePage.status})`);
    // Refused either way: the actions' own gates spare the core a call it would refuse, and the load that runs after a
    // refused action answers the page's 403 whatever the action did, so these hold the refusal, not which side made it.
    const [readEdit, readDelete] = [await post(`/thoughts/${id}/edit?/save`, { content: "never saved", if_unchanged_since: since }, true), await post(`/thoughts/${id}/delete?/delete`, {})];
    assert(readEdit.status === 403 && readDelete.status === 403, `…its posts to them refused (${readEdit.status}, ${readDelete.status})`);
    await signOut();
    cookie = held;
    const still = await get(`/thoughts/${id}`);
    assert(still.status === 200 && still.html.includes(`${wide}<`) && !still.html.includes("never saved"), "…and the thought is as the write key left it");
  } else {
    console.log("  ·  no --read-key: the write arm's read-key checks skipped");
  }

  // A text of many short lines posts larger than it is stored, a byte more a break (CRLF): 800 kB stored, 1.2 MB posted,
  // past the edit page's 1,000,000 bytes, so it is offered no form to lose an edit in (review pass 2).
  const lines = await fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-brain-key": WRITE_KEY! },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "capture_thought", arguments: { content: `Many lines (SMD-3322, ${marker})${"\n.".repeat(400_000)}` } } }),
  });
  const linesId = /id ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(await lines.text())?.[1];
  if (!linesId) bad(`the write arm's many-lined capture gave no thought id (${lines.status})`);
  else {
    const tall = await get(`/thoughts/${linesId}/edit`);
    assert(tall.status === 200 && tall.html.includes('data-testid="too-large"') && !tall.html.includes('data-testid="edit-form"'), `a thought of 400,000 short lines, 800 kB stored, which a browser posts as 1.2 MB, is offered no edit form, the page saying why (${tall.status})`);
    const gone = await post(`/thoughts/${linesId}/delete?/delete`, {});
    assert(gone.status === 303, `…and is deleted (${gone.status})`);
  }

  // The worker actions (PR 3): a pool's failed rows retried, its stale leases released, each by its pool's own form.
  const workersPage = await get("/workers");
  const [retryPool] = poolsIn(workersPage.html, "retry");
  const [releasePool] = poolsIn(workersPage.html, "release");
  if (!retryPool || !releasePool) bad(`the workers page offers the write key a Retry and a Release: --writes needs a pool with a failed row and one with a stale lease, which CI plants (${retryPool ? "retry" : "no retry"}, ${releasePool ? "release" : "no release"})`);
  else {
    const unnamed = await post("/workers?/retry", { work_type: " " });
    assert(unnamed.status === 400 && /data-testid="worker-error"[^>]*>[^<]*Name the pool/.test(unnamed.html), `a retry naming no pool is refused in words (${unnamed.status})`);
    // Each action answers with a redirect to the page and a flash cookie, so a reload asks the page, not the action again
    // (review pass 1): the page then says what was done, once, and clears the cookie.
    const landed = async (posted: { status: number; location: string; setCookies: string[] }) => {
      const flash = posted.setCookies.find((c) => c.startsWith(`${COOKIE}_workers=`)) ?? "";
      const r = await fetch(`${BASE}/workers`, { redirect: "manual", headers: { cookie: `${cookie}; ${flash}` } });
      const cleared = (r.headers.getSetCookie?.() ?? []).some((c) => c.startsWith(`${COOKIE}_workers=;`) && /Max-Age=0/i.test(c) && attributesHold(c));
      return { redirected: posted.status === 303 && posted.location === "/dashboard/workers" && flash !== "", status: r.status, html: await r.text(), cleared };
    };
    const retried = await landed(await post("/workers?/retry", { work_type: retryPool }));
    assert(retried.redirected && retried.cleared && /data-testid="worker-done"[^>]*>(?:\s|<!--[^>]*-->)*Requeued [\d,]+ failed rows? of /.test(retried.html) && !poolsIn(retried.html, "retry").includes(retryPool),
      `the write key retries a pool's failed rows: 303 back to the page, which says how many it requeued, clears its cookie, and offers that pool no Retry after (${retried.status})`);
    const again = await landed(await post("/workers?/retry", { work_type: retryPool }));
    assert(again.redirected && /held no failed row: nothing was requeued/.test(again.html), `…and a second retry of it requeues nothing, saying so (${again.status})`);
    const released = await landed(await post("/workers?/release", { work_type: releasePool }));
    assert(released.redirected && released.cleared && /data-testid="worker-done"[^>]*>(?:\s|<!--[^>]*-->)*Returned [\d,]+ stale leases? of /.test(released.html) && !poolsIn(released.html, "release").includes(releasePool),
      `the write key releases a pool's stale leases: 303 back to the page, which says how many it returned, clears its cookie, and offers that pool no Release after (${released.status})`);
  }

  // The proposal decisions (PR 4), on the proposal CI plants: rejected, accepted — through "Accept anyway" when the core's
  // checks refuse it — and rejected again, so the pointer the accept wrote does not outlive the arm. Each by its row's
  // own form, under the page's filters, answered by a redirect back to them and a flash cookie, as the workers' are.
  // That proposal is the first the page offers a decision on: the listing orders by confidence, and CI records it at
  // 0.9, above the 0.5 of the proposal on the settled parts' pair, which is pending beside it for the whole smoke
  // (review pass 3 of SMD-4446 PR 3d-1: nothing said what keeps it first).
  const ALL = "/proposals?status=all&limit=200";
  const [planted] = proposalsIn((await get(ALL)).html, "review");
  if (!planted) bad("the proposals page offers the write key a decision: --writes needs a proposal, which CI plants");
  else {
    const unnamed = await post("/proposals?/reject", { id: "not-a-proposal" });
    assert(unnamed.status === 400 && /data-testid="review-error"[^>]*>[^<]*Name the proposal/.test(unnamed.html), `a decision naming no proposal is refused in words (${unnamed.status})`);
    // Each post to the action the page's own form names, as a browser posts it — the row's button's formaction, the
    // page's filters in it — so a form that drops them is caught: the page after a refusal then lists other rows than
    // the one refused (PR 4's mutant, which a hand-made address passed).
    const unescape = (v: string) => v.replaceAll("&amp;", "&");
    const rowOf = (html: string) => new RegExp(`<li[^>]*id="proposal-${planted}"[\\s\\S]*?<\\/li>`).exec(html)?.[0] ?? "";
    const actionIn = (row: string, name: "accept" | "reject") => unescape(new RegExp(`formaction="(\\?\\/${name}[^"]*)"`).exec(row)?.[1] ?? `?/${name}`);
    const decide = (action: string, extra: Record<string, string> = {}) => post(`/proposals${action}`, { id: planted, ...extra });
    // A decision on a proposal no row lists (gone since, decided since, past the limit) is said at the top, not dropped
    // with no row to sit beside (review pass 1); and Enter in a row's note submits nothing — the form's default button,
    // its first, is a disabled one, where it was Accept (review pass 1).
    const firstPage = await get(ALL);
    const ghost = await post("/proposals?/reject&status=all&limit=200", { id: "00000000-0000-4000-8000-0000000033ff" });
    assert(ghost.status === 404 && /data-testid="review-error"[^>]*>[^<]*No such proposal/.test(ghost.html) && !/is not on this page/.test(ghost.html), `a decision on a proposal the page does not list is refused, said at the top, a gone one with nowhere to look (${ghost.status})`);
    const reviewForm = /<form[^>]*data-testid="review"[^>]*>[\s\S]*?<\/form>/.exec(rowOf(firstPage.html))?.[0] ?? "";
    assert(/^<form[^>]*>\s*(?:<!--[^>]*-->\s*)*<button[^>]*\bdisabled\b/.test(reviewForm), "…and a row's form has a disabled default button first, so Enter in its note decides nothing");
    const landed = async (posted: { status: number; location: string; setCookies: string[] }) => {
      const flash = posted.setCookies.find((c) => c.startsWith(`${COOKIE}_proposals=`)) ?? "";
      const r = await fetch(`${BASE}${ALL}`, { redirect: "manual", headers: { cookie: `${cookie}; ${flash}` } });
      const cleared = (r.headers.getSetCookie?.() ?? []).some((c) => c.startsWith(`${COOKIE}_proposals=;`) && /Max-Age=0/i.test(c) && attributesHold(c));
      const html = await r.text();
      // The planted row's own block: its decided-by line names a key, not "not recorded".
      const row = rowOf(html);
      return { redirected: posted.status === 303 && posted.location === `/dashboard${ALL}` && flash !== "", status: r.status, html, cleared, row };
    };
    const decidedBy = (row: string) => /data-testid="decided-by"[^>]*>Decided by ([^<]+)</.exec(row)?.[1] ?? "";
    // The signed-in key's name, as the nav shows it: the decided-by line must name it (review pass 1).
    const who = /data-testid="who"[^>]*>([^<·]+?)\s*·/.exec((await get(ALL)).html)?.[1]?.trim() ?? "";
    const rejected = await landed(await decide(actionIn(rowOf((await get(ALL)).html), "reject"), { note: "the GUI smoke's reject" }));
    assert(rejected.redirected && rejected.cleared && new RegExp(`data-testid="review-done"[^>]*>(?:\\s|<!--[^>]*-->)*Rejected proposal ${planted}`).test(rejected.html)
        && /rejected/.test(rejected.row) && /the GUI smoke&#39;s reject|the GUI smoke's reject/.test(rejected.row) && who !== "" && decidedBy(rejected.row).startsWith(`${who} (`),
      `the write key rejects the planted proposal: 303 back to the page, which says so, clears its cookie, and shows the row rejected, its note and who decided (${rejected.status}, ${decidedBy(rejected.row) || "no decider"})`);
    // An accept the core's checks refuse — CI marks the planted proposal edited since judged — is said beside its
    // proposal with "Accept anyway", nothing written; that button's post is the force a reviewer who read both means.
    // SMD-5414: the button is the row's own form's, whose note field holds the note the accept posted, so the forced
    // accept carries the note as that field holds it when the button is clicked (it was a form of its own with the
    // refused post's note hidden in it, and a note changed in the row's field after the refusal was dropped); the arm
    // changes the note before it clicks, as a reviewer who then read both would. And the top of the page points to the
    // row, by its anchor: the answer to a refused post opens at its top, and the row may be far down the list.
    const refusedAccept = await decide(actionIn(rejected.row, "accept"), { note: "the GUI smoke read both" });
    const block = rowOf(refusedAccept.html);
    const refusedForm = /<form[^>]*data-testid="review"[^>]*>[\s\S]*?<\/form>/.exec(block)?.[0] ?? "";
    const anyway = /<button type="submit" formaction="([^"]*)" name="force" value="1"[^<>]*>Accept anyway<\/button>/.exec(refusedForm);
    const noteHeld = /<input name="note"[^<>]*value="([^"]*)"/.exec(refusedForm)?.[1] ?? "";
    const pointsTo = (html: string) => /<p [^<>]*data-testid="review-refused"[^<>]*>[^<]*<a href="#proposal-([0-9a-f-]{36})"/.exec(html.replace(/<!--[\s\S]*?-->/g, ""))?.[1] ?? "";
    assert(refusedAccept.status === 409 && /data-testid="review-error"[^>]*>[^<]*edited since this pair was judged/.test(block) && anyway !== null && hidden(refusedForm, "id") === planted
        && noteHeld === "the GUI smoke read both" && !/data-testid="force"/.test(refusedAccept.html) && /rejected/.test(block)
        && pointsTo(refusedAccept.html) === planted && refusedAccept.html.search(/<p [^<>]*data-testid="review-refused"/) < refusedAccept.html.search(/<form [^<>]*data-testid="filters"/) && pointsTo(rejected.html) === "",
      `an accept of a proposal edited since judged is refused, said beside it with "Accept anyway", a button of the row's own form, whose field holds the note the accept posted; the top of the page points to the row, which stays rejected (${refusedAccept.status}) — CI marks the planted proposal so`);
    const accepted = await landed(await decide(unescape(anyway?.[1] ?? "?/accept"), { note: "the GUI smoke read both, and it still holds", force: "1" }));
    assert(accepted.redirected && new RegExp(`data-testid="review-done"[^>]*>(?:\\s|<!--[^>]*-->)*Accepted proposal ${planted}`).test(accepted.html) && /accepted/.test(accepted.row) && /Reject \(undo the accept\)/.test(accepted.row)
        && accepted.row.includes(": the GUI smoke read both, and it still holds"),
      `the write key accepts it through "Accept anyway", under a note changed in the row's field after the refusal: 303 back, the page saying so, the row accepted under the note as it was when the button was clicked, offering the reject that undoes it (${accepted.status})`);
    const undone = await landed(await decide(actionIn(accepted.row, "reject")));
    assert(undone.redirected && new RegExp(`data-testid="review-done"[^>]*>(?:\\s|<!--[^>]*-->)*Rejected proposal ${planted}, which was accepted: the pointer its accept wrote is cleared\\. A capture-only pointer that accept may have cleared stays cleared`).test(undone.html),
      `…and rejects it again: the page says the accept's pointer is cleared (${undone.status})`);
  }

  // The settled parts' decisions (SMD-4446 PR 3d-2), on the two parts CI plants, known by their judge's key on each
  // part's line, so the arm decides no part of a brain's own. The pending one is rejected. The form that reject was
  // made from is posted again, as an accept: refused, the part no longer what the page showed. The arm then edits the
  // older thought of the stale one on that thought's own edit page, as a visitor would, so the part was judged at a
  // text that has changed (a part's recorded fingerprints cannot be planted as moved: 151's trigger keeps them): its
  // accept is refused, said beside it with "Accept anyway", a button of the row's own form, made through it under a
  // note changed in the row's field after the refusal, and rejected again, so no accepted part outlives the arm. Each
  // by its row's own form, posted as a browser posts it, its hidden fields and the action it names, answered by a
  // redirect to the page's own place and a flash cookie, as the proposals' are. What the page says of each is its
  // library's own sentence, read from it (part-decision.ts), as the read rows above read theirs.
  const PARTS_AT = "/parts?status=all&limit=200";
  const PLANTED_JUDGE = "consolidate:ci-gui-smoke@p4d6";
  const unhtml = (v: string) => v.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  /** Each part's own markup on a page, by its id, without the comments Svelte leaves between a text and a value. */
  const partRows = (html: string) => {
    const at = [...html.matchAll(/<li[^<>]*id="part-([0-9a-f-]{36})"/g)];
    return at.map((m, i) => ({ id: m[1], html: html.slice(m.index ?? 0, i + 1 < at.length ? (at[i + 1].index ?? html.length) : html.indexOf("</ol>", m.index ?? 0)).replace(/<!--[\s\S]*?-->/g, "") }));
  };
  const partForm = (row: string, testid: "review" | "force") => new RegExp(`<form[^<>]*data-testid="${testid}"[^<>]*>[\\s\\S]*?<\\/form>`).exec(row)?.[0] ?? "";
  /** A form's hidden fields, as a browser posts them. */
  const fieldsOf = (form: string): Record<string, string> => Object.fromEntries([...form.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)"/g)].map((m) => [m[1], unhtml(m[2])]));
  /** The action a form names for a decision: a row's button's, or the force form's own. Empty where it names none. */
  const partAction = (form: string, name: "accept" | "reject") => unhtml(new RegExp(`(?:formaction|action)="(\\?\\/${name}[^"]*)"`).exec(form)?.[1] ?? "");
  const plantedParts = partRows((await get(PARTS_AT)).html).filter((r) => r.html.includes(`judged by ${PLANTED_JUDGE} `));
  const pendingPart = plantedParts.find((r) => fieldsOf(partForm(r.html, "review")).was === "pending");
  const stalePart = plantedParts.find((r) => fieldsOf(partForm(r.html, "review")).was === "stale");
  if (!pendingPart || !stalePart) bad(`the settled parts page offers the write key a decision on the pending and on the stale part CI plants under ${PLANTED_JUDGE}: --writes needs both (${plantedParts.length} of that judge's parts listed)`);
  else {
    const rowOf = (html: string, part: string) => partRows(html).find((r) => r.id === part)?.html ?? "";
    /** What the first element with this mark says, in the markup given: a refusal's words, or what a decision did. */
    const saidIn = (html: string, testid: string) => unhtml((new RegExp(`<p [^<>]*data-testid="${testid}"[^<>]*>([\\s\\S]*?)</p>`).exec(html.replace(/<!--[\s\S]*?-->/g, ""))?.[1] ?? "").replace(/<[^<>]+>/g, "").replace(/\s+/g, " ").trim());
    const errors = (html: string) => [...html.matchAll(/<p [^<>]*data-testid="review-error"/g)].length;
    /** The row the top of a page points to after a refusal beside a row, by its anchor (PR 3d-2's review pass 1): the answer to a refused post opens at its top. */
    const pointsTo = (html: string) => /<p [^<>]*data-testid="review-refused"[^<>]*>[^<]*<a href="#part-([0-9a-f-]{36})"/.exec(html.replace(/<!--[\s\S]*?-->/g, ""))?.[1] ?? "";
    const partDecidedBy = (row: string) => /data-testid="decided-by"[^<>]*>Decided by ([^<]+)</.exec(row)?.[1] ?? "";
    // The signed-in key's name, as the nav shows it: a decided part's line must name it.
    const signedIn = /data-testid="who"[^>]*>([^<·]+?)\s*·/.exec((await get(PARTS_AT)).html)?.[1]?.trim() ?? "";
    // A form the page cannot read is refused by the page, in words: one that names no part, and one that does not say
    // what the page showed of it. And a part that is gone is said at the top, with nowhere to look.
    const unnamed = await post("/parts?/reject", { id: "not-a-part", was: "pending" });
    const unread = await post("/parts?/reject&status=all&limit=200", { id: pendingPart.id });
    const ghost = await post("/parts?/reject&status=all&limit=200", { id: "00000000-0000-4000-8000-0000000033ff", was: "pending" });
    assert(unnamed.status === 400 && saidIn(unnamed.html, "review-error") === "Name the part to decide: its form carries it."
        && unread.status === 400 && saidIn(rowOf(unread.html, pendingPart.id), "review-error").startsWith("The form does not say what this page showed of the part")
        && ghost.status === 404 && saidIn(ghost.html, "review-error") === partRefusal("NOT_FOUND", {}, "reject", "pending") && errors(ghost.html) === 1,
      `a decision that names no part, and one that does not say what the page showed of its part, are each refused by the page in words, the second beside its part's row; and one on a part the brain does not hold is said at the top, with nowhere to look (${unnamed.status}, ${unread.status}, ${ghost.status})`);
    const firstForm = partForm(pendingPart.html, "review");
    assert(/^<form[^<>]*>\s*<button[^<>]*\bdisabled\b/.test(firstForm), "…and a row's form has a disabled default button first, so Enter in its note decides nothing");
    const landedAt = async (posted: { status: number; location: string; setCookies: string[] }) => {
      const flash = posted.setCookies.find((c) => c.startsWith(`${COOKIE}_parts=`)) ?? "";
      const r = await fetch(`${BASE}${PARTS_AT}`, { redirect: "manual", headers: { cookie: `${cookie}; ${flash}` } });
      const cleared = (r.headers.getSetCookie?.() ?? []).some((c) => c.startsWith(`${COOKIE}_parts=;`) && /Max-Age=0/i.test(c) && attributesHold(c));
      return { redirected: posted.status === 303 && posted.location === `/dashboard${PARTS_AT}` && flash !== "", status: r.status, html: await r.text(), cleared };
    };
    const rejected = await landedAt(await post(`/parts${partAction(firstForm, "reject")}`, { ...fieldsOf(firstForm), note: "the GUI smoke's reject" }));
    const rejectedRow = rowOf(rejected.html, pendingPart.id);
    const rejectedForm = partForm(rejectedRow, "review");
    assert(rejected.redirected && rejected.cleared && saidIn(rejected.html, "review-done") === partDone(`reject.${pendingPart.id}.pending`)
        && /· rejected /.test(rejectedRow) && unhtml(rejectedRow).includes(": the GUI smoke's reject") && signedIn !== "" && partDecidedBy(rejectedRow).startsWith(`${signedIn} (`)
        && fieldsOf(rejectedForm).was === "rejected" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(fieldsOf(rejectedForm).was_at ?? "") && partAction(rejectedForm, "reject") === "" && partAction(rejectedForm, "accept") !== "",
      `the write key rejects the planted pending part: 303 back to the page's own place, which says so in the library's sentence, clears its cookie, and shows the row rejected, its note and who decided, its form now carrying that decision's time and offering the accept alone (${rejected.status}, ${partDecidedBy(rejectedRow) || "no decider"})`);
    // The form that reject was made from, posted again as an accept: a second tab's, or a page left open. The part is
    // no longer what that page showed, so the core refuses it, and the page says so beside the row as it is now.
    const twice = await post(`/parts${partAction(firstForm, "accept")}`, fieldsOf(firstForm));
    const twiceRow = rowOf(twice.html, pendingPart.id);
    const STALE_NOW = { status: "rejected", sameStatus: false };
    const STALE_SAID = partRefusal("REFUSED_PART_STALE_READ", STALE_NOW, "accept", "pending") ?? "no words";
    assert(twice.status === 409 && saidIn(twiceRow, "review-error") === `${STALE_SAID} ${partReread("REFUSED_PART_STALE_READ", STALE_NOW)}` && errors(twice.html) === 1
        && partForm(twice.html, "force") === "" && !/name="force"/.test(twiceRow) && /· rejected /.test(twiceRow) && fieldsOf(partForm(twiceRow, "review")).was === "rejected"
        && pointsTo(twice.html) === pendingPart.id && twice.html.search(/<p [^<>]*data-testid="review-refused"/) < twice.html.search(/<form [^<>]*data-testid="filters"/) && pointsTo(rejected.html) === "",
      `an accept posted from the form the page showed before that reject is refused, the part no longer as that page showed it: said beside the row, which is rejected and carries that read now, with no force offered, and the top of the page points to that row, as it does after no decision that landed (${twice.status})`);
    // PR 3d-2's review pass 2: the same post from the pending list, which the part has left. That is where a
    // reviewer's second tab stands by default. The refusal has no row to stand beside: it is said at the top, with
    // the status the part is in now and that status's list a link away, and no word of a row (its last words sent
    // the reader to "its row" on a page that held none).
    const twiceGone = await post("/parts?/accept&status=pending&limit=200", fieldsOf(firstForm));
    const goneSaid = saidIn(twiceGone.html, "review-error");
    const whereNow = unhtml(/<a href="([^"]*)"[^<>]*data-testid="review-where"/.exec(twiceGone.html)?.[1] ?? "");
    assert(twiceGone.status === 409 && errors(twiceGone.html) === 1 && rowOf(twiceGone.html, pendingPart.id) === "" && goneSaid.startsWith(`${STALE_SAID} (part ${pendingPart.id} is not on this page: it is under Status “rejected” now`)
        && !goneSaid.includes("Its row") && whereNow === "/dashboard/parts?status=rejected&limit=200" && pointsTo(twiceGone.html) === ""
        && twiceGone.html.search(/<p [^<>]*data-testid="review-error"/) < twiceGone.html.search(/<form [^<>]*data-testid="filters"/),
      `…and posted from the pending list, which the part has left, it is refused at the top of the page with the status the part is in now and that status's list a link away, and no word of a row (${twiceGone.status}, ${whereNow || "no link"})`);
    // The stale part's older thought, edited on its own edit page: the part was judged at a text that has changed.
    const olderOfStale = /href="\/dashboard\/thoughts\/([0-9a-f-]{36})"/.exec(stalePart.html)?.[1] ?? "";
    const editOlder = await get(`/thoughts/${olderOfStale}/edit`);
    const olderText = unhtml(/<textarea[^<>]*>\n?([\s\S]*?)<\/textarea>/.exec(editOlder.html)?.[1] ?? "");
    const movedText = olderText === "" ? { status: 0 } : await post(`/thoughts/${olderOfStale}/edit?/save`, { content: `${olderText} The operator GUI smoke's write arm added this sentence, so a part judged at this text has moved (SMD-4446).`, if_unchanged_since: hidden(editOlder.html, "if_unchanged_since") ?? "" }, true);
    assert(olderOfStale !== "" && movedText.status === 303, `the arm edits the older thought of the planted stale part on that thought's edit page (${editOlder.status}, ${movedText.status})`);
    // An accept the core refuses for a moved text is said beside its part with "Accept anyway", nothing written.
    // PR 3d-2's review pass 1: that is a button of the row's own form, whose field holds the note the accept posted,
    // so the forced accept carries the note as the field holds it when the button is clicked (it was a form of its
    // own with the refused post's note hidden in it, and a note changed in the row's field after the refusal was
    // dropped). The arm changes the note before it clicks, as a reviewer who then read both thoughts would.
    const staleRow = rowOf((await get(PARTS_AT)).html, stalePart.id);
    const staleForm = partForm(staleRow, "review");
    const refusedAccept = await post(`/parts${partAction(staleForm, "accept")}`, { ...fieldsOf(staleForm), note: "the GUI smoke read both" });
    const refusedRow = rowOf(refusedAccept.html, stalePart.id);
    const refusedForm = partForm(refusedRow, "review");
    const anyway = /<button type="submit" formaction="([^"]*)" name="force" value="1"[^<>]*>Accept anyway<\/button>/.exec(refusedForm);
    const noteHeld = unhtml(/<input name="note"[^<>]*value="([^"]*)"/.exec(refusedForm)?.[1] ?? "");
    assert(fieldsOf(staleForm).was === "stale" && refusedAccept.status === 409 && saidIn(refusedRow, "review-error") === partRefusal("REFUSED_EDITED_SINCE", { olderEdited: true, newerEdited: false }, "accept", "stale")
        && anyway !== null && noteHeld === "the GUI smoke read both" && JSON.stringify(fieldsOf(refusedForm)) === JSON.stringify({ id: stalePart.id, was: "stale" }) && partForm(refusedAccept.html, "force") === ""
        && pointsTo(refusedAccept.html) === stalePart.id && /· stale/.test(refusedRow) && /· edited since judged ·/.test(refusedRow) && partDecidedBy(refusedRow) === "",
      `an accept of the stale part, its older thought edited since it was judged, is refused, said beside it in the library's sentence with "Accept anyway", a button of the row's own form, whose field holds the note the accept posted; the top of the page points to the row, which stays stale and undecided (${refusedAccept.status})`);
    const accepted = await landedAt(await post(`/parts${unhtml(anyway?.[1] ?? "?/accept")}`, { ...fieldsOf(refusedForm), note: "the GUI smoke read both, and it still holds", force: "1" }));
    const acceptedRow = rowOf(accepted.html, stalePart.id);
    const acceptedForm = partForm(acceptedRow, "review");
    assert(accepted.redirected && accepted.cleared && saidIn(accepted.html, "review-done") === partDone(`accept.${stalePart.id}.stale.1.-.00`)
        && /· accepted /.test(acceptedRow) && unhtml(acceptedRow).includes(": the GUI smoke read both, and it still holds") && partDecidedBy(acceptedRow).startsWith(`${signedIn} (`)
        && fieldsOf(acceptedForm).was === "accepted" && partAction(acceptedForm, "accept") === "" && />Reject \(take it off its thought\)</.test(acceptedForm),
      `the write key accepts it through "Accept anyway", under a note changed in the row's field after the refusal: 303 back, the page saying so, that the accept was forced over an edited text and that no thought was written, the row accepted under the note as it was when the button was clicked and its decider, offering the reject that takes it off its thought (${accepted.status})`);
    const undone = await landedAt(await post(`/parts${partAction(acceptedForm, "reject")}`, fieldsOf(acceptedForm)));
    assert(undone.redirected && saidIn(undone.html, "review-done") === partDone(`reject.${stalePart.id}.accepted`) && /· rejected /.test(rowOf(undone.html, stalePart.id)),
      `…and rejects it again, on the read of that accept: the page says it is no longer shown on its thought, and the row is rejected (${undone.status})`);
  }

  const confirm = await get(`/thoughts/${id}/delete`);
  assert(confirm.status === 200 && confirm.html.includes('data-testid="delete-form"') && confirm.html.includes(marker), `its delete page asks first, naming the thought (${confirm.status})`);
  // A link cannot make the list say a thought was deleted: the notice comes from the delete's flash cookie alone.
  const spoofed = await get(`/thoughts?deleted=${id}`);
  assert(spoofed.status === 200 && !spoofed.html.includes('data-testid="deleted"'), "a link naming a thought as deleted makes the list say nothing");
  const deleted = await post(`/thoughts/${id}/delete?/delete`, {});
  // Tagged with the session that deleted it (SMD-5420): 16 hex digits, then the thought's id.
  assert(deleted.status === 303 && deleted.location === "/dashboard/thoughts" && new RegExp(`^${FLASH}=[0-9a-f]{16}\\.${id}$`).test(deleted.flash), `the write key deletes it: 303 to the list, with a flash cookie tagged with its session naming it (${deleted.status} → ${deleted.location})`);
  const withFlash = async () => {
    const r = await fetch(`${BASE}/thoughts`, { redirect: "manual", headers: { cookie: `${cookie}; ${deleted.flash}` } });
    // Cleared with the attributes it was set with, or the browser keeps it.
    return { status: r.status, html: await r.text(), cleared: (r.headers.getSetCookie?.() ?? []).some((c) => c.startsWith(`${FLASH}=;`) && /Max-Age=0/i.test(c) && attributesHold(c)) };
  };
  const list = await withFlash();
  assert(list.status === 200 && new RegExp(`data-testid="deleted"[^>]*>[^<]*<span[^>]*>${id}<`).test(list.html) && list.cleared, "…which says what was deleted, and clears the cookie as it does");
  const gone = await get(`/thoughts/${id}`);
  assert(gone.status === 404, `…and the thought is then a 404 (${gone.status})`);
  await signOut();
  cookie = "";
}
