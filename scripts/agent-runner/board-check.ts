/**
 * board-check.ts — the offline self-check of cut 2c-2 (SMD-4087): the runner's Linear moves (board.ts), on a stubbed
 * GraphQL client, with no key and no network. CI runs it (`bun scripts/agent-runner/board-check.ts --self-check`). The
 * stub routes each query and the mutation and records the calls, so every move and every refusal is checked, and the
 * mutation's variables (the state and the relabelling) are asserted exactly. The live run that calls board.ts with the
 * real key is cut 2c-3.
 *
 *   bun scripts/agent-runner/board-check.ts --self-check
 */

import { LinearRateLimited, type Gql, type GqlResult } from "../../db/linear-api.ts";
import { BACKLOG, IN_PROGRESS, ISSUE_QUERY, comment, handBack, linearDown, linearRefused, markedLinear, moveToInProgress, setReadyLabel, ticketNow } from "./board.ts";
import type { Config } from "./facts.ts";

const CFG = { team: "SMD" } as unknown as Config;
const READY = "label-ready";
const HANDED = "label-handed-back";

type Scenario = {
  /** The nodes STATES_QUERY answers (default: one In Progress and one Backlog, both the right type). */
  states?: { id: string; name: string; type: string }[];
  /** The issue ISSUE_QUERY answers; `null` for none; omitted for a default issue with no labels. Its assignee only when given. */
  issue?: { id: string; labelIds: string[]; assignee?: { id: string } | null } | null;
  /** issueUpdate's `success` (default true). */
  updateSuccess?: boolean;
  /** commentCreate's `success` (default true). */
  commentSuccess?: boolean;
  /** Make every call answer a GraphQL error (so `strict` throws). */
  gqlError?: string;
};

