/**
 * board.ts — the runner's Linear moves (SMD-4087 cut 2c-2; docs/agent-runner.md, decision 12, "A run, step by step"
 * step 4 and the hand-back). The runner — not the agent session — moves the ticket: to In Progress when it claims, and
 * back to Backlog when it hands the ticket back. On a hand-back it relabels for a person when the work failed (the
 * runner's `agent-ready` off, `agent-handed-back` on) and keeps the label for the runner when the environment did, so a
 * later tick can take it. Each move is one `issueUpdate` over the runner's own Linear key.
 *
 * The GraphQL client is injected, as cut 1's `readBoard` takes it (`strict`/`Gql` from db/linear-api.ts), so the
 * self-check drives every reply offline with no key and no network. The live run that calls these with the real key is
 * cut 2c-3.
 *
 * A move never throws: a Linear outage or refusal is a `{ ok: false }` result, which the orchestrator records as a step
 * still owed (step 0 retries it), so it never leaves the ticket half-moved without a record.
 */

import { isRateLimited, strict, type Gql } from "../../db/linear-api.ts";
import type { Config } from "./facts.ts";
import { oneLine as cut } from "./text.ts";

/** A move's result: done, or the reason it couldn't be — never a thrown error. */
export type MoveResult = { ok: true } | { ok: false; detail: string };

/** The workflow states a move targets, each resolved by the team and its exact name, its type checked so a rename or a second state of the name is caught. */
export const IN_PROGRESS = { name: "In Progress", type: "started" } as const;
export const BACKLOG = { name: "Backlog", type: "backlog" } as const;

/** The team's states of a name: resolved by team and name, the type checked here. */
export const STATES_QUERY = `query($team: String!, $name: String!) {
  workflowStates(first: 10, filter: { team: { key: { eq: $team } }, name: { eq: $name } }) { nodes { id name type } }
}`;
/** An issue's uuid, current labels and assignee, from its identifier (Linear's `issue(id:)` takes the identifier too). */
export const ISSUE_QUERY = `query($id: String!) { issue(id: $id) { id labelIds assignee { id } } }`;
/** One move: set the state, the labels when they change, and on a move to In Progress the assignee to no one (SMD-5173). `labelIds` replaces the issue's whole set. */
export const ISSUE_UPDATE = `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`;
/** One comment on the issue, by its uuid: the runner's computed hand-back text (decision 12). */
export const COMMENT_CREATE = `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`;

/** A one-line, shortened fragment of an error, for a result's detail. */
const oneLine = (v: unknown): string => cut(String((v as Error)?.message ?? v));

/** The id of the team's one state of the wanted name and type, or the reason it isn't exactly one. */
async function stateId(gql: Gql, cfg: Config, want: { name: string; type: string }): Promise<{ ok: true; id: string } | { ok: false; detail: string }> {
  const data = await strict<{ workflowStates: { nodes: { id: string; name: string; type: string }[] } }>(gql, STATES_QUERY, { team: cfg.team, name: want.name });
  const hits = data.workflowStates.nodes.filter((s) => s.name === want.name && s.type === want.type);
  if (hits.length !== 1) return { ok: false, detail: `team ${cfg.team} has ${hits.length} states named ${JSON.stringify(want.name)} of type ${want.type}, not one` };
  return { ok: true, id: hits[0].id };
}

/**
 * The issue's uuid (for the mutation), its current label ids, and whether Linear answered it assigned to no one, or the
 * reason it couldn't be read. Only an assignee Linear answered as null is no one: a reply without the field says
 * nothing.
 */
async function issueFacts(gql: Gql, identifier: string): Promise<{ ok: true; uuid: string; labelIds: string[]; unassigned: boolean } | { ok: false; detail: string }> {
  const data = await strict<{ issue: { id: string; labelIds: string[]; assignee?: { id: string } | null } | null }>(gql, ISSUE_QUERY, { id: identifier });
  if (!data.issue || typeof data.issue.id !== "string") return { ok: false, detail: `Linear has no issue ${identifier}` };
  return { ok: true, uuid: data.issue.id, labelIds: Array.isArray(data.issue.labelIds) ? data.issue.labelIds : [], unassigned: data.issue.assignee === null };
}

