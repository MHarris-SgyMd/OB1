/**
 * claims-check.ts — the offline self-check of cut 2c-1 (SMD-4087): the runner's REST claim client (claims.ts), on a
 * stubbed `fetch` and a temp directory, with no network and no key. CI runs it
 * (`bun scripts/agent-runner/claims-check.ts --self-check`). The stub answers each claim path — the brain/tier check,
 * claim/renew/release and every coded refusal — so each `ClaimReply` case is exercised, and the token files are
 * round-tripped on disk (owner-only, never through a link). The orchestrator that calls this on a real run is cut 2c-3.
 *
 *   bun scripts/agent-runner/claims-check.ts --self-check
 */

import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAIM_BRANCH_MAX, brainBase, brainReady, claimWork, claimsDir, deleteToken, lapseBound, listTokens, mayHaveLapsed, othersSinceLapse, readToken, releaseClaim, renewClaim, stampWaiting, writeToken } from "./claims.ts";
import type { Config, Fetch } from "./facts.ts";

/** A minimal Config with a REST URL, enough for the claim calls (the rest is unused here). */
const CFG = { restUrl: "https://brain.example/api" } as unknown as Config;
const KEY = "a-brain-key";
const BASE = brainBase(CFG) as string;

/** One stubbed response: a status with a JSON body, a raw (non-JSON) body, or a thrown transport error. */
type Route = { status?: number; body?: unknown; raw?: string; fail?: boolean };

/** A fetch that routes each call through `routeFor`, recording the calls, so a test drives any reply with no network. */
function stub(routeFor: (url: string, method: string, body: unknown) => Route): { fetch: Fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: Fetch = async (url, initArg) => {
    const i = (initArg ?? {}) as RequestInit;
    calls.push({ url, init: i });
    const method = (i.method as string) ?? "GET";
    const body = typeof i.body === "string" ? JSON.parse(i.body) : undefined;
    const r = routeFor(url, method, body);
    if (r.fail) throw new Error("the network is down");
    const text = r.raw !== undefined ? r.raw : JSON.stringify(r.body ?? {});
    return new Response(text, { status: r.status ?? 200, headers: { "Content-Type": "application/json" } });
  };
  return { fetch, calls };
}

