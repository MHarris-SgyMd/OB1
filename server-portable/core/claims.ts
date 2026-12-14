// Work claims (SMD-3598): who holds a ticket, or one piece of it, under a lease
// — migration 115's four functions (SMD-3597) as operations of the core, so the
// REST core and the MCP server answer them alike. The database decides every
// rule: who holds a claim (the key and the token), what is in the way, who may
// force a release (an operator by agent id). This file passes the caller's
// envelope and turns 115's answers into values and refusals, saying what 115
// cannot: a claim held by the caller's own key, and one refused only because
// the registry cannot give the caller's agent id. It keeps the token — a bearer
// secret to its key — in claim_work's one answer and a bind parameter: no
// refusal, error message or log line carries it.

import type { Principal } from "../auth.ts";
import { ClaimRefused, ListCursorRefused, UUID_RE, type ClaimLease, type ClaimLeaseWork, type ClaimPlace, type PlaceFields, type PlaceUnrecorded, type ClosedTicket, type ReleasedClaim, type WaitingUnread, type WorkClaim } from "../store.ts";
import { asked, unattributedAs, notOperator, operatorGate } from "./caller.ts";
import type { Ctx } from "./context.ts";
import { claimCursor, parseClaimCursor, sameClaimSelection, type ClaimSelection } from "./list-cursor.ts";
import { ok, refuse, type HeldClaim, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import { actorOf } from "./writes.ts";
import { readFailedLine } from "../sqlstate.ts";

/**
 * A renewal that revived a lapsed claim (SMD-3654): when its lease had run out,
 * and the claims made or renewed on its work since — work another agent may
 * have built on while it was free, each with its `renewedAt`. `claimedSince`
 * is null when they could not be read, and holds the first SINCE_MAX,
 * `moreSince` counting the rest. `at` is null when
 * the lease before the renewal could not be read, so whether it had lapsed is
 * unknown (review pass 1: that was said as nothing at all). Absent on a renewal
 * of a live claim. 115 revives a lapsed claim nothing covers without a word;
 * this is the word.
 */
export type ClaimLapse = { at: string | null; claimedSince: (HeldClaim & { renewedAt: string | null; state: WorkClaim["state"]; releasedAt: string | null })[] | null; moreSince?: number };
/** How many of the claims made since a lapse a reply names (review pass 1: a long lapse could list without end). */
const SINCE_MAX = 10;
/** claim_work's value: the claim, and on `claimed` the token that proves it — shown this once. `ticketClosed` when the brain records its ticket as closed: board-sync releases the claim at its next pass (SMD-3600). */
/**
 * `placeUnrecorded`: a place was given and not all of it recorded (SMD-5193; store.ts's ClaimAnswer says each cause);
 * `placeFields` names the fields the fill did not record, and why.
 */
export type ClaimWorkResult = { outcome: "claimed" | "renewed"; claim: WorkClaim; token?: string; lapsed?: ClaimLapse; ticketClosed?: ClosedTicket; placeUnrecorded?: PlaceUnrecorded; placeFields?: PlaceFields };
export type ClaimWorkCode = "WORK_CLAIMED" | "CLAIM_LIMIT" | "REFUSED_CLAIM_INPUT" | "REFUSED_CLAIM_KEY" | "CLAIM_RELEASED" | "CLAIM_UNATTRIBUTED";
export type RenewClaimResult = { claim: WorkClaim; lapsed?: ClaimLapse; ticketClosed?: ClosedTicket; placeUnrecorded?: PlaceUnrecorded; placeFields?: PlaceFields };
export type RenewClaimCode = "CLAIM_NOT_FOUND" | "CLAIM_NOT_YOURS" | "CLAIM_RELEASED" | "WORK_CLAIMED" | "REFUSED_CLAIM_INPUT" | "CLAIM_UNATTRIBUTED";
export type ReleaseClaimResult = { outcome: "released" | "already_released"; claim: WorkClaim };
export type ReleaseClaimCode = "CLAIM_NOT_FOUND" | "CLAIM_NOT_YOURS" | "REFUSED_CLAIM_INPUT" | "CLAIM_UNATTRIBUTED";
/** A page of work claims (SMD-3606 PR 2): `cursor` the next page's `after` while more follow, else null; `remaining` how many follow this page; `truncated` whether any do (remaining > 0); `pastCursor` whether this page followed a cursor, so an empty one reads as the walk's end, not an empty board. */
export type ListClaimsResult = { claims: WorkClaim[]; truncated: boolean; cursor: string | null; remaining: number; pastCursor: boolean; waitingRead: boolean; waitingUnread?: WaitingUnread };
/**
 * set_claim_waiting's value (SMD-4596, migration 158): whether a stamp was written (`stamped`) or the caller's kind of
 * stamp said it already (`unchanged`), and the claim with its `waiting` as it reads now. Under a park a holder's stamp
 * is written and the claim still reads parked, the stamp beneath (`waiting.under`). Never a token.
 */
export type SetClaimWaitingResult = { outcome: "stamped" | "unchanged"; claim: WorkClaim };
export type SetClaimWaitingCode = "CLAIM_NOT_FOUND" | "CLAIM_NOT_YOURS" | "CLAIM_RELEASED" | "REFUSED_NOT_OPERATOR" | "REFUSED_CLAIM_INPUT" | "CLAIM_UNATTRIBUTED";

/** 115's own release reason for a claim taken over after it lapsed (its claim_work writes it). */
export const TAKEN_OVER = "lapsed; taken over";
/**
 * Whether board-sync ended a claim because its ticket closed (SMD-3600): 118's reason for this ticket, word for word —
 * `<issue> closed: <status> (<settled type>); <run>` — by a releaser neither an operator nor an agent (board-sync's key
 * is ingested, or unclassified on a brain that never classified it). An operator's or a holder's own reason worded
 * alike is theirs to be read as written (review pass 2).
 */
export const closedBySync = (issue: string | null | undefined, reason: string | null | undefined, kind: string | null | undefined): boolean => {
  if (!issue || !reason || kind === "operator" || kind === "agent") return false;
  const head = `${issue} closed: `;
  return reason.startsWith(head) && /^.+ \((?:completed|canceled|duplicate)\); .+$/.test(reason.slice(head.length));
};

/** The claim's holder is the caller's own key — another session of it, or this one without its token — so the words say so rather than name the caller's key as someone else's. */
const ownKey = (principal: Principal, c: WorkClaim | null) => !!c && c.holder === principal.name;
const held = (principal: Principal) => (c: WorkClaim): HeldClaim => ({ id: c.id, issue: c.issue, piece: c.piece, holder: c.holder, holderKind: c.holderKind, claimedAt: c.claimedAt, expiresAt: c.expiresAt, ownKey: ownKey(principal, c) });
/** A claim that ended, refused a renewal: by whom and why, and whether it was taken over — work to stop. */
const releasedRefusal = (id: string, c: WorkClaim | null) =>
  refuse({ code: "CLAIM_RELEASED", retryable: false, id, releasedAt: c?.releasedAt ?? null, takenOver: c?.releaseReason === TAKEN_OVER, releasedBy: c?.releasedBy ?? null, reason: c?.releaseReason ?? null, ticketClosed: closedBySync(c?.issue, c?.releaseReason, c?.releasedByKind) });
const notYoursRefusal = (principal: Principal, id: string, c: WorkClaim | null, forced: boolean) =>
  refuse({ code: "CLAIM_NOT_YOURS", retryable: false, id, holder: c?.holder ?? "", forced, ownKey: ownKey(principal, c), expiresAt: c?.expiresAt ?? null });
/** A token as claim_work mints it: lower-case hex. One a model upper-cased is the same token. */
const tokenOf = (t: string | undefined) => t?.toLowerCase();

/**
 * 115's own words for an argument it refused: never a token (it names the token's rule, not its value) — with a hint
 * for the two swaps an agent makes: a claim id where the token goes, a piece inside the ticket.
 */
const argumentRefused = (e: ClaimRefused, given: { token?: string; ticket?: string } = {}) => {
  const hint = e.problem === "token" && given.token !== undefined && UUID_RE.test(given.token.trim()) ? " — that is a claim id; the token is the wc_ value claim_work returned"
    : e.problem === "ticket" && given.ticket !== undefined && /^\s*[A-Za-z][A-Za-z0-9]*-\d+\s+\S/.test(given.ticket) ? " — pass the ticket's key as `ticket` and the rest (e.g. `PR 4`) as `piece`"
    : "";
  return refuse({ code: "REFUSED_CLAIM_INPUT", retryable: false, problem: e.problem, message: e.message + hint });
};

/**
 * This key's own claim, made under its agent id, while that id is not to hand (the registry away or set up wrong):
 * 115 matches such a claim by the id alone, so the holder's own key and token read as another's. Only when the
 * token given is this claim's — read against its hash — is it said as that, never as CLAIM_NOT_YOURS: an agent told
 * its token is wrong may drop a good one and lose the work to a takeover. A wrong token stays CLAIM_NOT_YOURS.
 */
async function ownWhileAway(ctx: Ctx, principal: Principal, claim: WorkClaim | null, token: string | undefined): Promise<boolean> {
  if (principal.agentId !== undefined || !claim || token === undefined || claim.holder !== principal.name || claim.holderAgentId === null) return false;
  return (await ctx.store()).claimTokenIs(claim.id, token);
}
/**
 * Its callers hold no agent id. With no registry failure named either, the cause is registry_unknown. `expiresAt`, the
 * caller's own claim's lease: one run out is said (`lapsedAt`), since another claim may cover its work by now, which
 * 115 would name once the registry answers (SMD-3705 review pass 1: "keep the token" hid it).
 */
const unattributedRefusal = (principal: Principal, id: string, forced: boolean, expiresAt?: string | null) => {
  const facts = { id, forced, ...(expiresAt && Date.parse(expiresAt) <= Date.now() ? { lapsedAt: expiresAt } : {}) };
  return unattributedAs("CLAIM_UNATTRIBUTED", principal, facts) ?? refuse({ code: "CLAIM_UNATTRIBUTED", retryable: false, cause: "registry_unknown", ...facts });
};

/**
 * The lease a token's claim had before a renewal (SMD-3654): 115's writers answer
 * with the new lease, so whether the renewal revived a lapsed claim is read here,
 * first — by id and token for renew_claim, which the primary key finds (review
 * pass 1: the token alone scanned the table), by token for claim_work. Null: no
 * claim has the token (the writer will say so). "unread": the read failed, and a
 * renewal that then succeeds says it could not tell whether the claim had lapsed.
 */
type LeaseBefore = ClaimLease | null | "unread";
async function leaseBefore(ctx: Ctx, token: string | undefined, id?: string, work?: ClaimLeaseWork): Promise<LeaseBefore | undefined> {
  if (token === undefined) return undefined;
  try { return await (await ctx.store()).claimLease(token, id, work); } catch { return "unread"; }
}

/** The lapse a renewal revived, if it did: the lease before had run out by the renewal. With the claims made or renewed on the work since (the first SINCE_MAX, the rest counted), or null when they can't be read. */
async function lapseOf(ctx: Ctx, principal: Principal, before: LeaseBefore | undefined, claim: WorkClaim): Promise<ClaimLapse | undefined> {
  if (before === "unread") return { at: null, claimedSince: null };
  if (!before || before.id !== claim.id || before.releasedAt !== null) return undefined;
  const renewedAt = Date.parse(claim.renewedAt ?? "") || Date.now();
  if (!(Date.parse(before.expiresAt) <= renewedAt)) return undefined;
  try {
    // Read bounded, the rest counted by the store (review pass 2: every row was fetched for ten).
    const since = await (await ctx.store()).claimsMadeSince(claim.id, before.expiresAt, SINCE_MAX);
    const named = since.claims.slice(0, SINCE_MAX).map((c) => ({ ...held(principal)(c), renewedAt: c.renewedAt, state: c.state, releasedAt: c.releasedAt }));
    return { at: before.expiresAt, claimedSince: named, ...(since.total > named.length ? { moreSince: since.total - named.length } : {}) };
  } catch {
    return { at: before.expiresAt, claimedSince: null };
  }
}

/** Whether the claim's ticket is one board-sync will release it from (SMD-3600): best-effort, as the claimed label is — a failed read says nothing, and the claim stands. */
async function closedOf(ctx: Ctx, issue: string): Promise<ClosedTicket | null> {
  try { return await (await ctx.store()).closedTicket(issue); } catch (e) {
    console.error(`${readFailedLine(`claims: whether ${issue} is closed could not be read`, e)}; the reply says nothing of it`);
    return null;
  }
}

/** What the answer says of a place not recorded, for the result: nothing where it was recorded. */
const placeOutcome = (a: { placeUnrecorded?: PlaceUnrecorded; placeFields?: PlaceFields }) =>
  a.placeUnrecorded ? { placeUnrecorded: a.placeUnrecorded, ...(a.placeFields ? { placeFields: a.placeFields } : {}) } : {};
/**
 * Where the caller works, from its input (SMD-5193): the fields given, or none; 167 cleans and bounds each. A field
 * given as null is none given (review pass 2: a null refused the whole call).
 */
const placeOf = (input: { worktree?: string | null; branch?: string | null; session?: string | null }): ClaimPlace | undefined =>
  input.worktree == null && input.branch == null && input.session == null
    ? undefined
    : { worktree: input.worktree ?? undefined, branch: input.branch ?? undefined, session: input.session ?? undefined };

/** An outcome 115 does not give for this call — said without the answer, which may carry the token. */
const unread = (what: string): never => {
  throw new Error(`${what} answered an outcome this server does not read`);
};

export async function claimWork(ctx: Ctx, principal: Principal, input: Input<"claim_work">): Promise<Outcome<ClaimWorkResult, ClaimWorkCode>> {
  const before = await leaseBefore(ctx, tokenOf(input.token), undefined, { ticket: input.ticket, piece: input.piece, name: principal.name, agentId: principal.agentId });
  // The caller's own token whose claim on exactly this work ended — released, or taken over after it lapsed — is
  // refused as renew_claim refuses it, before 115's writer, which would make a new claim without a word: the silent
  // revival by the other door (review pass 3). Only that work: a token passed while claiming other work — a split's
  // pieces, the next ticket — is 115's to ignore, and a new claim is right (review pass 4). Another key's token is the
  // writer's too, as renew_claim names the holder before the end. Without a token, a new claim as before.
  if (before && before !== "unread" && before.releasedAt !== null && before.ownOnThisWork === true) {
    return refuse({ code: "CLAIM_RELEASED", retryable: false, id: before.id, releasedAt: before.releasedAt, takenOver: before.releaseReason === TAKEN_OVER, releasedBy: before.releasedBy, reason: before.releaseReason, ticketClosed: closedBySync(before.issue, before.releaseReason, before.releasedByKind) });
  }
  // SMD-3705: its own claim on exactly this work, unreleased (an ended one was answered above), made under its agent
  // id while that id is not to hand — 115's holder test reads it as another's, and its writer would take a lapsed one
  // over, or answer a live one WORK_CLAIMED. Refused as renew_claim refuses it; the lease read by the token's hash is
  // the proof ownWhileAway's claimTokenIs gives there. One made by name alone is 115's own by name, and renews.
  if (principal.agentId === undefined && before && before !== "unread" && before.ownOnThisWork === true && before.byAgentId === true) {
    return unattributedRefusal(principal, before.id, false, before.expiresAt);
  }
  const a = await asked(ClaimRefused, async () => (await ctx.store()).claimWork({
    issue: input.ticket, piece: input.piece, label: input.label, leaseSeconds: input.lease_seconds, token: tokenOf(input.token), actor: actorOf(ctx, principal),
    place: placeOf(input),
  }));
  if (a instanceof ClaimRefused) {
    return a.kind === "ingested" ? refuse({ code: "REFUSED_CLAIM_KEY", retryable: false, key: principal.name }) : argumentRefused(a, { token: input.token, ticket: input.ticket });
  }
  if (a.outcome === "refused" && a.code === "WORK_CLAIMED") {
    // SMD-5097: a token that proves the caller's own unreleased claim on exactly this work makes the call a renewal, as
    // 115 counts it (its writer leaves that claim out of the claims in the way), and the claim rule's reference counts
    // it so too: so the refusal is a renewal's, renew_claim's WORK_CLAIMED — that claim lapsed, and another covers its
    // work. Where the lease read failed, said as unread. A token for other work, a token no claim has, or none: a new
    // claim's refusal.
    const renewal = before === "unread" ? { renewal: "unread" as const } : before?.ownOnThisWork === true && before.releasedAt === null ? { renewal: true as const } : {};
    // The ticket as 115 keyed it (cleaned, upper-cased), read off the claims in the way; the piece is the caller's own.
    return refuse({ code: "WORK_CLAIMED", retryable: false, ticket: a.heldBy[0]?.issue ?? input.ticket.trim().toUpperCase(), piece: input.piece ?? null, heldBy: a.heldBy.map(held(principal)), ...renewal });
  }
  // The holder already holds its cap of live claims (SMD-3606, migration 140): a new claim is refused until one ends or
  // the operator raises the cap. 140 answers with no claim and no held_by, the cap and the count beside the code.
  if (a.outcome === "refused" && a.code === "CLAIM_LIMIT") {
    return refuse({ code: "CLAIM_LIMIT", retryable: false, ticket: input.ticket.trim().toUpperCase(), piece: input.piece ?? null, cap: a.cap ?? 0, held: a.held ?? 0 });
  }
  // A claim is answered with the token that proves it; a `claimed` without one would leave a claim nobody can prove.
  if (a.outcome === "claimed" && a.claim && a.token) {
    const closed = await closedOf(ctx, a.claim.issue);
    return ok({ outcome: "claimed", claim: a.claim, token: a.token, ...(closed ? { ticketClosed: closed } : {}), ...placeOutcome(a) });
  }
  if (a.outcome === "renewed" && a.claim) {
    const lapsed = await lapseOf(ctx, principal, before, a.claim);
    const closed = await closedOf(ctx, a.claim.issue);
    return ok({ outcome: "renewed", claim: a.claim, ...(lapsed ? { lapsed } : {}), ...(closed ? { ticketClosed: closed } : {}), ...placeOutcome(a) });
  }
  return unread("claim_work");
}

export async function renewClaim(ctx: Ctx, principal: Principal, input: Input<"renew_claim">): Promise<Outcome<RenewClaimResult, RenewClaimCode>> {
  // A string that is no uuid names no claim; the function's cast would raise it as a fault.
  if (!UUID_RE.test(input.id)) return refuse({ code: "CLAIM_NOT_FOUND", retryable: false, id: input.id });
  const token = tokenOf(input.token)!;
  const before = await leaseBefore(ctx, token, input.id);
  const a = await asked(ClaimRefused, async () => (await ctx.store()).renewClaim({ id: input.id, token, leaseSeconds: input.lease_seconds, actor: actorOf(ctx, principal), place: placeOf(input) }));
  if (a instanceof ClaimRefused) return argumentRefused(a, { token: input.token });
  if (a.outcome === "renewed" && a.claim) {
    const lapsed = await lapseOf(ctx, principal, before, a.claim);
    // The rule and the hook renew here: a closed ticket said on this door too (review pass 2).
    const closed = await closedOf(ctx, a.claim.issue);
    return ok({ claim: a.claim, ...(lapsed ? { lapsed } : {}), ...(closed ? { ticketClosed: closed } : {}), ...placeOutcome(a) });
  }
  switch (a.outcome === "refused" ? a.code : null) {
    case "CLAIM_NOT_FOUND": return refuse({ code: "CLAIM_NOT_FOUND", retryable: false, id: input.id });
    case "CLAIM_NOT_YOURS":
      if (await ownWhileAway(ctx, principal, a.claim, token)) {
        // 115 reads the holder before the end: the holder's own ended claim is CLAIM_RELEASED, as with its id to hand.
        return a.claim?.releasedAt ? releasedRefusal(input.id, a.claim) : unattributedRefusal(principal, input.id, false, a.claim?.expiresAt);
      }
      return notYoursRefusal(principal, input.id, a.claim, false);
    case "CLAIM_RELEASED": return releasedRefusal(input.id, a.claim);
    case "WORK_CLAIMED": return refuse({ code: "WORK_CLAIMED", retryable: false, ticket: a.claim?.issue ?? "", piece: a.claim?.piece ?? null, heldBy: a.heldBy.map(held(principal)) });
  }
  return unread("renew_work_claim");
}

export async function releaseClaim(ctx: Ctx, principal: Principal, input: Input<"release_claim">): Promise<Outcome<ReleaseClaimResult, ReleaseClaimCode>> {
  if (!UUID_RE.test(input.id)) return refuse({ code: "CLAIM_NOT_FOUND", retryable: false, id: input.id });
  const token = tokenOf(input.token);
  const a = await asked(ClaimRefused, async () => (await ctx.store()).releaseClaim({ id: input.id, token, reason: input.reason, force: input.force, actor: actorOf(ctx, principal) }));
  if (a instanceof ClaimRefused) return argumentRefused(a, { token: input.token });
  if ((a.outcome === "released" || a.outcome === "already_released") && a.claim) return ok({ outcome: a.outcome, claim: a.claim });
  switch (a.outcome === "refused" ? a.code : null) {
    case "CLAIM_NOT_FOUND": return refuse({ code: "CLAIM_NOT_FOUND", retryable: false, id: input.id });
    case "CLAIM_NOT_YOURS":
      // 115 answers an ended claim already_released before it reads the holder, so a claim here is unreleased, live or lapsed: a release gives no `lapsedAt`, since dropping a claim needs none.
      if (await ownWhileAway(ctx, principal, a.claim, token)) return unattributedRefusal(principal, input.id, false);
      // A force judged without the id that classifies an operator: said as that, to retry once the registry answers.
      if (input.force === true && principal.agentId === undefined) return unattributedRefusal(principal, input.id, true);
      return notYoursRefusal(principal, input.id, a.claim, input.force === true);
  }
  return unread("release_work_claim");
}

export async function listClaims(ctx: Ctx, _principal: Principal, input: Input<"list_claims">): Promise<Outcome<ListClaimsResult, "REFUSED_CURSOR">> {
  // SMD-3606 PR 2: `after` is a cursor a page ended with — one of this listing's, read before the store sees it;
  // list_thoughts' and list_supersession_proposals' shape and refusal (143). It carries the selection it was made
  // under, and one passed with other filters is refused rather than starting the listing at a place in another.
  // The ticket is the one filter the SQL normalizes (upper + ob1_work_claim_text), so the cursor's identity must normalize
  // it too (case and surrounding space, the common variations) — else paging the same listing with the ticket written
  // differently is wrongly refused. The holder the SQL compares exactly, so it stays as given.
  const selection: ClaimSelection = { ticket: input.ticket ? input.ticket.trim().toUpperCase() : null, holder: input.holder ?? null, includeEnded: input.include_ended === true };
  const position = input.after === undefined ? undefined : parseClaimCursor(input.after);
  if (position === null) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: input.after!, reason: "shape" });
  if (position && !sameClaimSelection(position.selection, selection)) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: input.after!, reason: "filters" });
  let page;
  try {
    page = await (await ctx.store()).listClaims({ issue: input.ticket, holder: input.holder, includeEnded: input.include_ended, limit: input.limit, ...(position ? { after: { issue: position.issue, pieceKey: position.pieceKey, claimedAt: position.claimedAt, id: position.id } } : {}) });
  } catch (e) {
    // A cursor time Postgres cannot read is the caller's (the store refuses it ListCursorRefused); anything else is the store's fault.
    if (e instanceof ListCursorRefused && input.after !== undefined) return refuse({ code: "REFUSED_CURSOR", retryable: false, value: input.after, reason: "shape" });
    throw e;
  }
  const cursor = page.next ? claimCursor(selection, page.next.issue, page.next.pieceKey, page.next.claimedAt, page.next.id) : null;
  // SMD-4596: each claim's `waiting`, and whether it was read at all, as the agenda's claimsRead says a read not made.
  // Not read (a brain before migration 158, or a role without the grant): every `waiting` is null, and `waitingUnread`
  // says which, so a null is never taken for "no state".
  return ok({ claims: page.claims, truncated: page.remaining > 0, cursor, remaining: page.remaining, pastCursor: position !== undefined,
              waitingRead: page.waitingUnread === null, ...(page.waitingUnread ? { waitingUnread: page.waitingUnread } : {}) });
}