/** Run the one update, reading Linear's `success`. */
async function update(gql: Gql, uuid: string, input: Record<string, unknown>): Promise<MoveResult> {
  const data = await strict<{ issueUpdate: { success: boolean } | null }>(gql, ISSUE_UPDATE, { id: uuid, input });
  return data.issueUpdate?.success === true ? { ok: true } : { ok: false, detail: `Linear refused the update to issue ${uuid}` };
}

/**
 * Move a claimed ticket to In Progress (docs step 4), so a person reading Linear sees the runner took it. An issue
 * read as assigned to no one is moved with its assignee set to no one in the same write (SMD-5173): Linear otherwise
 * assigns an unassigned issue moved into a started state to whoever moves it, here the user of the runner's own key,
 * and every later check (the one before a publish, step 0's reading of a published run) reads any assignee as a
 * person's act. An issue read as assigned, or a reply without its assignee, is moved by state alone, so a person's
 * assignment is never cleared: only one made between the read and the write could be. The ready label goes on in the
 * same write when it isn't on (SMD-5000 PR 2a review pass 2): a ticket is taken on an approval, labelled or not, and
 * the label marks the runner's ticket for a person reading the board and for the rework rule, which reads it as its
 * publish left it (rework.ts `reworkLabelReasons`), as the hand-back takes it off.
 */
export async function moveToInProgress(gql: Gql, cfg: Config, identifier: string, readyLabelId: string): Promise<MoveResult> {
  try {
    const state = await stateId(gql, cfg, IN_PROGRESS);
    if (!state.ok) return state;
    const issue = await issueFacts(gql, identifier);
    if (!issue.ok) return issue;
    const labels = issue.labelIds.includes(readyLabelId) ? {} : { labelIds: [...issue.labelIds, readyLabelId] };
    return await update(gql, issue.uuid, issue.unassigned ? { stateId: state.id, assigneeId: null, ...labels } : { stateId: state.id, ...labels });
  } catch (e) {
    return { ok: false, detail: `moving ${identifier} to In Progress failed: ${oneLine(e)}` };
  }
}

/**
 * Put the ready label on a ticket, or take it off (SMD-5000 PR 2b, the mirror of approvals onto the board): the issue's
 * labels read, then one write of the whole set with the label added or removed, its other labels kept; no write when it
 * is already as asked (`changed` false). Never throws: a failure is `{ ok: false }`, said by the caller.
 */
export async function setReadyLabel(gql: Gql, identifier: string, readyLabelId: string, on: boolean): Promise<MoveResult & { changed?: boolean }> {
  try {
    const issue = await issueFacts(gql, identifier);
    if (!issue.ok) return issue;
    if (issue.labelIds.includes(readyLabelId) === on) return { ok: true, changed: false };
    const labelIds = on ? [...issue.labelIds, readyLabelId] : issue.labelIds.filter((l) => l !== readyLabelId);
    const r = await update(gql, issue.uuid, { labelIds });
    return r.ok ? { ok: true, changed: true } : r;
  } catch (e) {
    return { ok: false, detail: `${on ? "labelling" : "unlabelling"} ${identifier} failed: ${oneLine(e)}` };
  }
}

/**
 * Hand a ticket back (docs, "On a failure"; decision 12). A work failure moves it to Backlog, takes the runner's
 * `agent-ready` off and puts `agent-handed-back` on, so a person takes it next and the runner won't; an environment
 * failure keeps the label and moves only the state, so a later tick can take it. A hand-over (`label`, cut 3b-2b: a
 * publish stopped by someone's act) relabels alone and leaves the state as that person or holder left it. One
 * `issueUpdate` each.
 */
