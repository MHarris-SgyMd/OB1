/**
 * claims.ts — the runner's claim client over the stable brain's REST core (SMD-4087 cut 2c-1; docs/agent-runner.md,
 * decision 6 and "A run, step by step" steps 3, 8 and the hand-back). The runner — not the agent session — holds the
 * claim: it claims a ticket (or one piece) before it creates the branch, renews while the session runs and before it
 * publishes, and releases at merge or hand-back. Every call goes to the REST core with the runner's agent-kind key in
 * the `x-brain-key` header, hermetic (no redirect followed, TLS verified, a timeout), the same shape cut 1's
 * `readClaims` uses to read. The `fetch` is injected, so the self-check drives every reply offline with no network.
 *
 * The token the brain returns proves the claim to anyone under the runner's key, so it is kept in a 0600 file under the
 * runner's own directory (`<RUNNER_DIR>/claims/<id>.json`, SMD-4089), beside the runner's secrets and outside every
 * clone and every worktree's `.work-claims/` (decision 6): a token in the clone would sit where the sandboxed agent
 * writes, and could be deleted, rewritten or committed and published.
 *
 * This cut is the client and its offline self-check; the orchestrator that calls it on a real run, with the real key
 * and a model, is cut 2c-3 (it needs SMD-4089's keys and stable's `/api`).
 */

import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { NOT_JSON, SAFE_REQUEST, TIME_LIMITS, jsonOf, type Config, type Fetch } from "./facts.ts";
import { isObject } from "./guard.ts";
import { maskTokens, oneLine } from "./text.ts";

/** The server's bound on a claim's branch (migration 167's ob1_work_claim_place), in characters as Postgres counts them (code points). */
export const CLAIM_BRANCH_MAX = 255;

/** A branch the claim may carry: not blank, and inside the server's bound counted as it counts (review pass 9: counted in UTF-16 units, a branch it takes was left out). */
const branchToSend = (b: string | undefined): string | undefined => (b !== undefined && b.trim() !== "" && [...b].length <= CLAIM_BRANCH_MAX ? b : undefined);

/**
 * Whether a claim's or a renewal's answer is a REST core before 2.3.0 refusing `branch` as an unknown key: 400
 * REFUSED_INPUT whose issues name it in zod's words for a strict object's extra key ("Unrecognized key(s) in object:
 * 'branch'", or zod 4's `Unrecognized key: "branch"`). Any other refusal is the call's own.
 */
function refusedBranchKey(status: number, body: unknown): boolean {
  if (status !== 400 || !isObject(body) || body.code !== "REFUSED_INPUT" || !Array.isArray(body.issues)) return false;
  return body.issues.some((i) => isObject(i) && typeof i.message === "string" && /\bunrecognized key/i.test(i.message) && /\bbranch\b/.test(i.message));
}

/** A claim as the REST core returns it. Only the fields the runner reads; the server may send more. */
export type ClaimRow = {
  id: string;
  issue: string;
  piece: string | null;
  holder: string;
  holderKind: string | null;
  label: string;
  claimedAt: string;
  renewedAt: string | null;
  expiresAt: string;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByKind: string | null;
  releaseReason: string | null;
  state: string;
};

/**
 * A claim named in a WORK_CLAIMED refusal, or made on the work while a claim had lapsed. The REST core sends the fields
 * the claim rule's `WORK_CLAIMED` (docs/work-claims.md) acts on and no token: `ownKey` (the holder is the caller's own
 * key — another session of it, or this one without its token) and `expiresAt` (the lease end). It sends no label or
 * piece.
 */
export type HeldBy = { id: string; holder: string; holderKind: string | null; ownKey: boolean; expiresAt: string | null };

/** A ticket the brain records as closed — Done, Canceled or a Duplicate (core `ClosedTicket`): board-sync releases its claims at its next pass. */
export type ClosedInfo = { status: string | null; statusType: string };

/**
 * A renewal that revived a lapsed claim (SMD-3654, core `ClaimLapse`): when it had lapsed (`lapsedAt`), the claims made
 * or renewed on its work since (`others` — another agent may have built it), whether those couldn't be read
 * (`unreadable`), and how many more there are than named (`more`). The claim rule's "A lapse and its revival"
 * (docs/work-claims.md): with any of these, stop and tell the user before carrying on.
 */
export type Revived = { lapsedAt: string | null; others: HeldBy[]; unreadable: boolean; more: number };