/**
 * Stamp whose move a claim is (SMD-4596, migration 158's set_work_claim_waiting). `work` and `maintainer` are the
 * holder's, proved as a renewal is, by its key and the claim's token; `parked` and `lifted` are an operator key's,
 * known by its agent id, and take no token. The database decides every rule; this turns its answers into the codes
 * renew_claim and the operator-only claim tools already answer. A stamp is no renewal: no lease moves.
 */
export async function setClaimWaiting(ctx: Ctx, principal: Principal, input: Input<"set_claim_waiting">): Promise<Outcome<SetClaimWaitingResult, SetClaimWaitingCode>> {
  // A string that is no uuid names no claim; the function's cast would raise it as a fault.
  if (!UUID_RE.test(input.id)) return refuse({ code: "CLAIM_NOT_FOUND", retryable: false, id: input.id });
  const operators = input.state === "parked" || input.state === "lifted";
  // An operator's state needs no token, so none is sent: a stray one is not the database's to read.
  const token = operators ? undefined : tokenOf(input.token);
  if (operators && principal.agentId === undefined) {
    // 158 tells an operator by its agent id alone. Without one the database would answer NOT_OPERATOR to the
    // operator's own key: while the registry may still give it, said as release_claim says a force (forced: true);
    // a principal with none by design is named so, as the operator-only tools name it (operatorGate).
    return unattributedAs("CLAIM_UNATTRIBUTED", principal, { id: input.id, forced: true })
      ?? refuse({ code: "REFUSED_NOT_OPERATOR", retryable: false, key: principal.name, kind: null, unidentified: true });
  }
  // The holder's states need the claim's token, as a renewal does: said before the database is asked, which would
  // answer a call without one CLAIM_NOT_YOURS, as if the token were wrong.
  if (!operators && token === undefined) {
    return refuse({ code: "REFUSED_CLAIM_INPUT", retryable: false, problem: "token", message: `a ${input.state} stamp needs the claim's token: pass the token claim_work returned (only an operator's parked or lifted takes none)` });
  }
  const a = await asked(ClaimRefused, async () => (await ctx.store()).setClaimWaiting({
    id: input.id, state: input.state, token, behindIssue: input.behind_ticket, behindPiece: input.behind_piece, note: input.note, actor: actorOf(ctx, principal),
  }));
  if (a instanceof ClaimRefused) return argumentRefused(a, { token: input.token, ticket: input.behind_ticket });
  if ((a.outcome === "stamped" || a.outcome === "unchanged") && a.claim) return ok({ outcome: a.outcome, claim: a.claim });
  switch (a.outcome === "refused" ? a.code : null) {
    case "CLAIM_NOT_FOUND": return refuse({ code: "CLAIM_NOT_FOUND", retryable: false, id: input.id });
    // 158 reads the end before the holder: an ended claim takes no stamp, whoever asks.
    case "CLAIM_RELEASED": return releasedRefusal(input.id, a.claim);
    case "CLAIM_NOT_YOURS":
      // Its own claim, made under its agent id while that id is not to hand: said as renew_claim says it, never as a wrong token.
      if (await ownWhileAway(ctx, principal, a.claim, token)) return unattributedRefusal(principal, input.id, false, a.claim?.expiresAt);
      return notYoursRefusal(principal, input.id, a.claim, false);
    case "NOT_OPERATOR": return notOperator(principal, a.kind ?? null);
  }
  return unread("set_work_claim_waiting");
}