export async function handBack(gql: Gql, cfg: Config, input: { identifier: string; kind: "work" | "env" | "label"; readyLabelId: string; handedBackLabelId: string }): Promise<MoveResult> {
  try {
    // A hand-over moves no state, so it doesn't read Backlog's: a failed read there would leave its relabel owed.
    const state = input.kind === "label" ? null : await stateId(gql, cfg, BACKLOG);
    if (state !== null && !state.ok) return state;
    const issue = await issueFacts(gql, input.identifier);
    if (!issue.ok) return issue;
    const relabelled = [...new Set([...issue.labelIds.filter((l) => l !== input.readyLabelId), input.handedBackLabelId])];
    const mutation = state === null ? { labelIds: relabelled } : input.kind === "work" ? { stateId: state.id, labelIds: relabelled } : { stateId: state.id };
    return await update(gql, issue.uuid, mutation);
  } catch (e) {
    return { ok: false, detail: `handing ${input.identifier} back (${input.kind}) failed: ${oneLine(e)}` };
  }
}

/**
 * Linear's answer for an issue that doesn't exist (deleted), in both forms db/linear-api.ts throws it: as a GraphQL
 * error (`strict`), or with HTTP 400 and the error in the body, as db/board-findings.ts reads it.
 */
export function entityNotFound(message: string): boolean {
  return /^Linear GraphQL error: .*\bEntity not found\b/i.test(message) || (/^Linear returned HTTP 400\b/.test(message) && /"message"\s*:\s*"Entity not found/i.test(message));
}

/** Someone a ticket is assigned or delegated to (cut 3b-3b): Linear's name for them, when it gave one. */
export type Person = { name: string | null };
/**
 * A ticket's state and labels as Linear has them now (cut 3b-3a): step 0's reconcile reads them before it retries an
 * owed move or relabel, so a late retry never undoes what a person did meanwhile, and whom it is assigned or delegated
 * to, a published run's hand-over (cut 3b-3b). `gone` when Linear has no such ticket (deleted), or answers it under
 * another identifier (moved to another team): a person's act, so what was owed on it is dropped. `limited` when Linear's
 * rate limit failed the read, `answered` when it failed other than by Linear not answering (`linearDown`): Linear refused
it, answered what can't be read, or the read failed after Linear's answer.
 */
export type TicketNow = { ok: true; state: { name: string; type: string }; labelIds: string[]; assignee: Person | null; delegate: Person | null } | { ok: false; detail: string; gone?: true; limited?: true; answered?: true };

/**
 * Whether a failed Linear read was Linear answering, though not as asked: an HTTP status other than 408, 429 or a 5xx,
 * a GraphQL error, no data, or a board it answered that can't be read (the initiative or a label found other than once,
 * more tickets than are read). The schedule's tick counts these as no outage, as it counts GitHub's refusals (SMD-4087 cut
 * 3c-2b review pass 4); no answer, a 408, a 5xx or a body that isn't JSON is Linear not answering. A rate limit is told
 * apart by `isRateLimited`.
 */
export function linearRefused(e: unknown): boolean {
  if (isRateLimited(e)) return false;
  const message = String((e as Error)?.message ?? e);
  const status = /^Linear (?:returned|answered) HTTP (\d{3})/.exec(message);
  if (status) {
    const n = Number(status[1]);
    return !(n === 408 || n >= 500);
  }
  return /^(Linear GraphQL error|Linear returned no data|Linear has \d+ initiatives|team .* has \d+ labels named|more than \d+ labelled tickets)/.test(message);
}
const FROM_LINEAR = Symbol("thrown by a Linear request");

/**
 * `gql` with every error its own request throws marked as Linear's (SMD-4087 cut 3c-2b review pass 5): a fetch that
 * failed, a timeout, an HTTP status, a body that isn't JSON. An error thrown once Linear has answered (a GraphQL error,
 * a board that can't be read, a fault in the runner's own reading of the answer) is not marked, so `linearDown` never
 * takes it for Linear not answering. A thrown value that can't carry the mark is wrapped in an Error that does.
 */
export function markedLinear(gql: Gql): Gql {
  return (async (query: string, variables?: Record<string, unknown>) => {
    try {
      return await gql(query, variables);
    } catch (e) {
      const marked = typeof e === "object" && e !== null && Object.isExtensible(e) ? e : new Error(String((e as Error | null)?.message ?? e), { cause: e });
      Object.defineProperty(marked, FROM_LINEAR, { value: true });
      throw marked;
    }
  }) as Gql;
}

/**
 * Whether a failed read was Linear not answering: an error its request threw (`markedLinear`) that is neither a rate
 * limit (`isRateLimited`) nor a refusal (`linearRefused`), so no answer, a timeout, a 408, a 5xx or a body that isn't
 * JSON. Only these are the schedule's tick's outages (cut 3c-2b review passes 4, 5); every other failure is a person's.
 */
export function linearDown(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as Record<symbol, unknown>)[FROM_LINEAR] === true && !isRateLimited(e) && !linearRefused(e);
}

