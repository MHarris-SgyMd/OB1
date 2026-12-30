// Upstream entries (SMD-3895 PR 2): migration 190's read and withdrawal as operations of the core, so the REST core and
// the MCP server answer them alike. The database decides every rule — an entry's status, which entries are a key's set,
// who may close one — and this file turns its answers into values and refusals. The write is capture_thought's and
// update_thought's `upstreams` argument (writes.ts's writeUpstreams), after the thought's own write.
//
// The read takes no actor: any key with the read tool reads a thought's entries, each writer named, as thought_support
// names a record's writer. The withdrawal is a write key's, as withdraw_ticket_text is: a key without write scope is
// refused here, before the store.

import type { Principal } from "../auth.ts";
import type { UpstreamEntry, UpstreamsRead } from "../upstreams.ts";
import { writeScopeRequired } from "./approvals.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import { actorOf } from "./writes.ts";

export type ThoughtUpstreamsResult = UpstreamsRead;
/** None: an id that is no thought is an answer, found false, as thought_support's. */
export type ThoughtUpstreamsCode = never;
export type WithdrawUpstreamResult = { outcome: "withdrawn" | "nothing_to_withdraw"; entry: UpstreamEntry };
export type WithdrawUpstreamCode = "WRITE_SCOPE_REQUIRED" | "NOT_FOUND" | "REFUSED_UPSTREAM_NOT_YOURS";

export async function thoughtUpstreams(ctx: Ctx, _principal: Principal, input: Input<"thought_upstreams">): Promise<Outcome<ThoughtUpstreamsResult, ThoughtUpstreamsCode>> {
  return ok(await (await ctx.store()).upstreamsOf(input.id.trim().toLowerCase()));
}

export async function withdrawUpstream(ctx: Ctx, principal: Principal, input: Input<"withdraw_upstream">): Promise<Outcome<WithdrawUpstreamResult, WithdrawUpstreamCode>> {
  if (principal.scope !== "write") return writeScopeRequired(principal);
  // The id is a uuid and the reason one of two words by the operation's schema, so 190 raises on nothing a caller
  // sends: any raise is the store's fault.
  const id = input.id.trim().toLowerCase();
  const a = await (await ctx.store()).withdrawUpstream({ id, reason: input.reason ?? "withdrawn", actor: actorOf(ctx, principal) });
  if (a.outcome !== "refused") return ok({ outcome: a.outcome, entry: a.entry });
  if (a.code === "NOT_FOUND") return refuse({ code: "NOT_FOUND", retryable: false, id });
  // The brain's own verified import (190's ob1_upstream_brains) is refused to every key but an operator's, its writer's
  // too: said apart, so its writer is not told the entry is its own (review pass 3).
  return refuse({ code: "REFUSED_UPSTREAM_NOT_YOURS", retryable: false, id, writer: a.entry.writer?.name ?? null, brains: a.entry.kind === "import" && a.entry.status === "verified" });
}