/**
 * What the operator's cap setting did (SMD-3606 PR 1b, migration 140): the per-holder cap every new claim now reads
 * (null: none, the built-in cap stands), the one it replaced, when and by which key the standing one was set, and
 * whether anything was written.
 */
export type CapSet = { changed: boolean; cap: number | null; previous: number | null; setAt: string | null; setBy: string | null; caller: string };
export type CapSetCode = "REFUSED_NOT_OPERATOR" | "CLAIM_CAP_UNATTRIBUTED";

export async function setWorkClaimCap(ctx: Ctx, principal: Principal, { cap }: Input<"set_work_claim_cap">): Promise<Outcome<CapSet, CapSetCode>> {
  // Who may is the database's to say (migration 140; operatorGate). The cap is checked there again, in 140's words; null
  // clears.
  const gate = operatorGate("CLAIM_CAP_UNATTRIBUTED", principal);
  if (gate) return gate;
  const result = await (await ctx.store()).setWorkClaimCap({ cap, actor: actorOf(ctx, principal) });
  if (!result.ok) {
    if (result.error === "NOT_OPERATOR") return notOperator(principal, result.kind);
    // BAD_CAP is unreachable: the schema admits a cap only in 140's range (1..100000) or null, exactly what 140 accepts;
    // a database refusing one the schema admits means the two have diverged — a fault, not the caller's.
    throw new Error(`set_work_claim_cap: the database refused a cap the schema admits (${result.message})`);
  }
  // No action-log row, as set_priority_weights: a setting is no search.
  return ok({ changed: result.changed, cap: result.cap, previous: result.previous, setAt: result.setAt, setBy: result.setBy, caller: principal.name });
}

