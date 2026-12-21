/**
 * approvals.ts — what the approval check reads (SMD-5000 PR 2a; docs/agent-runner.md, "Choosing a ticket"): every open
 * approval in the stable brain with the runner's own key's agent id, and the runner's own last run on each ticket from
 * its run records. select.ts `approvalVerdict` is the rule over them. Reads only: a GET to the brain, files under the
 * runner's state.
 */

import { lstatSync } from "node:fs";
import { NOT_JSON, SAFE_REQUEST, TIME_LIMITS, type Config, type Fetch } from "./facts.ts";
import { shownText } from "./guard.ts";
import { isRound, listRuns, readNoFollow, readRecord, recordFile, runDir, runsDir, type RunRecord } from "./record.ts";
import type { ApprovalFacts, ApprovalsRead, LastRunRead, TicketApproval } from "./select.ts";

/** Pages of `ticket_approvals`' listing (1000 open approvals a page, server-portable/core/schemas.ts) read at most. */
export const APPROVAL_PAGES = 50;
const HEX64 = /^[0-9a-f]{64}$/;

/** One open approval of the listing, or null when it isn't the shape the rule reads (a closed one among them). */
export function approvalOf(v: unknown): TicketApproval | null {
  if (v === null || typeof v !== "object") return null;
  const a = v as Record<string, unknown>;
  const d = a.decider !== null && typeof a.decider === "object" ? (a.decider as Record<string, unknown>) : null;
  const text = (x: unknown): x is string => typeof x === "string";
  const maybe = (x: unknown): boolean => x === null || x === undefined || typeof x === "string";
  const notLive = a.notLive ?? null;
  if (!text(a.id) || typeof a.seq !== "number" || !Number.isSafeInteger(a.seq) || !text(a.ticket) || !text(a.titleSha256) || !HEX64.test(a.titleSha256) || !text(a.descriptionSha256) || !HEX64.test(a.descriptionSha256)) return null;
  if (!text(a.approvedAt) || !maybe(a.linearUpdatedAt) || !maybe(a.policy) || !maybe(a.reasons) || typeof a.live !== "boolean" || (a.closedAt !== null && a.closedAt !== undefined)) return null;
  if (notLive !== null && !(Array.isArray(notLive) && notLive.every(text))) return null;
  if (!d || !text(d.name) || !text(d.agentId) || !maybe(d.kind)) return null;
  const orNull = (x: unknown): string | null => (typeof x === "string" ? x : null);
  return {
    id: a.id,
    seq: a.seq,
    ticket: a.ticket,
    titleSha256: a.titleSha256,
    descriptionSha256: a.descriptionSha256,
    linearUpdatedAt: orNull(a.linearUpdatedAt),
    policy: orNull(a.policy),
    reasons: orNull(a.reasons),
    decider: { name: d.name, agentId: d.agentId, kind: orNull(d.kind) },
    approvedAt: a.approvedAt,
    live: a.live,
    notLive: notLive as string[] | null,
    matchesCopy: typeof a.matchesCopy === "boolean" ? a.matchesCopy : null,
  };
}

/** A JSON object, not a list, null or a body that wasn't JSON. */
const isObject = (b: unknown): b is Record<string, unknown> => b !== NOT_JSON && b !== null && typeof b === "object" && !Array.isArray(b);

/**
 * A GET on the brain's REST core with the key in its header, no redirect followed and the request's time limit, its
 * body read whole (so one that stalls after its headers throws as a request does) and parsed, NOT_JSON when it isn't.
 */