/** A claim row for a stubbed body. */
const row = (over: Partial<Record<string, unknown>> = {}) => ({ id: "11111111-1111-4111-8111-111111111111", issue: "SMD-9", piece: null, holder: "claude-code", holderKind: "agent", label: "l", claimedAt: "t", renewedAt: null, expiresAt: "t2", releasedAt: null, releasedBy: null, releasedByKind: null, releaseReason: null, state: "live", ...over });
/** Whether a stubbed request body carries a `branch` (SMD-5193). */
const isBranchBody = (b: unknown): boolean => typeof b === "object" && b !== null && "branch" in b;

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = async (name: string, body: () => void | Promise<void>): Promise<void> => {
    console.log(name);
    try {
      await body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
    }
  };

  const fixture = mkdtempSync(join(tmpdir(), "obr-claims-"));
  try {
    await section("brainReady accepts a stable brain and refuses every other answer", async () => {
      ok((await brainReady(stub(() => ({ body: { tier: "stable" } })).fetch, CFG, KEY)).ok === true, "a brain answering tier=stable is ready");
      const noUrl = await brainReady(stub(() => ({})).fetch, { restUrl: null } as unknown as Config, KEY);
      ok(noUrl.ok === false && noUrl.detail.includes("no REST URL"), "no REST URL in the config is refused");
      const noKey = await brainReady(stub(() => ({})).fetch, CFG, null);
      ok(noKey.ok === false && noKey.detail.includes("SMD-4089"), "no brain key is refused, naming SMD-4089");
      const canary = await brainReady(stub(() => ({ body: { tier: "canary" } })).fetch, CFG, KEY);
      ok(canary.ok === false && canary.detail.includes("not stable"), "a canary brain is refused — the claim domain is stable's");
      ok((await brainReady(stub(() => ({ status: 503, body: {} })).fetch, CFG, KEY)).ok === false, "a non-200 /v1/brain is refused");
      ok((await brainReady(stub(() => ({ raw: "<html>" })).fetch, CFG, KEY)).ok === false, "a non-JSON /v1/brain is refused");
      const arr = await brainReady(stub(() => ({ body: [] })).fetch, CFG, KEY);
      ok(arr.ok === false && arr.detail.includes("isn't an object"), "a JSON array is refused as not an object (SMD-4325: it was read as an object with no tier)");
      ok((await brainReady(stub(() => ({ fail: true })).fetch, CFG, KEY)).ok === false, "a transport failure is refused, not thrown");
    });

    await section("claimWork maps each reply", async () => {
      const claimed = await claimWork(stub(() => ({ body: { outcome: "claimed", claim: row(), token: "wc_" + "a".repeat(64) } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(claimed.kind === "claimed" && claimed.token.startsWith("wc_") && claimed.claim.issue === "SMD-9" && claimed.ticketClosed === null, "a 200 claimed reply carries the claim and token, no ticketClosed");
      const held = await claimWork(stub(() => ({ status: 409, body: { code: "WORK_CLAIMED", heldBy: [{ id: "x", holder: "someone", holderKind: "agent", expiresAt: "t-end", ownKey: false, piece: "PR 1", token: "wc_secret" }] } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(held.kind === "work-claimed" && held.heldBy[0].holder === "someone" && held.heldBy[0].expiresAt === "t-end" && held.heldBy[0].ownKey === false, "409 WORK_CLAIMED names the holder, the lease end and whether it is the runner's own key");
      ok(held.kind === "work-claimed" && !("token" in held.heldBy[0]) && !("piece" in held.heldBy[0]), "the held-by entry carries no token (nor piece): only the fields the runner acts on");
      const closed = await claimWork(stub(() => ({ body: { outcome: "claimed", claim: row(), token: "wc_" + "e".repeat(64), ticketClosed: { status: "Done", statusType: "completed" } } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(closed.kind === "claimed" && closed.token.startsWith("wc_") && closed.ticketClosed?.statusType === "completed", "a claim on a closed ticket keeps its token and carries the ticketClosed object — never dropped unreleased");
      const forbidden = await claimWork(stub(() => ({ status: 403, body: { code: "FORBIDDEN" } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(forbidden.kind === "refused" && forbidden.code === "FORBIDDEN", "403 FORBIDDEN (a read key) is a refusal with its code");
      const ingest = await claimWork(stub(() => ({ status: 403, body: { code: "REFUSED_CLAIM_KEY" } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(ingest.kind === "refused" && ingest.code === "REFUSED_CLAIM_KEY", "403 REFUSED_CLAIM_KEY (an ingested key) is a refusal");
      const badInput = await claimWork(stub(() => ({ status: 400, body: { code: "REFUSED_CLAIM_INPUT", problem: "ticket" } })).fetch, BASE, KEY, { ticket: "bad", lease_seconds: 86400, label: "l" });
      ok(badInput.kind === "refused" && badInput.code === "REFUSED_CLAIM_INPUT" && badInput.detail.includes("ticket"), "400 REFUSED_CLAIM_INPUT names the problem field");
      const una = await claimWork(stub(() => ({ status: 503, body: { code: "CLAIM_UNATTRIBUTED", retryable: false } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(una.kind === "unattributed" && una.retryable === false, "503 CLAIM_UNATTRIBUTED with retryable=false (an operator must act)");
      const transport = await claimWork(stub(() => ({ fail: true })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(transport.kind === "error" && transport.detail.includes("claim_work failed"), "a transport failure is an error reply, not a throw");
      const junk = await claimWork(stub(() => ({ raw: "not json" })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(junk.kind === "error", "a 200 with a non-JSON body is an error reply");
      const list = await claimWork(stub(() => ({ body: [{ claim: row(), token: "wc_" + "a".repeat(64) }] })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(list.kind === "error" && list.detail.includes("the brain answered 200"), "a 200 whose body is a JSON array is an error reply naming the status, like any body that isn't an object");
    });

    await section("renewClaim maps each reply", async () => {
      const renewed = await renewClaim(stub(() => ({ body: { claim: row() } })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(renewed.kind === "renewed" && renewed.revived === null && renewed.ticketClosed === null, "a plain renewal has no revived or ticketClosed marker");
      const revived = await renewClaim(stub(() => ({ body: { claim: row(), lapsed: { at: "t0", claimedSince: [{ id: "o", holder: "other", ownKey: true, expiresAt: "t-end" }], moreSince: 2 } } })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(revived.kind === "renewed" && revived.revived?.lapsedAt === "t0" && revived.revived.others[0].holder === "other" && revived.revived.others[0].ownKey === true && revived.revived.others[0].expiresAt === "t-end" && revived.revived.unreadable === false && revived.revived.more === 2, "a revived lapse reads body.lapsed: when, the claims made meanwhile (holder, own-key, lease end), and how many more");
      const unread = await renewClaim(stub(() => ({ body: { claim: row(), lapsed: { at: "t0", claimedSince: null } } })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(unread.kind === "renewed" && unread.revived?.unreadable === true && unread.revived.others.length === 0, "a revived lapse whose meanwhile-claims are null is marked unreadable");
      const listed = await renewClaim(stub(() => ({ body: { claim: row(), lapsed: [] } })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(listed.kind === "renewed" && listed.revived === null, "a lapsed field that is an array is no lapse the runner knows, as a string there is none (SMD-4325: it read as a lapse at no time)");
      const renewList = await renewClaim(stub(() => ({ body: [{ claim: row() }] })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(renewList.kind === "error" && renewList.detail.includes("the brain answered 200"), "a 200 renewal whose body is a JSON array is an error reply naming the status");
      const ended = await renewClaim(stub(() => ({ status: 409, body: { code: "CLAIM_RELEASED", ticketClosed: true } })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(ended.kind === "ended" && ended.ticketClosed === true, "409 CLAIM_RELEASED with ticketClosed=true means board-sync closed the ticket");
      const notYours = await renewClaim(stub(() => ({ status: 403, body: { code: "CLAIM_NOT_YOURS" } })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(notYours.kind === "refused" && notYours.code === "CLAIM_NOT_YOURS", "403 CLAIM_NOT_YOURS is a refusal");
      const notFound = await renewClaim(stub(() => ({ status: 404, body: { code: "CLAIM_NOT_FOUND" } })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(notFound.kind === "refused" && notFound.code === "CLAIM_NOT_FOUND", "404 CLAIM_NOT_FOUND is a refusal");
      const una = await renewClaim(stub(() => ({ status: 503, body: { code: "CLAIM_UNATTRIBUTED", retryable: true, lapsedAt: "t9" } })).fetch, BASE, KEY, { id: "i", token: "wc_x", lease_seconds: 86400 });
      ok(una.kind === "unattributed" && una.retryable === true && una.lapsedAt === "t9", "503 CLAIM_UNATTRIBUTED carries retryable and any lapsedAt");
    });

    await section("releaseClaim maps each reply", async () => {
      const releaseList = await releaseClaim(stub(() => ({ body: [{ outcome: "released", claim: row() }] })).fetch, BASE, KEY, { id: "i", token: "wc_x", reason: "r" });
      ok(releaseList.kind === "error" && releaseList.detail.includes("the brain answered 200"), "a 200 release whose body is a JSON array is an error reply naming the status, never a release");
      const released = await releaseClaim(stub(() => ({ body: { outcome: "released", claim: row({ state: "released" }) } })).fetch, BASE, KEY, { id: "i", token: "wc_x", reason: "merged" });
      ok(released.kind === "released" && released.alreadyEnded === false, "a 200 released reply");
      const already = await releaseClaim(stub(() => ({ body: { outcome: "already_released", claim: row({ state: "released" }) } })).fetch, BASE, KEY, { id: "i", token: "wc_x", reason: "merged" });
      ok(already.kind === "released" && already.alreadyEnded === true, "already_released is the release done (board-sync beat it)");
      // Release never answers CLAIM_RELEASED (an ended claim is 200 already_released, above); its real refusals are
      // CLAIM_NOT_FOUND/CLAIM_NOT_YOURS/REFUSED_CLAIM_INPUT/CLAIM_UNATTRIBUTED. The `ended` mapping is covered under renew.
      const una = await releaseClaim(stub(() => ({ status: 503, body: { code: "CLAIM_UNATTRIBUTED", retryable: false } })).fetch, BASE, KEY, { id: "i", token: "wc_x", reason: "merged" });
      ok(una.kind === "unattributed" && una.retryable === false, "503 CLAIM_UNATTRIBUTED on release (an operator must act): the release is left owed");
      const notYours = await releaseClaim(stub(() => ({ status: 403, body: { code: "CLAIM_NOT_YOURS" } })).fetch, BASE, KEY, { id: "i", token: "wc_x", reason: "merged" });
      ok(notYours.kind === "refused" && notYours.code === "CLAIM_NOT_YOURS", "403 CLAIM_NOT_YOURS on release is a refusal");
      const transport = await releaseClaim(stub(() => ({ fail: true })).fetch, BASE, KEY, { id: "i", token: "wc_x", reason: "merged" });
      ok(transport.kind === "error", "a transport failure on release is an error reply");
    });

    await section("stampWaiting maps each reply (SMD-4596)", async () => {
      const ID = "11111111-1111-4111-8111-111111111111";
      const TOKEN = `wc_${"b".repeat(64)}`;
      const send = (route: Route) => { const s = stub(() => route); return stampWaiting(s.fetch, BASE, KEY, { id: ID, token: TOKEN, note: "draft PR #5 for review" }).then((reply) => ({ reply, call: s.calls[0], n: s.calls.length })); };
      const landed = await send({ body: { outcome: "stamped", claim: row() } });
      ok(landed.reply.kind === "stamped" && landed.reply.changed === true && landed.n === 1, "a 200 stamped reply is a stamp that changed the state, in one call");
      ok(landed.call.url === `${BASE}/v1/claims/${ID}/waiting` && landed.call.init.method === "POST" && !landed.call.url.includes(KEY), "it posts to /v1/claims/{id}/waiting, the key not in the URL");
      ok((landed.call.init.headers as Record<string, string>)["x-brain-key"] === KEY && landed.call.init.redirect === "manual", "the key is in the x-brain-key header, and no redirect is followed");
      ok(String(landed.call.init.body) === JSON.stringify({ state: "maintainer", token: TOKEN, note: "draft PR #5 for review" }), "the body is the state maintainer, the token and the note");
      // A rework round stamps the claim in work as it takes the PR back (SMD-5327 PR 2a), with no note unless given.
      const work = stub(() => ({ body: { outcome: "stamped", claim: row() } }));
      const worked = await stampWaiting(work.fetch, BASE, KEY, { id: ID, token: TOKEN, state: "work" });
      ok(worked.kind === "stamped" && String(work.calls[0]?.init.body) === JSON.stringify({ state: "work", token: TOKEN }), "a stamp in work: the state work and the token, no note sent");
      const same = await send({ body: { outcome: "unchanged", claim: row() } });
      ok(same.reply.kind === "stamped" && same.reply.changed === false, "a 200 unchanged reply is a stamp that wrote nothing");
      const odd = await send({ body: { claim: row() } });
      ok(odd.reply.kind === "error" && odd.reply.detail.includes("a shape the runner doesn't know"), "a 200 with no outcome is an error reply, never a stamp");
      const list = await send({ body: [{ outcome: "stamped" }] });
      ok(list.reply.kind === "error", "a 200 whose body is a JSON array is an error reply");
      const noRoute = await send({ status: 404, body: { code: "NO_ROUTE" } });
      ok(noRoute.reply.kind === "no-route", "404 NO_ROUTE is a brain with no such route: a release from before the stamps");
      const notFound = await send({ status: 404, body: { code: "CLAIM_NOT_FOUND", id: ID } });
      ok(notFound.reply.kind === "refused" && notFound.reply.code === "CLAIM_NOT_FOUND", "404 CLAIM_NOT_FOUND is the claim's refusal, not a missing route");
      const page = await send({ status: 404, raw: "<html>not found</html>" });
      ok(page.reply.kind === "error" && page.reply.detail.includes("404"), "a 404 with no code (a proxy's page) is an error reply, not a missing route");
      const ended = await send({ status: 409, body: { code: "CLAIM_RELEASED" } });
      ok(ended.reply.kind === "refused" && ended.reply.code === "CLAIM_RELEASED", "409 CLAIM_RELEASED is a refusal by its code");
      const notYours = await send({ status: 403, body: { code: "CLAIM_NOT_YOURS" } });
      ok(notYours.reply.kind === "refused" && notYours.reply.code === "CLAIM_NOT_YOURS", "403 CLAIM_NOT_YOURS is a refusal by its code");
      const una = await send({ status: 503, body: { code: "CLAIM_UNATTRIBUTED", retryable: true } });
      ok(una.reply.kind === "refused" && una.reply.code === "CLAIM_UNATTRIBUTED", "503 CLAIM_UNATTRIBUTED is a refusal by its code");
      const fault = await send({ status: 500, body: { code: "FAILED", message: `could not stamp with ${TOKEN}` } });
      ok(fault.reply.kind === "error" && fault.reply.detail.includes("500 FAILED") && !fault.reply.detail.includes(TOKEN) && fault.reply.detail.includes("wc_…"), "a 500 is an error reply naming the status and code, a token in its message masked");
      const echoed = await send({ status: 400, body: { code: "REFUSED_CLAIM_INPUT", message: `bad ${TOKEN}` } });
      ok(echoed.reply.kind === "refused" && !echoed.reply.detail.includes(TOKEN), "a refusal's message has a token in it masked");
      const down = await send({ fail: true });
      ok(down.reply.kind === "error" && down.reply.detail.includes("the network is down"), "a transport failure is an error reply, not a throw");
    });

    await section("the request carries the key in a header, never the URL, and follows no redirect", async () => {
      const s = stub(() => ({ body: { outcome: "claimed", claim: row(), token: "wc_x" } }));
      await claimWork(s.fetch, BASE, KEY, { ticket: "SMD-9", piece: "PR 1", lease_seconds: 86400, label: "lbl" });
      const call = s.calls[0];
      ok(call.url === `${BASE}/v1/claims` && !call.url.includes(KEY), "the key is not in the URL");
      ok((call.init.headers as Record<string, string>)["x-brain-key"] === KEY, "the key is in the x-brain-key header");
      ok(call.init.redirect === "manual", "the request does not follow a redirect (SAFE_REQUEST)");
      ok(call.init.method === "POST" && JSON.parse(String(call.init.body)).piece === "PR 1", "the body carries the claim's fields");
      ok(!("branch" in JSON.parse(String(call.init.body))), "a claim given no branch sends none");
    });

    await section("the claim carries the run's branch as its place, inside the server's bound (SMD-5193)", async () => {
      const bodyOf = async (branch: string) => {
        const s = stub(() => ({ body: { outcome: "claimed", claim: row(), token: "wc_x" } }));
        await claimWork(s.fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "lbl", branch });
        return JSON.parse(String(s.calls[0].init.body)) as Record<string, unknown>;
      };
      ok((await bodyOf("agent/smd-9-words")).branch === "agent/smd-9-words", "the body carries the branch");
      ok(CLAIM_BRANCH_MAX === 255 && (await bodyOf("b".repeat(255))).branch === "b".repeat(255), "a branch at the server's bound, 255 (migration 167), is sent");
      const past = await bodyOf("b".repeat(CLAIM_BRANCH_MAX + 1));
      const blank = await bodyOf("  ");
      ok(!("branch" in past) && !("branch" in blank) && past.ticket === "SMD-9", "one past the bound, or blank, is left out, and the claim is still made");
      // Made, then released before its branch was recorded (claim_changed, review passes 1 and 2): not a claim to run under.
      const changed = await claimWork(stub(() => ({ body: { outcome: "claimed", claim: row({ releasedAt: "t3", state: "released" }), token: "wc_" + "a".repeat(64), placeUnrecorded: "claim_changed" } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l", branch: "agent/smd-9-words" });
      ok(changed.kind === "error" && changed.detail.includes("claim_changed") && !changed.detail.includes("wc_"), "a claim answered claim_changed is no claim: an error, the run not started, no token in the detail");
      const notFilled = await claimWork(stub(() => ({ body: { outcome: "claimed", claim: row(), token: "wc_" + "a".repeat(64), placeUnrecorded: "not_filled", placeFields: { branch: "past_bound" } } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l", branch: "agent/smd-9-words" });
      ok(notFilled.kind === "claimed", "a branch not recorded (not_filled) leaves the claim made");
      // A REST core before 2.3.0 refuses `branch` as an unknown key, in zod 4's words: asked once more without it, so the
      // claim lands and only the place is lost (review pass 5). Any other refusal is the claim's own, asked once.
      const older = stub((_u, _m, b) => (isBranchBody(b) ? { status: 400, body: { code: "REFUSED_INPUT", issues: [{ path: "", message: 'Unrecognized key: "branch"' }] } } : { body: { outcome: "claimed", claim: row(), token: "wc_" + "c".repeat(64) } }));
      const olderReply = await claimWork(older.fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l", branch: "agent/smd-9-words" });
      ok(olderReply.kind === "claimed" && older.calls.length === 2 && !("branch" in JSON.parse(String(older.calls[1].init.body))),
        "a REST core before 2.3.0 refusing `branch` as an unknown key is asked once more without it, and the claim lands");
      const otherInput = stub(() => ({ status: 400, body: { code: "REFUSED_INPUT", issues: [{ path: "ticket", message: "Invalid string" }] } }));
      const otherReply = await claimWork(otherInput.fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l", branch: "agent/smd-9-words" });
      ok(otherReply.kind === "refused" && otherInput.calls.length === 1, "any other refused input is the claim's own: refused, asked once");
      // claim_changed with the claim still live keeps the claim and its token (review pass 2: dropping it left a live claim no token held).
      const changedLive = await claimWork(stub(() => ({ body: { outcome: "claimed", claim: row(), token: "wc_" + "b".repeat(64), placeUnrecorded: "claim_changed" } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l", branch: "agent/smd-9-words" });
      ok(changedLive.kind === "claimed" && changedLive.token === "wc_" + "b".repeat(64), "a claim answered claim_changed that still reads live is claimed, its token kept");
      // "Live" there may be the claim call's own row (a fill that names no claim): one renewal asks the brain (review pass 6).
      const changedRoute = (renew: Route) => stub((u) => (u.endsWith("/renew") ? renew : u.endsWith("/release") ? { body: { outcome: "released", claim: row({ state: "released" }) } } : { body: { outcome: "claimed", claim: row(), token: "wc_" + "d".repeat(64), placeUnrecorded: "claim_changed" } }));
      const holds = changedRoute({ body: { claim: row() } });
      const holdsReply = await claimWork(holds.fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l", branch: "agent/smd-9-words" });
      ok(holdsReply.kind === "claimed" && holds.calls.map((c) => c.url.replace(BASE, "")).join() === `/v1/claims,/v1/claims/${row().id}/renew`,
        "a claim_changed claim that reads live is checked with one renewal, and claimed when it lands");
      ok(JSON.parse(String(holds.calls[1].init.body)).branch === "agent/smd-9-words", "…the check renewal carrying the branch, so the place the claim missed is recorded (review pass 9)");
      // A renewal carries the branch it is given, an older REST core's refusal of it asked again without (review pass 9).
      const renewOld = stub((_u, _m, b) => (isBranchBody(b) ? { status: 400, body: { code: "REFUSED_INPUT", issues: [{ path: "", message: 'Unrecognized key: "branch"' }] } } : { body: { claim: row() } }));
      const renewOldReply = await renewClaim(renewOld.fetch, BASE, KEY, { id: row().id, token: "wc_" + "f".repeat(64), lease_seconds: 604800, branch: "agent/smd-9-words" });
      ok(renewOldReply.kind === "renewed" && renewOld.calls.length === 2 && JSON.parse(String(renewOld.calls[0].init.body)).branch === "agent/smd-9-words" && !("branch" in JSON.parse(String(renewOld.calls[1].init.body))),
        "a renewal sends the branch, and an older REST core refusing it is asked once more without");
      // A renewal answered claim_changed whose claim reads released is the claim ended; one still live, renewed (review pass 10).
      const renewReleased = await renewClaim(stub(() => ({ body: { claim: row({ releasedAt: "t3", state: "released" }), placeUnrecorded: "claim_changed" } })).fetch, BASE, KEY, { id: row().id, token: "wc_" + "f".repeat(64), lease_seconds: 86400, branch: "agent/smd-9-words" });
      const renewLive = await renewClaim(stub(() => ({ body: { claim: row(), placeUnrecorded: "claim_changed" } })).fetch, BASE, KEY, { id: row().id, token: "wc_" + "f".repeat(64), lease_seconds: 86400, branch: "agent/smd-9-words" });
      ok(renewReleased.kind === "ended" && renewLive.kind === "renewed", "a renewal answered claim_changed with the claim released is ended, as CLAIM_RELEASED is; one still live is renewed");
      const renewClosed = await renewClaim(stub(() => ({ body: { claim: row({ releasedAt: "t3", state: "released" }), placeUnrecorded: "claim_changed", ticketClosed: { status: "Done", statusType: "completed" } } })).fetch, BASE, KEY, { id: row().id, token: "wc_" + "f".repeat(64), lease_seconds: 86400 });
      ok(renewClosed.kind === "ended" && renewClosed.ticketClosed && renewReleased.kind === "ended" && !renewReleased.ticketClosed, "…saying the ticket closed where the reply does, as CLAIM_RELEASED's refusal does (review pass 11)");
      // The bound counted in characters as Postgres counts them: 200 emoji (400 UTF-16 units) fit; 256 don't (review pass 9).
      ok((await bodyOf("🌿".repeat(200))).branch === "🌿".repeat(200) && !("branch" in (await bodyOf("🌿".repeat(256)))), "the branch's bound counts characters, not UTF-16 units");
      // Back to the check renewal of a live claim_changed claim (changedRoute): refused, and its release refused too.
      const lost = changedRoute({ status: 409, body: { code: "CLAIM_RELEASED", message: "released" } });
      const lostReply = await claimWork(lost.fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l", branch: "agent/smd-9-words" });
      ok(lostReply.kind === "error" && lostReply.detail.includes("claim_changed") && lost.calls.some((c) => c.url.endsWith("/release")) && !lostReply.detail.includes("wc_"),
        "…and when that renewal is refused the run stops, the token given back with a release");
      // A release that doesn't land either is said: the claim may stay live with no token kept (review pass 8).
      const stuck = stub((u) => (u.endsWith("/renew") ? { status: 409, body: { code: "CLAIM_RELEASED", message: "released" } } : u.endsWith("/release") ? { status: 500, body: { code: "FAILED", message: "boom" } } : { body: { outcome: "claimed", claim: row(), token: "wc_" + "e".repeat(64), placeUnrecorded: "claim_changed" } }));
      const stuckReply = await claimWork(stuck.fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l", branch: "agent/smd-9-words" });
      ok(stuckReply.kind === "error" && stuckReply.detail.includes("may stay live with no token kept") && !stuckReply.detail.includes("wc_"),
        "…and when the release does not land either, the detail says a claim may stay live with no token kept");
      ok(lostReply.kind === "error" && !lostReply.detail.includes("may stay live"), "…which a release that lands does not say");
    });

    await section("a server message is masked and shortened: no token leaks into a reply detail", async () => {
      const r = await claimWork(stub(() => ({ status: 400, body: { code: "REFUSED_CLAIM_INPUT", message: "leaked wc_" + "d".repeat(64) } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(r.kind === "refused" && r.detail.includes("wc_…") && !/wc_[0-9a-f]{10}/.test(r.detail), "a wc_ token in a server message is masked in the detail");
      // The markdown-escaped form, which a server's message can carry: masked here as in a PR's text (SMD-4325).
      const esc = await claimWork(stub(() => ({ status: 400, body: { code: "REFUSED_CLAIM_INPUT", message: "leaked wc\\_" + "d".repeat(64) } })).fetch, BASE, KEY, { ticket: "SMD-9", lease_seconds: 86400, label: "l" });
      ok(esc.kind === "refused" && esc.detail.includes("wc_…") && !esc.detail.includes("d".repeat(10)), "the markdown-escaped wc\\_ form is masked in the detail too");
    });

    await section("the lapse rule step 0 and a round before its push read alike (SMD-5327 PR 2c-3a review pass 2)", () => {
      const t = (iso: string): number => Date.parse(iso);
      ok(lapseBound({ leaseEnd: "2026-12-22T00:00:00.000Z", startedAt: "2026-12-01T00:00:00.000Z" }) === t("2026-12-22T00:00:00.000Z"), "the bound: the lease's end as the record last knew it");
      ok(lapseBound({ startedAt: "2026-12-01T00:00:00.000Z" }) === t("2026-12-02T00:00:00.000Z") && lapseBound({ leaseEnd: "not a time", startedAt: "2026-12-01T00:00:00.000Z" }) === t("2026-12-02T00:00:00.000Z"), "never known, or not a time: the run's start plus a day");
      ok(Number.isNaN(lapseBound({ startedAt: "not a time" })), "neither reads: no bound (NaN)");
      const b = t("2026-12-22T00:00:00.000Z");
      ok(mayHaveLapsed(b, b + 1) && !mayHaveLapsed(b, b) && !mayHaveLapsed(b, b - 1), "may have lapsed only past the bound, not at it");
      ok(mayHaveLapsed(NaN, b), "a bound that can't be read: may have lapsed");
      const row = (id: string, claimedAt: string, renewedAt: string | null = null) => ({ id, claimedAt, renewedAt });
      const own = row("own", "2026-12-20T00:00:00.000Z", "2026-12-22T12:00:00.000Z");
      const ids = (xs: { id: string }[]): string => xs.map((x) => x.id).join();
      ok(ids(othersSinceLapse([own], "own", b)) === "", "the runner's own claim, renewed since the bound, is never another's");
      ok(ids(othersSinceLapse([own, row("made", "2026-12-22T06:00:00.000Z")], "own", b)) === "made", "another made since the bound counts");
      ok(ids(othersSinceLapse([own, row("renewed", "2026-12-19T00:00:00.000Z", "2026-12-22T06:00:00.000Z")], "own", b)) === "renewed", "another renewed since the bound counts, made before it");
      ok(ids(othersSinceLapse([own, row("old", "2026-12-19T00:00:00.000Z", "2026-12-21T00:00:00.000Z"), row("at", "2026-12-19T00:00:00.000Z", "2026-12-22T00:00:00.000Z")], "own", b)) === "", "another made and renewed before the bound, or renewed at it exactly, doesn't");
      ok(ids(othersSinceLapse([own, row("after", "2026-12-21T00:00:00.000Z"), row("before", "2026-12-19T00:00:00.000Z")], "own", NaN)) === "after", "no bound that reads: since the runner's own claim was made");
      ok(ids(othersSinceLapse([row("a", "2026-12-19T00:00:00.000Z"), row("b", "2026-12-01T00:00:00.000Z", null)], "own", NaN)) === "a,b", "no bound that reads and the runner's own not listed: every other claim");
    });

    await section("the token files round-trip, owner-only, never through a link", () => {
      const dir = claimsDir(fixture);
      const t = { id: "22222222-2222-4222-8222-222222222222", token: "wc_" + "b".repeat(64), ticket: "SMD-9", piece: "PR 1", lease_seconds: 86400 };
      writeToken(dir, t);
      ok(JSON.stringify(readToken(dir, t.id)) === JSON.stringify(t), "a token written is read back whole");
      ok((statSync(join(dir, `${t.id}.json`)).mode & 0o777) === 0o600, "the token file is 0600");
      writeToken(dir, { ...t, lease_seconds: 604800 });
      ok(readToken(dir, t.id).lease_seconds === 604800, "writing again updates the lease in place");

      const t2 = { id: "33333333-3333-4333-8333-333333333333", token: "wc_" + "c".repeat(64), ticket: "SMD-9", piece: null, lease_seconds: 86400 };
      writeToken(dir, t2);
      writeFileSync(join(dir, "44444444-not-a-token.json"), "{}\n", { mode: 0o600 });
      writeFileSync(join(dir, "notes.txt"), "ignored\n", { mode: 0o600 });
      const listed = listTokens(dir);
      ok(listed.tokens.length === 2 && listed.tokens.every((x) => x.token.startsWith("wc_")), "listTokens reads the valid tokens");
      ok(listed.unreadable.includes("44444444-not-a-token.json") && !listed.unreadable.includes("notes.txt"), "a malformed .json is reported, a non-.json file ignored");

      deleteToken(dir, t.id);
      ok(!existsSync(join(dir, `${t.id}.json`)), "deleteToken removes the file");
      deleteToken(dir, t.id);
      ok(true, "deleting a missing token file is a no-op, not an error");

      const linkId = "55555555-5555-4555-8555-555555555555";
      writeFileSync(join(fixture, "elsewhere.json"), JSON.stringify({ id: linkId, token: "wc_x", ticket: "SMD-9", lease_seconds: 1 }), { mode: 0o600 });
      symlinkSync(join(fixture, "elsewhere.json"), join(dir, `${linkId}.json`));
      let threw = false;
      try {
        readToken(dir, linkId);
      } catch {
        threw = true;
      }
      ok(threw, "readToken refuses a token file that is a symlink (O_NOFOLLOW)");
    });
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/claims-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