/** A stubbed Gql that routes by the query text and records every call, so a test asserts the mutation's variables. */
function stub(s: Scenario): { gql: Gql; calls: { query: string; variables: Record<string, unknown> }[] } {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const defaultStates = [{ id: "st-ip", name: "In Progress", type: "started" }, { id: "st-bl", name: "Backlog", type: "backlog" }];
  const gql: Gql = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<GqlResult<T>> => {
    calls.push({ query, variables });
    const data = (v: unknown): GqlResult<T> => ({ data: v as T, errors: [] });
    if (s.gqlError) return { data: null, errors: [{ message: s.gqlError }] };
    if (query.includes("workflowStates")) {
      const name = variables.name as string;
      const nodes = (s.states ?? defaultStates).filter((st) => st.name === name);
      return data({ workflowStates: { nodes } });
    }
    if (query.includes("issue(id")) return data({ issue: s.issue === undefined ? { id: "u1", labelIds: [] } : s.issue });
    if (query.includes("issueUpdate")) return data({ issueUpdate: { success: s.updateSuccess ?? true } });
    if (query.includes("commentCreate")) return data({ commentCreate: { success: s.commentSuccess ?? true } });
    return { data: null, errors: [{ message: `unrouted query: ${query.slice(0, 40)}` }] };
  };
  return { gql, calls };
}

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
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 200)})`);
    }
  };
  /** The one issueUpdate call's `input`, or null if none ran. */
  const mutationInput = (calls: { query: string; variables: Record<string, unknown> }[]): Record<string, unknown> | null => {
    const m = calls.find((c) => c.query.includes("issueUpdate"));
    return m ? (m.variables.input as Record<string, unknown>) : null;
  };

  await section("the targeted states are named and typed as Linear's defaults", () => {
    ok(IN_PROGRESS.name === "In Progress" && IN_PROGRESS.type === "started", "In Progress is a started state");
    ok(BACKLOG.name === "Backlog" && BACKLOG.type === "backlog", "Backlog is a backlog state");
  });

  await section("moveToInProgress sets the state on the issue's uuid", async () => {
    const s = stub({ issue: { id: "uuid-1", labelIds: [READY] } });
    const r = await moveToInProgress(s.gql, CFG, "SMD-9", READY);
    ok(r.ok === true, `the move succeeds${r.ok ? "" : `: ${r.detail}`}`);
    const statesCall = s.calls.find((c) => c.query.includes("workflowStates"));
    ok(statesCall?.variables.team === "SMD" && statesCall?.variables.name === "In Progress", "the state is resolved by the config's team and the In Progress name");
    const issueCall = s.calls.find((c) => c.query.includes("issue(id"));
    ok(issueCall?.variables.id === "SMD-9", "the issue is resolved by its identifier");
    const mut = s.calls.find((c) => c.query.includes("issueUpdate"));
    ok(mut?.variables.id === "uuid-1", "the mutation targets the issue's uuid, not its identifier");
    ok(JSON.stringify(mutationInput(s.calls)) === JSON.stringify({ stateId: "st-ip" }), "a reply without the assignee: the input sets the In Progress state and nothing else (the assignee's cases are the next section)");
  });

  await section("setReadyLabel mirrors one ticket's approval onto agent-ready (SMD-5000 PR 2b)", async () => {
    const on = stub({ issue: { id: "uuid-1", labelIds: ["other"] } });
    const rOn = await setReadyLabel(on.gql, "SMD-9", READY, true);
    ok(rOn.ok && rOn.changed === true && JSON.stringify(mutationInput(on.calls)) === JSON.stringify({ labelIds: ["other", READY] }) && on.calls.find((c) => c.query.includes("issueUpdate"))?.variables.id === "uuid-1", "on: one write of the whole set, the label added and the others kept, on the issue's uuid");
    const off = stub({ issue: { id: "uuid-1", labelIds: [READY, "other"] } });
    const rOff = await setReadyLabel(off.gql, "SMD-9", READY, false);
    ok(rOff.ok && rOff.changed === true && JSON.stringify(mutationInput(off.calls)) === JSON.stringify({ labelIds: ["other"] }), "off: one write of the whole set, the label removed and the others kept");
    const already = stub({ issue: { id: "uuid-1", labelIds: [READY] } });
    const rAlready = await setReadyLabel(already.gql, "SMD-9", READY, true);
    const none = stub({ issue: { id: "uuid-1", labelIds: ["other"] } });
    const rNone = await setReadyLabel(none.gql, "SMD-9", READY, false);
    ok(rAlready.ok && rAlready.changed === false && !already.calls.some((c) => c.query.includes("issueUpdate")) && rNone.ok && rNone.changed === false && !none.calls.some((c) => c.query.includes("issueUpdate")), "already as asked: no write, said unchanged");
    const refused = stub({ issue: { id: "uuid-1", labelIds: [] }, updateSuccess: false });
    const rRefused = await setReadyLabel(refused.gql, "SMD-9", READY, true);
    const gone = stub({ issue: null });
    const rGone = await setReadyLabel(gone.gql, "SMD-404", READY, true);
    const errored = stub({ gqlError: "Linear is down" });
    const rErrored = await setReadyLabel(errored.gql, "SMD-9", READY, false);
    ok(!rRefused.ok && !rGone.ok && rGone.detail.includes("no issue SMD-404") && !rErrored.ok && rErrored.detail.startsWith("unlabelling SMD-9 failed"), "a refused write, a ticket Linear has no more, and Linear erroring: each a failure said, never a throw");
  });

  await section("moveToInProgress sets the assignee to no one only on an issue read as assigned to no one (SMD-5173)", async () => {
    ok(/assignee \{ id \}/.test(ISSUE_QUERY), "the issue's read asks for its assignee");
    const none = stub({ issue: { id: "uuid-1", labelIds: [READY], assignee: null } });
    const rNone = await moveToInProgress(none.gql, CFG, "SMD-9", READY);
    const noneInput = mutationInput(none.calls) ?? {};
    ok(rNone.ok === true && JSON.stringify(noneInput) === JSON.stringify({ stateId: "st-ip", assigneeId: null }) && none.calls.filter((c) => c.query.includes("issueUpdate")).length === 1, "assigned to no one: one write sets In Progress and the assignee to no one, so Linear doesn't assign the issue to the key that moved it");
    const someone = stub({ issue: { id: "uuid-1", labelIds: [READY], assignee: { id: "u-ada" } } });
    const rSome = await moveToInProgress(someone.gql, CFG, "SMD-9", READY);
    ok(rSome.ok === true && JSON.stringify(mutationInput(someone.calls)) === JSON.stringify({ stateId: "st-ip" }), "assigned to someone: moved by state alone, the person's assignment never cleared");
    const unsaid = stub({ issue: { id: "uuid-1", labelIds: [READY] } });
    await moveToInProgress(unsaid.gql, CFG, "SMD-9", READY);
    ok(JSON.stringify(mutationInput(unsaid.calls)) === JSON.stringify({ stateId: "st-ip" }), "a reply without the assignee says nothing of it: moved by state alone");
    // SMD-5000 PR 2a review pass 2: a ticket taken on an approval alone is labelled agent-ready in the move's write.
    const bare = stub({ issue: { id: "uuid-1", labelIds: ["other"], assignee: null } });
    await moveToInProgress(bare.gql, CFG, "SMD-9", READY);
    ok(JSON.stringify(mutationInput(bare.calls)) === JSON.stringify({ stateId: "st-ip", assigneeId: null, labelIds: ["other", READY] }) && bare.calls.filter((c) => c.query.includes("issueUpdate")).length === 1, "a ticket not labelled agent-ready gets it in the move's one write, its other labels kept (SMD-5000 PR 2a)");
    const back = stub({ issue: { id: "uuid-1", labelIds: [READY], assignee: null } });
    await handBack(back.gql, CFG, { identifier: "SMD-9", kind: "work", readyLabelId: READY, handedBackLabelId: HANDED });
    ok(!("assigneeId" in (mutationInput(back.calls) ?? {})), "a hand-back never touches the assignee");
  });

  await section("handBack on a work failure relabels for a person and moves to Backlog", async () => {
    const s = stub({ issue: { id: "uuid-1", labelIds: [READY, "other-label"] } });
    const r = await handBack(s.gql, CFG, { identifier: "SMD-9", kind: "work", readyLabelId: READY, handedBackLabelId: HANDED });
    ok(r.ok === true, `the hand-back succeeds${r.ok ? "" : `: ${r.detail}`}`);
    ok(s.calls.find((c) => c.query.includes("workflowStates"))?.variables.name === "Backlog", "the state is resolved by the Backlog name");
    const input = mutationInput(s.calls);
    const labels = (input?.labelIds as string[]) ?? [];
    ok(input?.stateId === "st-bl", "the state becomes Backlog");
    ok(!labels.includes(READY) && labels.includes(HANDED) && labels.includes("other-label"), "agent-ready is off, agent-handed-back is on, the other label kept");
  });

  await section("handBack on an environment failure keeps the label and moves state alone", async () => {
    const s = stub({ issue: { id: "uuid-1", labelIds: [READY] } });
    const r = await handBack(s.gql, CFG, { identifier: "SMD-9", kind: "env", readyLabelId: READY, handedBackLabelId: HANDED });
    ok(r.ok === true, "the hand-back succeeds");
    ok(JSON.stringify(mutationInput(s.calls)) === JSON.stringify({ stateId: "st-bl" }), "the input sets Backlog and does not touch the labels (agent-ready kept)");
  });

  await section("handBack on a hand-over relabels alone and leaves the state (cut 3b-2b)", async () => {
    const s = stub({ issue: { id: "uuid-1", labelIds: [READY, "other"] } });
    const r = await handBack(s.gql, CFG, { identifier: "SMD-9", kind: "label", readyLabelId: READY, handedBackLabelId: HANDED });
    const input = mutationInput(s.calls) ?? {};
    ok(r.ok === true && !("stateId" in input) && JSON.stringify(input.labelIds) === JSON.stringify(["other", HANDED]), "agent-ready off and agent-handed-back on, with no state in the input");
    const noBacklog = stub({ states: [], issue: { id: "uuid-1", labelIds: [READY] } });
    const r2 = await handBack(noBacklog.gql, CFG, { identifier: "SMD-9", kind: "label", readyLabelId: READY, handedBackLabelId: HANDED });
    ok(r2.ok === true && !noBacklog.calls.some((c) => c.query.includes("workflowStates")), "it reads no state, so a Backlog it can't resolve doesn't stop the relabel");
  });

  await section("handBack does not add agent-handed-back twice or keep agent-ready", async () => {
    const s = stub({ issue: { id: "uuid-1", labelIds: [READY, HANDED] } });
    await handBack(s.gql, CFG, { identifier: "SMD-9", kind: "work", readyLabelId: READY, handedBackLabelId: HANDED });
    const labels = (mutationInput(s.calls)?.labelIds as string[]) ?? [];
    ok(labels.filter((l) => l === HANDED).length === 1 && !labels.includes(READY), "agent-handed-back appears once, agent-ready removed");
  });

  await section("a state that isn't exactly one is refused, and no mutation runs", async () => {
    const none = stub({ states: [] });
    const rNone = await moveToInProgress(none.gql, CFG, "SMD-9", READY);
    ok(rNone.ok === false && !none.calls.some((c) => c.query.includes("issueUpdate")), "no In Progress state: refused, nothing updated");
    const two = stub({ states: [{ id: "a", name: "Backlog", type: "backlog" }, { id: "b", name: "Backlog", type: "backlog" }] });
    const rTwo = await handBack(two.gql, CFG, { identifier: "SMD-9", kind: "env", readyLabelId: READY, handedBackLabelId: HANDED });
    ok(rTwo.ok === false, "two Backlog states: refused");
    const wrongType = stub({ states: [{ id: "x", name: "Backlog", type: "unstarted" }] });
    const rType = await handBack(wrongType.gql, CFG, { identifier: "SMD-9", kind: "env", readyLabelId: READY, handedBackLabelId: HANDED });
    ok(rType.ok === false && !wrongType.calls.some((c) => c.query.includes("issueUpdate")), "a Backlog of the wrong type is not taken as the state");
  });

  await section("a missing issue, a refused update, and a Linear outage are results, not throws", async () => {
    const noIssue = stub({ issue: null });
    const rNo = await moveToInProgress(noIssue.gql, CFG, "SMD-404", READY);
    ok(rNo.ok === false && !noIssue.calls.some((c) => c.query.includes("issueUpdate")), "a missing issue is refused, nothing updated");
    const refused = stub({ issue: { id: "uuid-1", labelIds: [] }, updateSuccess: false });
    const rRef = await moveToInProgress(refused.gql, CFG, "SMD-9", READY);
    ok(rRef.ok === false, "issueUpdate success=false is a failed move");
    const outage = stub({ gqlError: "rate limited" });
    const rOut = await handBack(outage.gql, CFG, { identifier: "SMD-9", kind: "work", readyLabelId: READY, handedBackLabelId: HANDED });
    ok(rOut.ok === false && rOut.detail.includes("failed"), "a GraphQL error is caught as a failed move, not thrown");
  });

  await section("comment posts one commentCreate on the issue's uuid, and refusals are results, not throws", async () => {
    const s = stub({ issue: { id: "uuid-1", labelIds: [] } });
    const r = await comment(s.gql, "SMD-9", "the hand-back note");
    ok(r.ok === true, `the comment posts${r.ok ? "" : `: ${r.detail}`}`);
    const cc = s.calls.find((c) => c.query.includes("commentCreate"));
    const input = cc?.variables.input as { issueId?: string; body?: string } | undefined;
    ok(input?.issueId === "uuid-1", "the comment targets the issue's uuid, not its identifier");
    ok(input?.body === "the hand-back note", "the body is the runner's text, passed through");
    const refused = stub({ issue: { id: "uuid-1", labelIds: [] }, commentSuccess: false });
    ok((await comment(refused.gql, "SMD-9", "x")).ok === false, "commentCreate success=false is a failed comment");
    const noIssue = stub({ issue: null });
    const rNo = await comment(noIssue.gql, "SMD-404", "x");
    ok(rNo.ok === false && !noIssue.calls.some((c) => c.query.includes("commentCreate")), "a missing issue is refused, nothing posted");
    const outage = stub({ gqlError: "rate limited" });
    const rOut = await comment(outage.gql, "SMD-9", "x");
    ok(rOut.ok === false && rOut.detail.includes("failed"), "a GraphQL error is caught as a failed comment, not thrown");
  });

  await section("linearRefused: Linear answering though not as asked, told from Linear not answering (SMD-4087 cut 3c-2b)", async () => {
    const refusals = ["Linear returned HTTP 401 Unauthorized: x", "Linear returned HTTP 400 Bad Request: x", "Linear answered HTTP 301, redirecting to x: a redirect is never followed (SMD-2908)", "Linear GraphQL error: no such field", "Linear returned no data and no errors, which should not happen.", "Linear has 0 initiatives of the configured name, not one", "team SMD has 2 labels named agent-ready, not one (SMD-4086 makes it)", "more than 500 labelled tickets: the dry run reads no further"];
    ok(refusals.every((m) => linearRefused(new Error(m))), "a 4xx, a redirect, a GraphQL error, no data, and a board answered that can't be read are refusals");
    const downs = ["Linear returned HTTP 500 Internal Server Error: x", "Linear returned HTTP 503 Service Unavailable: x", "Linear returned HTTP 408 Request Timeout: x", "fetch failed", "The operation timed out.", "JSON Parse error: Unexpected identifier"];
    ok(downs.every((m) => !linearRefused(new Error(m))), "a 5xx, a 408, no answer, a timeout and a body that isn't JSON are Linear not answering");
    ok(!linearRefused(new LinearRateLimited("Linear returned HTTP 429 Too Many Requests, rate-limited: x", null)), "a rate limit is neither: isRateLimited tells it");
    // The runner's client as loadRunner builds it: what its request throws, marked (review pass 5).
    const throwing = (e: unknown): Gql => markedLinear((async () => { throw e; }) as unknown as Gql);
    const refused = await ticketNow(throwing(new Error("Linear returned HTTP 401 Unauthorized: x")), "SMD-9");
    const limited = await ticketNow(throwing(new LinearRateLimited("Linear returned HTTP 429, rate-limited: x", null)), "SMD-9");
    const down = await ticketNow(throwing(new Error("Linear returned HTTP 502 Bad Gateway: x")), "SMD-9");
    ok(!refused.ok && refused.answered === true && !refused.limited && !limited.ok && limited.limited === true && !limited.answered && !down.ok && !down.answered && !down.limited && !down.gone, "ticketNow says a refusal, a rate limit and Linear not answering apart");
    const unmarked = await ticketNow((async () => { throw new TypeError("Cannot read properties of null (reading 'name')"); }) as unknown as Gql, "SMD-9");
    ok(!unmarked.ok && unmarked.answered === true && !unmarked.limited, "ticketNow says a failure thrown outside Linear's request as answered: never Linear not answering (review pass 5)");
    const stateless = await ticketNow((async () => ({ data: { issue: { identifier: "SMD-9", state: null, labelIds: [] } }, errors: [] })) as unknown as Gql, "SMD-9");
    ok(!stateless.ok && stateless.answered === true && stateless.detail.includes("no state and labels"), "a ticket Linear answers with no state or labels is said as answered (review pass 5)");
  });

  await section("linearDown: only what Linear's own request threw, neither a rate limit nor a refusal (SMD-4087 cut 3c-2b review pass 5)", async () => {
    const caught = async (e: unknown): Promise<unknown> => { try { await markedLinear((async () => { throw e; }) as unknown as Gql)("query { x }"); return null; } catch (thrown) { return thrown; } };
    const downs = [new Error("Linear returned HTTP 503 Service Unavailable: x"), new Error("Linear returned HTTP 408 Request Timeout: x"), new TypeError("fetch failed"), new DOMException("The operation timed out.", "TimeoutError"), new SyntaxError("JSON Parse error: Unexpected identifier")];
    const marked = await Promise.all(downs.map(caught));
    ok(marked.every((e, i) => e === downs[i] && linearDown(e)), "a 5xx, a 408, no answer, a timeout and a body that isn't JSON, thrown by the request: Linear not answering, the error itself rethrown");
    ok(downs.every((e) => !linearDown(new (e.constructor as ErrorConstructor)(e.message))), "the same errors thrown outside Linear's request are not Linear not answering");
    ok(!linearDown(await caught(new Error("Linear returned HTTP 401 Unauthorized: x"))) && !linearDown(await caught(new LinearRateLimited("Linear returned HTTP 429, rate-limited: x", null))), "a refusal or a rate limit thrown by the request is not Linear not answering");
    const bare = await caught("socket hang up");
    ok(bare instanceof Error && bare.message === "socket hang up" && bare.cause === "socket hang up" && linearDown(bare), "a thrown value that can't carry the mark is wrapped in an Error that does");
    const frozen = Object.freeze(new Error("frozen"));
    const wrapped = await caught(frozen);
    ok(wrapped !== frozen && wrapped instanceof Error && wrapped.cause === frozen && linearDown(wrapped), "so is a frozen error");
    const answered = await markedLinear((async () => ({ data: { x: 1 }, errors: [] })) as unknown as Gql)<{ x: number }>("query { x }");
    ok(answered.data?.x === 1, "an answer passes through unchanged");
  });

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/board-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}
