// An operator's order that ends one caller's listen streams (SMD-4493 PR 3a; docs/mcp-listen-streams.md, decision 4):
// migration 158's order_listen_streams_end as an operation of the core, so the REST core and the MCP server answer it
// alike. The database decides every rule: who may give the order (a key the registry classifies operator, by its
// agent id), and how soon after the last one on a name. The order is a row and no more: the REST core holds no
// stream. The MCP server is to read each name's latest order on the pass it already makes (`POST /v1/callers/standing`)
// and end that name's streams (SMD-4493's next change: nothing does yet), so the answer here says the order was made,
// never what it ended.

import type { Principal } from "../auth.ts";
import type { ListenOrder } from "../store.ts";
import { notOperator, operatorGate } from "./caller.ts";
import type { Ctx } from "./context.ts";
import { ok, refuse, type Outcome } from "./refusal.ts";
import type { Input } from "./schemas.ts";
import { actorOf } from "./writes.ts";

/** The order as made, the least time between two orders on one name, and when the next on this name may be made. */
export type ListenEndOrdered = { order: ListenOrder; leastSeconds: number; againAt: string };
export type ListenEndCode = "REFUSED_NOT_OPERATOR" | "LISTEN_ORDER_UNATTRIBUTED" | "LISTEN_ORDER_TOO_SOON";

export async function endListenStreams(ctx: Ctx, principal: Principal, { name, reason }: Input<"end_listen_streams">): Promise<Outcome<ListenEndOrdered, ListenEndCode>> {
  // Who may is the database's to say (migration 158; operatorGate).
  const gate = operatorGate("LISTEN_ORDER_UNATTRIBUTED", principal);
  if (gate) return gate;
  const result = await (await ctx.store()).orderListenEnd({ name, reason, actor: actorOf(ctx, principal) });
  if (!result.ok) {
    if (result.error === "NOT_OPERATOR") return notOperator(principal, result.kind);
    if (result.error === "TOO_SOON") return refuse({ code: "LISTEN_ORDER_TOO_SOON", retryable: false, orderId: result.last.id, orderedAt: result.last.orderedAt, leastSeconds: result.leastSeconds, againAt: result.againAt });
    // NO_NAME, BAD_NAME and NO_REASON are unreachable: the schema requires a name of 1 to 512 characters and a
    // reason not blank once cleaned as 158 cleans it; a database refusing one the schema requires means the two have
    // diverged — a fault, not the caller's.
    throw new Error(`order_listen_streams_end: the database refused an argument the schema requires (${result.message})`);
  }
  // No action-log row, as the claim writes: an order is no search.
  return ok({ order: result.order, leastSeconds: result.leastSeconds, againAt: result.againAt });
}