function brainGet(fetchImpl: Fetch, base: string, key: string): (path: string) => Promise<{ status: number; body: unknown }> {
  return async (path) => {
    const res = await fetchImpl(`${base}${path}`, { ...SAFE_REQUEST, headers: { "x-brain-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(TIME_LIMITS.request) });
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: NOT_JSON };
    }
  };
}

/** A request that threw, in words: a time limit named as such, else the error's name, never its message (it may quote a body). */
function requestFailed(e: unknown, base: string): string {
  const name = e !== null && typeof e === "object" && typeof (e as { name?: unknown }).name === "string" ? (e as { name: string }).name : "an error";
  return `a request to ${base} failed (${name === "TimeoutError" ? `no answer in ${TIME_LIMITS.request / 1000} s` : name})`;
}

/**
 * Every open approval in the stable brain (`ticket_approvals` with no ticket, `GET /v1/approvals`, SMD-5000 PR 1b), read
 * page by page to the end, and the runner's own key's agent id (`GET /v1/whoami`); or one reason they can't be read: no
 * REST URL or key, a brain that doesn't say it is stable, one with no approvals route (404 `NO_ROUTE`, or 405: a release
 * before PR 1b), a key the brain names no agent id for, a request that fails or stalls, or an answer in a shape the rule
 * doesn't read. The listing only grows (an approval on a finished ticket stays open until withdrawn), so it is followed
 * by `nextBeforeSeq` to the end, APPROVAL_PAGES at most. The key goes in the `x-brain-key` header, never the URL, and no
 * request follows a redirect.
 */
export async function readApprovals(fetchImpl: Fetch, cfg: Config, key: string | null): Promise<ApprovalsRead> {
  if (!cfg.restUrl) return { unreadable: "the config names no REST URL for the stable brain" };
  if (!key) return { unreadable: "there is no brain key in the runner's directory (SMD-4089)" };
  const base = cfg.restUrl.replace(/\/+$/, "");
  const get = brainGet(fetchImpl, base, key);
  try {
    const brain = await get("/v1/brain");
    if (brain.status !== 200) return { unreadable: `${base}/v1/brain answered ${brain.status}` };
    if (!isObject(brain.body)) return { unreadable: `${base}/v1/brain answered ${brain.body === NOT_JSON ? "a body that isn't JSON" : "JSON that isn't an object"}` };
    const tier = typeof brain.body.tier === "string" ? brain.body.tier : null;
    if (tier !== "stable") return { unreadable: `the brain at ${base} says its tier is ${tier ?? "unset"}, not stable` };
    const who = await get("/v1/whoami");
    if (who.status !== 200) return { unreadable: `${base}/v1/whoami answered ${who.status}` };
    const ownAgentId = isObject(who.body) ? who.body.agentId : undefined;
    if (typeof ownAgentId !== "string" || !ownAgentId) return { unreadable: "the brain names no agent id for the runner's key, so its own approvals can't be told from others'" };
    const by = new Map<string, TicketApproval[]>();
    let before: number | null = null;
    for (let page = 0; page < APPROVAL_PAGES; page++) {
      const r = await get(`/v1/approvals${before === null ? "" : `?before_seq=${before}`}`);
      // No route is the REST core's own refusal of a path it doesn't serve: a brain before the release carrying it.
      if ((r.status === 404 && isObject(r.body) && r.body.code === "NO_ROUTE") || r.status === 405) return { unreadable: `${base} has no ticket_approvals route (a release before SMD-5000 PR 1b)` };
      if (r.status !== 200) return { unreadable: `ticket_approvals answered ${r.status}` };
      const o = isObject(r.body) ? r.body : null;
      const rows = o && o.ticket === null && Array.isArray(o.approvals) && typeof o.truncated === "boolean" ? o.approvals.map(approvalOf) : null;
      if (!o || !rows || rows.some((a) => a === null)) return { unreadable: r.body === NOT_JSON ? "ticket_approvals answered a body that isn't JSON" : "ticket_approvals answered in a shape the runner doesn't read" };
      for (const a of rows as TicketApproval[]) {
        const k = a.ticket.toUpperCase();
        by.set(k, [...(by.get(k) ?? []), a]);
      }
      if (o.truncated === false) return { ownAgentId, tickets: [...by.keys()], of: (id) => by.get(id.toUpperCase()) ?? [] };
      const next = o.nextBeforeSeq;
      // A cursor that doesn't move down would read the same page again: the listing is newest first.
      if (typeof next !== "number" || !Number.isSafeInteger(next) || (before !== null && next >= before)) return { unreadable: "ticket_approvals answered a cut page with no cursor that reads on" };
      before = next;
    }
    return { unreadable: `more than ${APPROVAL_PAGES * 1000} open approvals: the runner reads no further` };
  } catch (e) {
    return { unreadable: requestFailed(e, base) };
  }
}

/**
 * One ticket's open approvals (`ticket_approvals` with the ticket, `GET /v1/approvals?ticket=`), read on their own (SMD-5000
 * PR 2b): the mirror reads them again before it takes `agent-ready` off, since the listing read before may have missed
 * one written or replaced between its pages. The closed ones the read carries beside them are left out. Any answer the
 * runner doesn't read is a reason, never a throw.
 */
export async function readTicketApprovals(fetchImpl: Fetch, cfg: Config, key: string | null, ticket: string): Promise<TicketApproval[] | { unreadable: string }> {
  if (!cfg.restUrl) return { unreadable: "the config names no REST URL for the stable brain" };
  if (!key) return { unreadable: "there is no brain key in the runner's directory (SMD-4089)" };
  const base = cfg.restUrl.replace(/\/+$/, "");
  try {
    const r = await brainGet(fetchImpl, base, key)(`/v1/approvals?ticket=${encodeURIComponent(ticket)}`);
    if (r.status !== 200) return { unreadable: `ticket_approvals answered ${r.status} for ${ticket}` };
    const o = isObject(r.body) ? r.body : null;
    const all = o && typeof o.ticket === "string" && Array.isArray(o.approvals) ? (o.approvals as unknown[]) : null;
    if (!all) return { unreadable: `ticket_approvals answered ${ticket} in a shape the runner doesn't read` };
    const open = all.filter((a) => !isObject(a) || a.closedAt === null || a.closedAt === undefined).map(approvalOf);
    if (open.some((a) => a === null)) return { unreadable: `ticket_approvals answered an approval of ${ticket} in a shape the runner doesn't read` };
    return open as TicketApproval[];
  } catch (e) {
    return { unreadable: requestFailed(e, base) };
  }
}

/**
 * Each ticket's last attempt that counts against its approvals (SMD-5000, the maintainer's pick of 2026-12-20): the run
 * whose attempt ended last over every record of the ticket (`attemptEnd`; one whose PR is open holds the ticket, and
 * stays), an environment failure's aside (that keeps the ticket for a later tick, so its approval stands), and `except`'s
 * aside (a publish's own run). A run not yet ended counts, ending at its start. A record that can't be read holds its own
 * ticket (`held`); one whose ticket can't be read either answers `unreadable`, which holds every ticket. No runs
 * directory is no runs. A record pruned after 90 days is no run, which leaves an approval older than it standing.
 */
export type LastRuns = { last: Map<string, { run: string; startedAt: string; outcome: string | null; endsAt: string | null }>; held: Map<string, string> } | { unreadable: string };

/**
 * When a run's attempt ended, for the approval check (review pass 2): null while its PR is open, which a published run's
 * record says by a PR and no outcome (rework-reads.ts `isPublished`; step 0 writes the outcome, `endedAt` the PR's end,
 * only when it reads the PR merged, closed or handed over: review pass 3, where pass 2 had looked for an outcome of
 * `published` an open PR's record never has); else the run's own end, or its start where the record keeps no end (a
 * run that died, which step 0 settles). A rework round's own record keeps no PR, so it ends with its round.
 */
export function attemptEnd(r: Pick<RunRecord, "outcome" | "endedAt" | "startedAt" | "pr" | "round">): string | null {
  // rework-reads.ts `isPublished`, written here: importing it would close a cycle (rework-reads imports precheck.ts,
  // which imports this file).
  if (!isRound(r) && r.pr !== null && r.outcome === null) return null;
  return typeof r.endedAt === "string" ? r.endedAt : r.startedAt;
}

export function lastRuns(state: string, except: string | null = null): LastRuns {
  try {
    if (!lstatSync(runsDir(state)).isDirectory()) return { unreadable: `${runsDir(state)} is not a directory` };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { last: new Map(), held: new Map() };
    return { unreadable: `${runsDir(state)} can't be read` };
  }
  const listed = listRuns(state);
  if (!listed.exists) return { unreadable: `${runsDir(state)} can't be read` };
  const last = new Map<string, { run: string; startedAt: string; outcome: string | null; endsAt: string | null }>();
  const held = new Map<string, string>();
  /** Holds the ticket a record that can't be read names; false when its ticket can't be read either. */
  const hold = (name: string): boolean => {
    let t: unknown;
    try {
      t = (JSON.parse(readNoFollow(recordFile(runDir(state, name)))) as { ticket?: unknown } | null)?.ticket;
    } catch {
      return false;
    }
    if (typeof t !== "string") return false;
    held.set(t.toUpperCase(), `the run record ${shownText(name, 60)} can't be read`);
    return true;
  };
  const whole = (name: string): LastRuns => ({ unreadable: `the run record ${shownText(name, 60)} can't be read, nor the ticket it names` });
  for (const name of listed.unreadable) if (name !== except && !hold(name)) return whole(name);
  for (const name of listed.runs) {
    if (name === except) continue;
    let r: RunRecord;
    try {
      r = readRecord(runDir(state, name));
    } catch {
      if (!hold(name)) return whole(name);
      continue;
    }
    // readRecord holds `run` alone to its type: a record whose ticket isn't text is one the runner doesn't write
    // (review pass 1), held as one that can't be read.
    if (typeof r.ticket !== "string" || typeof r.startedAt !== "string") {
      if (!hold(name)) return whole(name);
      continue;
    }
    if (r.outcome === "env-failure") continue;
    const k = r.ticket.toUpperCase();
    const prev = last.get(k);
    const end = attemptEnd(r);
    // The ticket's attempt ends with the last of its runs to end, over every record (review pass 3: the latest-started
    // alone let a rework round's own record, which keeps no PR, hide its published run's open PR). An open PR (null)
    // holds and stays; a time that can't be read wins and stays, so the rule holds the ticket (select.ts approvalVerdict).
    const keep = (e: string | null): number => (e === null ? Infinity : Number.isFinite(Date.parse(e)) ? Date.parse(e) : Infinity);
    const prevAt = prev ? keep(prev.endsAt) : -Infinity;
    const odd = !Number.isFinite(Date.parse(r.startedAt)) || (end !== null && !Number.isFinite(Date.parse(end)));
    if (!prev || (prevAt !== Infinity && (odd || end === null || keep(end) > prevAt))) last.set(k, { run: r.run, startedAt: r.startedAt, outcome: r.outcome, endsAt: end });
  }
  return { last, held };
}

/**
 * The approval check's facts: the brain's approvals, and each ticket's last run from the records under `state` (null
 * when no records were given, which holds every ticket: a rule that can't read the runs can't tell a fresh approval).
 */
export async function readApprovalFacts(fetchImpl: Fetch, cfg: Config, key: string | null, state: string | null, except: string | null = null): Promise<ApprovalFacts> {
  const read = await readApprovals(fetchImpl, cfg, key);
  const runs: LastRuns = state === null ? { unreadable: "no run records were given" } : lastRuns(state, except);
  const lastRun = (id: string): LastRunRead => {
    if ("unreadable" in runs) return { unreadable: runs.unreadable };
    const why = runs.held.get(id.toUpperCase());
    return why ? { unreadable: why } : (runs.last.get(id.toUpperCase()) ?? null);
  };
  return { read, lastRun };
}