const TICKET_NOW_QUERY = `query($id: String!) { issue(id: $id) { identifier state { name type } labelIds assignee { id name } delegate { id name } } }`;
export async function ticketNow(gql: Gql, identifier: string): Promise<TicketNow> {
  try {
    type Who = { id?: unknown; name?: unknown } | null | undefined;
    const data = await strict<{ issue: { identifier: string; state: { name: string; type: string } | null; labelIds: string[]; assignee?: Who; delegate?: Who } | null }>(gql, TICKET_NOW_QUERY, { id: identifier });
    const issue = data.issue;
    if (issue && issue.identifier !== identifier) return { ok: false, detail: `${identifier} is ${cut(String(issue.identifier))} now`, gone: true };
    if (!issue) return { ok: false, detail: `Linear has no ${identifier}`, gone: true };
    if (!issue.state || !Array.isArray(issue.labelIds)) return { ok: false, detail: `Linear answered no state and labels for ${identifier}`, answered: true };
    const person = (w: Who): Person | null => (w && typeof w === "object" ? { name: typeof w.name === "string" && w.name.trim() ? cut(w.name, 80) : null } : null);
    return { ok: true, state: { name: issue.state.name, type: issue.state.type }, labelIds: issue.labelIds, assignee: person(issue.assignee), delegate: person(issue.delegate) };
  } catch (e) {
    const detail = `reading ${identifier}'s state failed: ${oneLine(e)}`;
    // Only Linear not answering is said bare: the schedule's tick counts it as an outage, and a rate limit or any
    // other failure as none (SMD-4087 cut 3c-2b review passes 3 to 5).
    return entityNotFound((e as Error)?.message ?? "") ? { ok: false, detail, gone: true } : isRateLimited(e) ? { ok: false, detail, limited: true } : linearDown(e) ? { ok: false, detail } : { ok: false, detail, answered: true };
  }
}

/**
 * Comment on the ticket on a hand-back (docs, "On a failure"; decision 12): the runner's computed text, no model text,
 * one `commentCreate` over the runner's key. Resolves the issue's uuid first (`CommentCreateInput.issueId` is the uuid,
 * as the update's `id` is). Never throws — a Linear outage is a `{ ok: false }` the orchestrator records as owed. The
 * caller (cut 2c-3) computes the body from the run's own fields and applies the secret scan before it reaches here.
 */
export async function comment(gql: Gql, identifier: string, body: string): Promise<MoveResult> {
  try {
    const issue = await issueFacts(gql, identifier);
    if (!issue.ok) return issue;
    const data = await strict<{ commentCreate: { success: boolean } | null }>(gql, COMMENT_CREATE, { input: { issueId: issue.uuid, body } });
    return data.commentCreate?.success === true ? { ok: true } : { ok: false, detail: `Linear refused the comment on ${identifier}` };
  } catch (e) {
    return { ok: false, detail: `commenting on ${identifier} failed: ${oneLine(e)}` };
  }
}