/**
 * What release_holder_claims ended (SMD-3606 PR 3, migration 145): the holder whose live claims an operator released,
 * how many, and which (id, ticket, piece), ordered as list_work_claims lists them.
 */
export type HolderRelease = { holder: string; released: number; claims: ReleasedClaim[] };
export type HolderReleaseCode = "REFUSED_NOT_OPERATOR" | "RELEASE_HOLDER_UNATTRIBUTED";

export async function releaseHolderClaims(ctx: Ctx, principal: Principal, { holder, reason }: Input<"release_holder_claims">): Promise<Outcome<HolderRelease, HolderReleaseCode>> {
  // Who may is the database's to say (migration 145; operatorGate).
  const gate = operatorGate("RELEASE_HOLDER_UNATTRIBUTED", principal);
  if (gate) return gate;
  const result = await (await ctx.store()).releaseHolderClaims({ holder, reason, actor: actorOf(ctx, principal) });
  if (!result.ok) {
    if (result.error === "NOT_OPERATOR") return notOperator(principal, result.kind);
    // NO_HOLDER / NO_REASON are unreachable: the schema requires a non-empty holder and reason, exactly what 145 checks;
    // a database refusing one the schema requires means the two have diverged — a fault, not the caller's.
    throw new Error(`release_holder_claims: the database refused an argument the schema requires (${result.message})`);
  }
  // No action-log row, as the other claim writes: a release is no search.
  return ok({ holder: result.holder, released: result.released, claims: result.claims });
}