/**
 * One reply from a claim operation, mapped from the REST core's status and body to the cases the claim rule's
 * reference acts on (docs/work-claims.md, "Reply codes"). The orchestrator (cut 2c-3) turns each into an action; this
 * cut only names them.
 */
export type ClaimReply =
  /** A new claim: keep the token. `ticketClosed` is set when the ticket was already closed — the brain still minted the token, so the runner keeps it and releases the claim at once (docs step 3). */
  | { kind: "claimed"; claim: ClaimRow; token: string; ticketClosed: ClosedInfo | null }
  /** A renewed claim. `revived` is set when the renewal brought a lapsed claim back; `ticketClosed` when its ticket has since closed. */
  | { kind: "renewed"; claim: ClaimRow; revived: Revived | null; ticketClosed: ClosedInfo | null }
  /** A released claim. `alreadyEnded` is set when it had already ended (board-sync closed the ticket, or an operator released it). */
  | { kind: "released"; claim: ClaimRow | null; alreadyEnded: boolean; detail: string }
  /** The work is held by another live claim (409 WORK_CLAIMED): its holders are named. */
  | { kind: "work-claimed"; heldBy: HeldBy[]; detail: string }
  /** The claim has ended — released, or lapsed and taken over (409 CLAIM_RELEASED): stop work on it. `ticketClosed` true means board-sync ended it because the ticket closed (done if the work merged, else tell the user). */
  | { kind: "ended"; ticketClosed: boolean; detail: string }
  /** The registry can't attribute the claim to the key (503 CLAIM_UNATTRIBUTED). `retryable` false means an operator must act. `lapsedAt` is set when the claim had also lapsed. */
  | { kind: "unattributed"; retryable: boolean; lapsedAt: string | null; detail: string }
  /** Any other refusal the server coded: CLAIM_NOT_YOURS, FORBIDDEN, REFUSED_CLAIM_KEY, REFUSED_CLAIM_INPUT, REFUSED_INPUT, CLAIM_NOT_FOUND. */
  | { kind: "refused"; code: string; detail: string }
  /** A transport failure, a non-JSON body, or a status the client doesn't map: no claim state can be read from it. */
  | { kind: "error"; detail: string };

/** The token file the runner keeps for a claim, under `<RUNNER_DIR>/claims/`. */
export type StoredToken = { id: string; token: string; ticket: string; piece: string | null; lease_seconds: number };

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** A short, printable one-line fragment of a server message, never a token (`wc_…` masked). */
const detail = (s: string): string => oneLine(maskTokens(s));

/** A claim row from a body's field, or null if it isn't shaped like one (only `id` and `issue` are required to trust it). */
function rowOf(v: unknown): ClaimRow | null {
  if (!isObject(v) || typeof v.id !== "string" || typeof v.issue !== "string") return null;
  return v as unknown as ClaimRow;
}

/** A held-claim entry (a WORK_CLAIMED holder, or a claim made while this one lapsed), keeping only the fields the runner acts on and never a token. */
const heldOf = (v: unknown): HeldBy => {
  const h = isObject(v) ? v : {};
  return { id: str(h.id) ?? "", holder: str(h.holder) ?? "", holderKind: str(h.holderKind), ownKey: h.ownKey === true, expiresAt: str(h.expiresAt) };
};

/** The bare brain URL (no trailing slash), or null when the config names none. */
export const brainBase = (cfg: Config): string | null => (cfg.restUrl ? cfg.restUrl.replace(/\/+$/, "") : null);

/** The request init the claim calls share: the key in a header (never the URL), no redirect followed, TLS verified, a timeout. */
function init(key: string, method: "GET" | "POST", body?: unknown): RequestInit {
  return {
    ...SAFE_REQUEST,
    method,
    headers: { "x-brain-key": key, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(TIME_LIMITS.request),
  };
}

/**
 * Whether the stable brain is reachable and says it is stable (docs step 0): `GET /v1/brain` answers, is a JSON object,
 * and its tier is `stable`. The runner claims only once this holds; cut 1's `readClaims` makes the same check to read.
 */
export async function brainReady(fetchImpl: Fetch, cfg: Config, key: string | null): Promise<{ ok: true; base: string } | { ok: false; detail: string }> {
  const base = brainBase(cfg);
  if (!base) return { ok: false, detail: "the config names no REST URL for the stable brain" };
  if (!key) return { ok: false, detail: "there is no brain key in the runner's directory (SMD-4089)" };
  let res: Response;
  try {
    res = await fetchImpl(`${base}/v1/brain`, init(key, "GET"));
  } catch (e) {
    return { ok: false, detail: `GET ${base}/v1/brain failed: ${detail(String((e as Error)?.message ?? e))}` };
  }
  if (!res.ok) return { ok: false, detail: `${base}/v1/brain answered ${res.status}` };
  const body = await jsonOf(res);
  if (body === NOT_JSON) return { ok: false, detail: `${base}/v1/brain answered a body that isn't JSON` };
  if (!isObject(body)) return { ok: false, detail: `${base}/v1/brain answered JSON that isn't an object` };
  const tier = str(body.tier);
  if (tier !== "stable") return { ok: false, detail: `the brain at ${base} says its tier is ${tier ?? "unset"}, not stable` };
  return { ok: true, base };
}

/** Map a claim response the ops didn't take as a success — any non-2xx, or a 200 whose body isn't the shape they expect — to a ClaimReply, by its coded body. */
function refusal(status: number, body: unknown): ClaimReply {
  const b = isObject(body) ? body : {};
  const code = str(b.code) ?? "";
  const message = str(b.message) ?? str(b.problem) ?? `status ${status}`;
  if (code === "WORK_CLAIMED") {
    const heldBy = Array.isArray(b.heldBy) ? b.heldBy.map(heldOf) : [];
    return { kind: "work-claimed", heldBy, detail: detail(message) };
  }
  if (code === "CLAIM_RELEASED") return { kind: "ended", ticketClosed: b.ticketClosed === true, detail: detail(message) };
  if (code === "CLAIM_UNATTRIBUTED") return { kind: "unattributed", retryable: b.retryable === true, lapsedAt: str(b.lapsedAt), detail: detail(message) };
  if (code === "CLAIM_NOT_YOURS" || code === "FORBIDDEN" || code === "REFUSED_CLAIM_KEY" || code === "REFUSED_CLAIM_INPUT" || code === "REFUSED_INPUT" || code === "CLAIM_NOT_FOUND") {
    return { kind: "refused", code, detail: detail(message) };
  }
  return { kind: "error", detail: detail(code ? `${code}: ${message}` : `the brain answered ${status}: ${message}`) };
}

/** The `ticketClosed` field of a 2xx claim/renew result, as the core serializes it (`{status, statusType}`), or null. */
function closedOf(v: unknown): ClosedInfo | null {
  if (!isObject(v)) return null;
  const statusType = str(v.statusType);
  if (statusType === null) return null;
  return { status: str(v.status), statusType };
}

/** The revived-lapse from a 2xx renew result's `lapsed` field (core `ClaimLapse` `{at, claimedSince, moreSince}`), or null for a renewal of a live claim. */
function revivedOf(v: unknown): Revived | null {
  if (!isObject(v)) return null;
  const since = v.claimedSince;
  const others = Array.isArray(since) ? since.map(heldOf) : [];
  return { lapsedAt: str(v.at), others, unreadable: since === null, more: typeof v.moreSince === "number" ? v.moreSince : 0 };
}

/** Perform one claim request and read its reply, never throwing: a transport failure is an `error` reply. */
async function call(fetchImpl: Fetch, url: string, requestInit: RequestInit): Promise<{ status: number; body: unknown } | { error: string }> {
  try {
    const res = await fetchImpl(url, requestInit);
    return { status: res.status, body: await jsonOf(res) };
  } catch (e) {
    return { error: detail(String((e as Error)?.message ?? e)) };
  }
}

/**
 * Claim a ticket, or one piece of it, before the branch is made (docs step 3). `piece` is omitted for the whole ticket.
 * Returns the claim and its token to keep, or the reason it was refused. The caller writes the token file (`writeToken`).
 * `branch` is the claim's place (SMD-5193, migration 167): the branch the run is about to make, so a reader of the claim
 * needn't parse its label. It is sent only inside the server's bound (CLAIM_BRANCH_MAX): one past it would be left
 * unrecorded, and one over 4000 characters would refuse the claim. A REST core before 2.3.0 refuses `branch` as an
 * unknown key (400 REFUSED_INPUT): the claim is asked once more without it, so only the place is lost (review pass 5).
 */
export async function claimWork(fetchImpl: Fetch, base: string, key: string, input: { ticket: string; piece?: string; lease_seconds: number; label: string; branch?: string }): Promise<ClaimReply> {
  const branch = branchToSend(input.branch);
  const body = { ticket: input.ticket, ...(input.piece === undefined ? {} : { piece: input.piece }), lease_seconds: input.lease_seconds, label: input.label };
  let r = await call(fetchImpl, `${base}/v1/claims`, init(key, "POST", branch === undefined ? body : { ...body, branch }));
  if (branch !== undefined && !("error" in r) && refusedBranchKey(r.status, r.body)) r = await call(fetchImpl, `${base}/v1/claims`, init(key, "POST", body));
  if ("error" in r) return { kind: "error", detail: `claim_work failed: ${r.error}` };
  if (r.status === 200 && isObject(r.body)) {
    const claim = rowOf(r.body.claim);
    const token = str(r.body.token);
    // The claim was made, then ended or changed hands before its place was recorded (SMD-5193 PR 2 review passes 1, 2
    // and 6). Released in the reply: its token holds nothing, so the run stops as for any claim not made, nothing moved,
    // and a later tick tries again. Live in the reply proves nothing, since a fill that names no claim leaves the claim
    // call's own row in it: one renewal with the token asks the brain. Renewed, the claim is this key's and the run goes
    // on; else the token is given back (a release, best effort, so a claim it may still hold isn't left a day) and the
    // run stops.
    if (r.body.placeUnrecorded === "claim_changed" && claim && token) {
      if (typeof claim.releasedAt === "string" || claim.state === "released") return { kind: "error", detail: "claim_work made the claim, then it was released before its branch was recorded (claim_changed): not run" };
      const check = await renewClaim(fetchImpl, base, key, { id: claim.id, token, lease_seconds: input.lease_seconds, ...(branch === undefined ? {} : { branch }) });
      if (check.kind === "renewed") return { kind: "claimed", claim: check.claim, token, ticketClosed: closedOf(r.body.ticketClosed) ?? check.ticketClosed };
      const rel = await releaseClaim(fetchImpl, base, key, { id: claim.id, token, reason: "claim_work answered claim_changed and a renewal to check it did not land: not run" });
      // A release that didn't land leaves a claim of this key that may be live with no token kept: said, so a person can
      // release it with the operator key or let its lease run out (review pass 8).
      const left = rel.kind === "released" ? "" : `; its release did not land either (${rel.kind}), so claim ${claim.id} may stay live with no token kept until its lease ends or an operator releases it`;
      return { kind: "error", detail: `claim_work made the claim, then said it ended or changed hands before its branch was recorded (claim_changed), and a renewal to check it answered ${check.kind}: not run${left}` };
    }
    // A ticket already closed still mints a token (the claim is made): keep it and release at once (docs step 3), never drop it unreleased.
    if (claim && token) return { kind: "claimed", claim, token, ticketClosed: closedOf(r.body.ticketClosed) };
    return { kind: "error", detail: "claim_work answered 200 in a shape the runner doesn't know" };
  }
  return refusal(r.status, r.body);
}

/**
 * Renew a claim's lease (docs steps 5 and 8): the id and the token, and the lease to renew with. A reply that revived a
 * lapsed claim names when it had lapsed and any claim made or renewed on its work since (CLAUDE.md step 4).
 */
export async function renewClaim(fetchImpl: Fetch, base: string, key: string, input: { id: string; token: string; lease_seconds: number; branch?: string }): Promise<ClaimReply> {
  // `branch` keeps the claim's place current (SMD-5193 PR 2 review pass 9: no runner renewal sent it, so a place the claim
  // missed was never recorded). A REST core before 2.3.0 refuses it as an unknown key: asked again without it.
  const url = `${base}/v1/claims/${encodeURIComponent(input.id)}/renew`;
  const branch = branchToSend(input.branch);
  const body = { token: input.token, lease_seconds: input.lease_seconds };
  let r = await call(fetchImpl, url, init(key, "POST", branch === undefined ? body : { ...body, branch }));
  if (branch !== undefined && !("error" in r) && refusedBranchKey(r.status, r.body)) r = await call(fetchImpl, url, init(key, "POST", body));
  if ("error" in r) return { kind: "error", detail: `renew_claim failed: ${r.error}` };
  if (r.status === 200 && isObject(r.body)) {
    const claim = rowOf(r.body.claim);
    if (!claim) return { kind: "error", detail: "renew_claim answered 200 in a shape the runner doesn't know" };
    // Renewed, then the claim ended or changed hands before its place was recorded (claim_changed): the reply's claim
    // is the claim as it stands now, and one that reads released is ended, as CLAIM_RELEASED is (review pass 10: a
    // publish went on under it). One that reads live is taken as renewed: what that leaves open is SMD-5346's.
    if (r.body.placeUnrecorded === "claim_changed" && (typeof claim.releasedAt === "string" || claim.state === "released")) {
      // A ticket the reply says closed is said, as CLAIM_RELEASED's refusal says it: board-sync may have been what released it.
      return { kind: "ended", ticketClosed: closedOf(r.body.ticketClosed) !== null, detail: "renew_claim renewed the claim, then it was released before its place was recorded (claim_changed): stop work on it" };
    }
    return { kind: "renewed", claim, revived: revivedOf(r.body.lapsed), ticketClosed: closedOf(r.body.ticketClosed) };
  }
  return refusal(r.status, r.body);
}

/** How many pages of a ticket's claims `listClaims` reads before it says there are more than it reads. */
const LIST_PAGES = 10;

/**
 * A ticket's claims, lapsed and released ones among them (GET /v1/claims, `include_ended`, paged to the end): CLAUDE.md
 * step 4's check when a claim may have lapsed, for a claim made or renewed on its work after its lease ran out (cut 3b-3b
 * review pass 1), and the read of a claim whose token is gone while its release is owed (review pass 5). A claim row
 * that can't be read, or a page past the tenth, is a problem, never a shorter list.
 */
export async function listClaims(fetchImpl: Fetch, base: string, key: string, ticket: string): Promise<{ ok: true; claims: ClaimRow[] } | { ok: false; detail: string }> {
  const claims: ClaimRow[] = [];
  let after: string | null = null;
  for (let page = 0; page < LIST_PAGES; page++) {
    const query = `ticket=${encodeURIComponent(ticket)}&include_ended=true&limit=100${after === null ? "" : `&after=${encodeURIComponent(after)}`}`;
    const r = await call(fetchImpl, `${base}/v1/claims?${query}`, init(key, "GET"));
    if ("error" in r) return { ok: false, detail: `list_claims failed: ${r.error}` };
    if (r.status !== 200 || !isObject(r.body) || !Array.isArray(r.body.claims)) return { ok: false, detail: `list_claims answered ${r.status} in a shape the runner doesn't know` };
    for (const c of r.body.claims) {
      const row = rowOf(c);
      if (!row || typeof row.claimedAt !== "string") return { ok: false, detail: "list_claims answered a claim the runner can't read" };
      claims.push(row);
    }
    if (r.body.truncated !== true) return { ok: true, claims };
    after = str(r.body.cursor);
    if (after === null) return { ok: false, detail: "list_claims said more follow, with no cursor" };
  }
  return { ok: false, detail: `the ticket has more claims than the runner reads (${LIST_PAGES} pages)` };
}

/**
 * Release a claim at merge or hand-back (docs steps 9 and 12): the id, the token, and a reason. A claim board-sync
 * already ended answers `already_released`, which is the release done; the caller then deletes the token file.
 */
export async function releaseClaim(fetchImpl: Fetch, base: string, key: string, input: { id: string; token: string; reason: string }): Promise<ClaimReply> {
  const r = await call(fetchImpl, `${base}/v1/claims/${encodeURIComponent(input.id)}/release`, init(key, "POST", { token: input.token, reason: input.reason }));
  if ("error" in r) return { kind: "error", detail: `release_claim failed: ${r.error}` };
  if (r.status === 200 && isObject(r.body)) {
    const outcome = str(r.body.outcome);
    if (outcome === "released" || outcome === "already_released") {
      return { kind: "released", claim: rowOf(r.body.claim), alreadyEnded: outcome === "already_released", detail: detail(str(r.body.message) ?? outcome) };
    }
    return { kind: "error", detail: "release_claim answered 200 in a shape the runner doesn't know" };
  }
  return refusal(r.status, r.body);
}

/**
 * What a stamp came to (SMD-4596). A stamp says whose move a claim is; it is not a renewal and moves no lease, so no
 * reply here changes what the runner does with the claim. `no-route` is a brain from before the stamps (a release
 * without migrations 158 and 159): its REST core answers 404 `NO_ROUTE` to the path.
 */
export type StampReply =
  /** The brain took it: `changed` false when the claim's last stamp already said the same and nothing was written. */
  | { kind: "stamped"; changed: boolean }
  /** The brain has no such route yet. */
  | { kind: "no-route" }
  /** The brain refused it by a code: CLAIM_RELEASED, CLAIM_NOT_YOURS, CLAIM_UNATTRIBUTED, CLAIM_NOT_FOUND, REFUSED_CLAIM_INPUT, FORBIDDEN. */
  | { kind: "refused"; code: string; detail: string }
  /** A transport failure, a fault, or an answer in a shape the client doesn't know. */
  | { kind: "error"; detail: string };

/**
 * Stamp whose move a claim the runner holds is (`POST /v1/claims/{id}/waiting`, SMD-4596): the id, the token, the state
 * (`maintainer` unless given) and a note saying what is asked. The runner stamps `maintainer` when it publishes
 * (publish.ts), always with a note; a rework round stamps `work` as it takes the PR back (SMD-5327 PR 2a; docs,
 * "Responding to review"), with no note unless given (review pass 3). The session the runner starts does not stamp, as
 * it does not renew or release. Never throws, and never carries the token in a reply.
 */
export async function stampWaiting(fetchImpl: Fetch, base: string, key: string, input: { id: string; token: string } & ({ state?: "maintainer"; note: string } | { state: "work"; note?: string })): Promise<StampReply> {
  const r = await call(fetchImpl, `${base}/v1/claims/${encodeURIComponent(input.id)}/waiting`, init(key, "POST", { state: input.state ?? "maintainer", token: input.token, ...(input.note !== undefined ? { note: input.note } : {}) }));
  if ("error" in r) return { kind: "error", detail: `set_claim_waiting failed: ${r.error}` };
  const b = isObject(r.body) ? r.body : {};
  if (r.status === 200) {
    const outcome = str(b.outcome);
    if (outcome === "stamped" || outcome === "unchanged") return { kind: "stamped", changed: outcome === "stamped" };
    return { kind: "error", detail: "set_claim_waiting answered 200 in a shape the runner doesn't know" };
  }
  const code = str(b.code) ?? "";
  if (r.status === 404 && code === "NO_ROUTE") return { kind: "no-route" };
  if (/^(CLAIM_[A-Z_]+|REFUSED_[A-Z_]+|FORBIDDEN)$/.test(code)) return { kind: "refused", code, detail: detail(str(b.message) ?? str(b.problem) ?? `status ${r.status}`) };
  return { kind: "error", detail: detail(`the brain answered ${r.status}${code ? ` ${code}` : ""}${str(b.message) ? `: ${str(b.message)}` : ""}`) };
}

// ── The token files, under <RUNNER_DIR>/claims/ (decision 6) ──────────────────────────────────────────────────────

/** The directory the runner keeps its claim tokens in, beside its secrets. */
export const claimsDir = (runnerDir: string): string => join(runnerDir, "claims");

/** The token's file path. The id is a uuid from the brain, so it is a safe file name; a stored file's name is never trusted as one. Exported for the to-do a rework round run by hand prints (live-round.ts `roundWhere`). */
export const tokenFile = (dir: string, id: string): string => join(dir, `${id}.json`);

/**
 * Write a claim's token to `<claimsDir>/<id>.json`, owner-only, never through a link. The directory is made 0700 first.
 * Called as soon as the brain answers `claimed` (docs step 3), and again when the lease changes (a week at the PR).
 */
export function writeToken(dir: string, t: StoredToken): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Whole or not at all (cut 3b-3a review pass 3), as a run's record is: a temp file beside it, written in full and
  // synced, renamed over it. A torn token could neither be renewed nor released, and a published run holds its claim a
  // week. The temp's name doesn't end `.json`, so listTokens never reads one.
  const file = tokenFile(dir, t.id);
  const tmp = `${file}.${process.pid}.tmp`;
  const text = Buffer.from(`${JSON.stringify(t)}\n`);
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    for (let at = 0; at < text.length; ) at += writeSync(fd, text, at, text.length - at);
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, file);
  } catch (e) {
    try {
      closeSync(fd);
    } catch {
      // Closed already.
    }
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Whose a release's answer says the claim's end was (cut 3b-3a review pass 3). `released`: the brain released it now,
 * or had already released it with this very reason (the runner's own earlier release, whose answer was lost: the brain
 * answers any second release `already_released`, the holder's own included). `ended`: the brain had ended it some other
 * way (board-sync after its ticket closed, an operator, a take-over after it lapsed), so its work may be someone else's
 * now. null: not released now (owed).
 */
export function releaseOf(reply: ClaimReply, reason: string): "released" | "ended" | null {
  if (reply.kind === "ended") return "ended";
  if (reply.kind !== "released") return null;
  if (!reply.alreadyEnded) return "released";
  return reply.claim?.releaseReason === reason ? "released" : "ended";
}

/** A lapse during which another claim was made or renewed on the work (`renewalOf`, and step 0's list of the claims, reconcile.ts). */
export const LAPSED_OTHERS = "The claim had lapsed, and another claim was made or renewed on its work meanwhile, so someone else may have worked on it";

/** The day's lease step 8's renewal holds a claim to before publishing: a claim never ends sooner after its run began. */
const LEASE_DAY_MS = 86_400_000;

/**
 * The time past which a published run's claim may have lapsed, in ms (step 0, reconcile.ts, and a rework round before
 * its push, round-push.ts `roundPush`; moved here by SMD-5327 PR 2c-3a review pass 2, so the two read one rule): the
 * lease's end as its record last knew it; never known, the run's start plus a day, since a first run's step 8 renewal
 * holds the claim a day, and the week's renewal after the PR opens may not have landed (cut 3b-3b review pass 2). NaN
 * when neither reads. A lapse is monotone: within the bound no lapse was possible, whatever a renewal whose answer was
 * lost did.
 */
export const lapseBound = (r: { leaseEnd?: string | null; startedAt: string }): number => Date.parse(r.leaseEnd ?? "") || Date.parse(r.startedAt) + LEASE_DAY_MS;

/** Whether the claim may have lapsed at `nowMs`: past its bound (`lapseBound`), or with a bound that can't be read. */
export const mayHaveLapsed = (bound: number, nowMs: number): boolean => !Number.isFinite(bound) || nowMs > bound;

/**
 * The ticket's claims, other than `claimId`, made or renewed since the claim may have lapsed: since `bound`
 * (`lapseBound`); with no bound that can be read, since the runner's own claim was made, from the same listing; without
 * that either, every other claim (cut 3b-3b review passes 3, 4). Any of them is someone else's work on the ticket
 * (LAPSED_OTHERS). Called only once the claim may have lapsed (`mayHaveLapsed`): within the bound, a sibling piece's
 * renewal is no sign of a lapse (SMD-5327 PR 2c-3a review pass 2).
 */
export function othersSinceLapse<T extends Pick<ClaimRow, "id" | "claimedAt" | "renewedAt">>(claims: readonly T[], claimId: string, bound: number): T[] {
  const own = claims.find((c) => c.id === claimId);
  const from = Number.isFinite(bound) ? bound : own ? Date.parse(own.claimedAt) : NaN;
  const since = (x: string | null): boolean => x !== null && (!Number.isFinite(from) || Date.parse(x) > from);
  return claims.filter((c) => c.id !== claimId && (since(c.claimedAt) || since(c.renewedAt)));
}

/**
 * What a renewal of a published or publishing run's claim says (cut 3b-3b, as step 8 reads one, publish.ts
 * renewVerdict), read by step 0 (reconcile.ts) and by a rework round before its push (round-push.ts `roundPush`; moved
 * here from reconcile.ts by SMD-5327 PR 2c-3a, as round code imports no reconcile.ts): held, so the runner carries on;
 * retried next tick (the brain unreachable, the registry not yet able to attribute the key, an operator who must act,
 * or a refusal of the runner's own key: until one is mended it neither renews nor releases, CLAUDE.md step 4); or
 * taken, in the runner's words: the claim is no longer the runner's to hold (`closed`: its ticket closed, so its PR is
 * read again first; `gone`: the brain has no such claim, so none is owed).
 */
export function renewalOf(reply: ClaimReply): { held: true } | { held: false; retry: string } | { held: false; taken: string; closed?: true; gone?: true } {
  if (reply.kind === "renewed") {
    if (reply.ticketClosed) return { held: false, taken: "The ticket closed while its PR was open", closed: true };
    const rv = reply.revived;
    if (rv && (rv.others.length > 0 || rv.more > 0)) return { held: false, taken: LAPSED_OTHERS };
    if (rv?.unreadable) return { held: false, taken: "The claim had lapsed, and the claims made or renewed on its work meanwhile couldn't be read, so someone else may have worked on it" };
    return { held: true };
  }
  if (reply.kind === "ended") return reply.ticketClosed ? { held: false, taken: "Board-sync released the claim because the ticket closed while its PR was open", closed: true } : { held: false, taken: "The claim was released by someone else, or taken over after it lapsed" };
  if (reply.kind === "work-claimed") return { held: false, taken: "The claim had lapsed, and another claim now holds its work" };
  if (reply.kind === "unattributed") return { held: false, retry: reply.retryable ? "the registry can't attribute the key yet" : "an operator must act: the registry can't attribute the key" };
  if (reply.kind === "error") return { held: false, retry: `the renewal couldn't reach the brain: ${maskTokens(reply.detail).slice(0, 160)}` };
  // A claim the brain has no more is no longer the runner's to hold: nothing to release. Any other refusal (the claim
  // not this key's, a key refused or not allowed to claim) is the runner's own setup at fault, not the work's: retried,
  // and said, until a person mends it, rather than taking every open PR for someone else's at once (review pass 2).
  if (reply.kind === "refused") return reply.code === "CLAIM_NOT_FOUND" ? { held: false, taken: "The brain has no such claim any more", gone: true } : { held: false, retry: `the brain refused the renewal (${reply.code}): a person must mend the runner's key or claim` };
  return { held: false, retry: `the brain answered the renewal as ${reply.kind}` };
}

/**
 * What is at a claim's token path, read without following a link (cut 3b-3a): a file, nothing, or something odd (a
 * link, a directory). Step 0's reconcile reads it so: a run that died still holds its claim, its token kept; one that
 * ended released it first, its token deleted once the release landed. Something odd there is never taken for a release
 * that landed: the claim is read as held, and its token as one that can't be read.
 */
export function tokenState(dir: string, id: string): "file" | "none" | "odd" {
  try {
    return lstatSync(tokenFile(dir, id)).isFile() ? "file" : "odd";
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "none" : "odd";
  }
}

/** Whether a claim's token file is there (tokenState's `file`). */
export const hasToken = (dir: string, id: string): boolean => tokenState(dir, id) === "file";

/** Read a claim's token file, never through a link; throws if it isn't there or isn't a token. */
export function readToken(dir: string, id: string): StoredToken {
  const fd = openSync(tokenFile(dir, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed) || typeof parsed.id !== "string" || typeof parsed.token !== "string" || typeof parsed.ticket !== "string" || typeof parsed.lease_seconds !== "number") {
    throw new Error(`not a claim token file: ${tokenFile(dir, id)}`);
  }
  return { id: parsed.id, token: parsed.token, ticket: parsed.ticket, piece: str(parsed.piece), lease_seconds: parsed.lease_seconds };
}

/**
 * Every stored token, read on resume to renew or release each (docs step 0). An unreadable or malformed file is skipped,
 * its name returned, and so is a copy whose name isn't its claim's id; a directory that can't be read is said as one
 * entry (SMD-4087 cut 3b-3d review pass 4).
 */
export function listTokens(dir: string): { tokens: StoredToken[]; unreadable: string[] } {
  const tokens: StoredToken[] = [];
  const unreadable: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    // A directory that isn't there holds no tokens; one that can't be read is said, since it may hold some (SMD-4087
    // cut 3b-3d review pass 4).
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable.push("(the claims directory itself)");
    return { tokens, unreadable };
  }
  for (const name of names) {
    const m = /^(.+)\.json$/.exec(name);
    if (!m) continue;
    try {
      const t = readToken(dir, m[1]);
      // A copy under another name (a Finder duplicate) is no token the runner wrote: deleting the claim's own file
      // would never remove it, so it is said, not counted (review pass 4).
      if (t.id !== m[1]) throw new Error(`it holds claim ${t.id}'s token`);
      tokens.push(t);
    } catch {
      unreadable.push(name);
    }
  }
  return { tokens, unreadable };
}

/** Delete a claim's token file once its release has landed (CLAUDE.md step 6). A missing file is already gone, not an error. */
export function deleteToken(dir: string, id: string): void {
  try {
    unlinkSync(tokenFile(dir, id));
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
  }
}
